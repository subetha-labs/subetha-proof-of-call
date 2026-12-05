/**
 * `/hire` nested option (variant D, specs/delegated-d.md DU-1), with doubles behind the requester adapter: the desk's
 * own gate, configuration, request checks, settlement over the sub-worker ledgers, and the tree view rendered from a
 * delegated task verdict (R2's `decideDelegatedTaskVerdict` shape) and the requester's own child home. The nested
 * requester itself (R1) is a double here: `DelegatedRequester.run` writes the files R1 would write.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseDelegatedAgentAnswer } from "../../agents/requester/src/child-verdict.js";
import type { EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { appendLedger } from "../../agents/requester/src/ledger.js";
import { callDirFor } from "../../agents/requester/src/transport-local.js";
import { outputGuard } from "../../live/src/guard.js";
import { dnsEncodeHex, SEPOLIA_RPC_CHECK } from "../../live/src/hire-directory.js";
import { DEFAULT_INSTRUCTION, delegatedAnswerOf, delegatedInstructionOf, delegatedView, OPERATOR_NOTE_LABEL, OUTSIDER_CHECK_SCOPE, recomputedView, SAVED_VIEW_CACHE_MAX, SAVED_VIEW_TTL_MS, TREE_IN_PROGRESS_NOTE, TREE_INCOMPLETE_NOTE, TREE_TOTALS_NOTE, VERIFICATION_RULE, WHOLE_HIRE_NOTE, verificationOf, withNestedAnswerText, withTreeTotals, HireDesk, hireConfigOf, hireNoscript, ledgerFilesOf, loadDelegatedRequester, type DelegatedRequester, type DelegatedRunInput, type HireConfig } from "../../live/src/hire.js";
import { initializeBudget } from "../../live/src/limits.js";
import { createLiveServer } from "../../live/src/server.js";
import { LiveService } from "../../live/src/service.js";
import { AGENT_ANSWER_VERSION, HIRE_RECORD_VERSION } from "../../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { CANARY, fakeLab, fakeRouter } from "../fakes.js";
import { doubles, testConfig } from "../live-doubles.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "live", "public");
const NAME = "research.subetha-agents.eth";
const CHILD = "worker-01.subetha-agents.eth";
const OTHER_SPONSORED = "other.subetha-agents.eth";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const T0 = Date.UTC(2026, 11, 5, 9, 0, 0);
const BIDI = String.fromCharCode(0x202e);
const HOSTILE = `<script>alert(1)</script>${BIDI}evil\u0007 <img src=x onerror=alert(2)>`;
const CHILD_ID = `c-${"ab".repeat(16)}`;
const ROOT_ADDRESS = "0x1111111111111111111111111111111111111111";
const CHILD_ADDRESS = "0x2222222222222222222222222222222222222222";
const TX = `0x${"cd".repeat(32)}`;
const RESPONSE_SHA = "a0b27b5889929425fc869b60b9a64005b043a2856acb304fffa01b38e7d9a324"; // sha256 of the response bytes the double writes
const PROVIDER = { id: "eth-price", description: "Reference ETH price in USDC (JSON)", method: "GET" as const, host: "api.example.com", path: "/v1/price", profileId: "priv-a-x402-get", upstream: { protocol: "x402" as const, network: "eip155:84532", asset: USDC, payTo: "0x9014000000000000000000000000000000006fE1", maxAmount: "10000" } };

let clock = T0;
const now = (): number => clock;
let root: string;
let live: LiveService;
let server: Server | undefined;
let base = "";
let desk: HireDesk;

const resolve: EnsResolutionPort = async (name) =>
  name === NAME || name === OTHER_SPONSORED
    ? { ok: true, snapshot: { ensName: name, chainId: 11155111, address: ROOT_ADDRESS, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: "https://worker.example.org/mcp" } } }
    : { ok: false, reason: "ens_name_not_found", ensName: name };

function config(overrides: Partial<HireConfig> = {}): HireConfig {
  return {
    defaultName: NAME,
    sponsoredNames: [NAME, OTHER_SPONSORED],
    operatedNames: [NAME, CHILD],
    witnessOrigin: "https://witness.example.org",
    requesterId: "sponsored:https://demo.example.org",
    maxApis: 2,
    maxCalls: 2,
    perCallMaxAtomic: 20_000n,
    totalMaxAtomic: 40_000n,
    mandateMinutes: 20,
    instruction: DEFAULT_INSTRUCTION,
    hires: { perIpPerHour: 5, perIpPerDay: 10, globalPerHour: 20 },
    resolves: { perIpPerHour: 30, perIpPerDay: 300, globalPerHour: 600 },
    quotesPerMinute: 4,
    retain: 50,
    trust: "lab-fixture-ca",
    delegated: { rootNames: [NAME], childNames: [CHILD], maxChildren: 1, childBudget: { maxCalls: 1, totalMaxAtomic: 20_000n, perCallMaxAtomic: 20_000n }, instruction: delegatedInstructionOf([CHILD], 1, 20_000n) },
    ...overrides,
  };
}

/** What R2's `decideDelegatedTaskVerdict` returns for the run the double writes (with hostile worker text in it). */
function verdictDouble(rootTaskId: string): Record<string, unknown> {
  return {
    version: "subetha-task-verdict-v1",
    taskId: rootTaskId,
    calls: [],
    claims: [
      { text: `ETH is 3120.5 ${HOSTILE}`, callNumber: 1, quote: "3120.5", childTaskId: CHILD_ID, status: "backed", where: ["price"] },
      { text: "A made-up figure 99", callNumber: 1, quote: "99", status: "call_unknown", where: [] },
    ],
    summary: { paidCalls: 0, verifiedCalls: 0, claims: 2, backedClaims: 1, consumed: "0", totalMax: "40000", quotes: "some_matched", uncheckedSentences: 0 },
    delegated: {
      version: "subetha-task-verdict-delegated-v1",
      rootTaskId,
      tree: {
        nodes: [
          { taskId: rootTaskId, parentTaskId: null, depth: 0, caps: { total: "40000", perCall: "20000", maxCalls: 2, expiresAtMs: T0 + 1_200_000 }, used: { consumed: "11000", calls: 1, children: 1 } },
          { taskId: CHILD_ID, parentTaskId: rootTaskId, depth: 1, caps: { total: "20000", perCall: "20000", maxCalls: 1, expiresAtMs: T0 + 1_200_000 }, used: { consumed: "11000", calls: 1, children: 0 } },
        ],
      },
      children: [
        {
          childTaskId: CHILD_ID,
          parentTaskId: rootTaskId,
          parentSeq: 1,
          ensName: CHILD,
          snapshot: { address: CHILD_ADDRESS, block: "7000001", blockHash: `0x${"ef".repeat(32)}` },
          status: "answered",
          reason: null,
          attribution: { acceptanceValid: true, answerSignatureValid: true },
          answer: { present: true, text: `Price 3120.5 ${HOSTILE}` },
          claims: [{ text: "ETH 3120.5", callNumber: 1, quote: "3120.5", status: "backed", where: ["price"] }],
          calls: [{ callNumber: 1, api: { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" }, paymentId: "pay-1", total: "11000", verified: true, unverifiedReason: null, inboundTxRef: TX }],
          summary: { paidCalls: 1, verifiedCalls: 1, consumed: "11000" },
          budget: { caps: { total: "20000", perCall: "20000", maxCalls: 1, expiresAtMs: T0 + 1_200_000 }, used: { consumed: "11000", calls: 1 } },
          problems: ["<b>not a code</b>", "child_result_call_differs:1"],
        },
      ],
      refusedHires: [{ parentTaskId: rootTaskId, seq: 2, reason: "hire_children" }],
      problems: [],
      note: "A sub-worker's signed answer is attribution, not verification.",
    },
  };
}

interface Recorder {
  runs: DelegatedRunInput[];
  reservedAtRun?: Record<string, string>;
  /** The delegated verdict reports no problem and no refused hire (a clean nested hire). */
  clean?: boolean;
  /** The root worker also made one paid, verified call of its own (the budget journal then charges two to the root). */
  rootCall?: boolean;
}

function cleanVerdict(rootTaskId: string, rootCall = false): Record<string, unknown> {
  const verdict = verdictDouble(rootTaskId) as any;
  verdict.delegated.children[0].problems = [];
  verdict.delegated.refusedHires = [];
  if (rootCall) verdict.delegated.tree.nodes[0].used = { consumed: "22000", calls: 2, children: 1 };
  return verdict;
}

/** R1's nested hire as a double: writes the child home R1 would write (a paid, verified sub-worker call). */
function requesterDouble(recorder: Recorder, options: { readonly verdict?: boolean } = {}): DelegatedRequester {
  return {
    run: async (input) => {
      recorder.runs.push(input);
      recorder.reservedAtRun = { ...budget().reservations };
      // The root's own task verdict (it reserved no call itself), as the requester writes it at the end of a hire.
      const ownCalls = recorder.rootCall === true ? 1 : 0;
      writePrivateJson(path.join(input.options.home, "task-verdict.json"), { version: "subetha-task-verdict-v1", claims: [], summary: { paidCalls: ownCalls, verifiedCalls: ownCalls, claims: 0, backedClaims: 0, quotes: "none", uncheckedSentences: 0 } });
      if (recorder.rootCall === true) {
        // The root worker's own paid, verified call, with the records the requester leaves for it.
        const rootLedger = path.join(input.options.home, "ledger.jsonl");
        appendLedger(rootLedger, { type: "call_reserved", callNumber: 1, orderId: "o-root", intentSha256: "33".repeat(32), quoteId: "q-root", paymentId: "pay-root", total: "11000", upstream: "10000", routerFee: "1000" }, now);
        appendLedger(rootLedger, { type: "call_signed", callNumber: 1 }, now);
        appendLedger(rootLedger, { type: "call_purchase", callNumber: 1, outcome: "awaiting_session" }, now);
        appendLedger(rootLedger, { type: "call_verdict", callNumber: 1, orderId: "o-root", verified: true }, now);
        writeFileSync(path.join(privateDir(callDirFor(input.options.home, 1)), "response.bin"), '{"price":3120.5}\n');
        writePrivateJson(path.join(callDirFor(input.options.home, 1), "verdict.json"), { callNumber: 1, orderId: "o-root", verified: true, unverifiedReason: null, local: { decryptOk: true, responseSha256: RESPONSE_SHA, responseBytes: 17 }, proofCheck: { by: "requester" } });
      }
      // The record files a real hire leaves in the root home (the desk itself wrote mandate.json and the ledger):
      // the orchestrator's private input and its hire record, written before the worker is asked anything, and the
      // worker's answer.
      writePrivateJson(path.join(input.options.home, "hire-input.json"), { version: "subetha-hire-input-v1", requests: 1, ended: "done" });
      writePrivateJson(path.join(input.options.home, "hire.json"), { version: HIRE_RECORD_VERSION, taskId: input.mandate.taskId, worker: { kind: "local", workerKind: "double" }, seqs: [], supplied: [] });
      writePrivateJson(path.join(input.options.home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: input.mandate.taskId, answer: "Sub-worker answered: ETH is 3120.5", claims: [] });
      const home = privateDir(path.join(input.options.home, "children", CHILD_ID));
      // ... and in the sub-worker's home: its mandate (the child runner writes child-mandate.json, then mandate.json,
      // then the ledger), the orchestrator's input and hire record, its answer and its result for the parent.
      writePrivateJson(path.join(home, "child-mandate.json"), { childTaskId: CHILD_ID, parentTaskId: input.mandate.taskId });
      writePrivateJson(path.join(home, "mandate.json"), { taskId: CHILD_ID });
      writePrivateJson(path.join(home, "hire-input.json"), { version: "subetha-hire-input-v1", requests: 1, ended: "done" });
      writePrivateJson(path.join(home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: CHILD_ID, answer: "Price 3120.5", claims: [] });
      writePrivateJson(path.join(home, "child-result.json"), { childTaskId: CHILD_ID, status: "answered" });
      writePrivateJson(path.join(home, "hire.json"), {
        version: HIRE_RECORD_VERSION,
        worker: { kind: "ens", ensName: CHILD, chainId: 11155111, address: CHILD_ADDRESS, blockNumber: "7000001", blockHash: `0x${"ef".repeat(32)}`, agentContext: HOSTILE, endpoints: { mcp: "javascript:alert(3)" }, pinnedAddress: "127.0.0.1" },
        seqs: [],
        supplied: [],
      });
      const ledger = path.join(home, "ledger.jsonl");
      appendLedger(ledger, { type: "mandate_created", taskId: CHILD_ID }, now);
      appendLedger(ledger, { type: "call_reserved", callNumber: 1, orderId: "o-1", intentSha256: "11".repeat(32), quoteId: "q-1", paymentId: "pay-1", total: "11000", upstream: "10000", routerFee: "1000" }, now);
      appendLedger(ledger, { type: "call_signed", callNumber: 1 }, now);
      appendLedger(ledger, { type: "call_purchase", callNumber: 1, outcome: "awaiting_session" }, now);
      // The call's own records, as the requester leaves them for a verified call: the verdict of this order, the
      // ledger's note of that verdict, and the response it decrypted.
      appendLedger(ledger, { type: "call_verdict", callNumber: 1, orderId: "o-1", verified: true }, now);
      writeFileSync(path.join(privateDir(callDirFor(home, 1)), "response.bin"), '{"price":3120.5}\n');
      writePrivateJson(path.join(privateDir(callDirFor(home, 1)), "verdict.json"), { callNumber: 1, orderId: "o-1", verified: true, unverifiedReason: null, router: { inboundTxRef: TX, outboundTxRef: "not-a-hash" }, local: { decryptOk: true, responseSha256: RESPONSE_SHA, responseBytes: 17 }, proofCheck: { by: "requester" } });
      return { ok: true, ended: "done" };
    },
    verdict: (rootHome) => (options.verdict === false ? undefined : recorder.clean === true ? cleanVerdict(path.basename(path.dirname(rootHome)), recorder.rootCall === true) : verdictDouble(path.basename(path.dirname(rootHome)))),
  };
}

/**
 * A finished PLAIN hire as an earlier process left it under the data directory: its job note, its requester home with
 * the record files a real hire leaves (mandate, ledger, hire input and record, answer, task verdict, and per call the
 * verdict of that order and the decrypted response), and a published view. `calls[i]` says whether call i+1 was
 * verified. The view file claims VERIFIED and carries no usable counts: what is served must come from the records.
 * Options make single records disagree: the ending the requester recorded against the published one, and the stored
 * task verdict's counts against the per-call records.
 */
function plainHire(id: string, calls: readonly boolean[], options: { readonly ended?: string; readonly publishedEnded?: string; readonly taskVerdict?: { readonly paidCalls: number; readonly verifiedCalls: number } } = {}): void {
  const dir = path.join(root, "hire", id);
  rmSync(dir, { recursive: true, force: true });
  privateDir(dir);
  const taskId = `task-${id}`;
  const ended = options.ended ?? "done";
  const home = privateDir(path.join(dir, "main", taskId, "requester-home"));
  writePrivateJson(path.join(dir, "job.json"), { version: "subetha-live-hire-v1", id, createdAt: new Date(T0).toISOString(), name: NAME, apiIds: ["eth-price"], reserved: "40000", contrast: "local" });
  writePrivateJson(path.join(home, "mandate.json"), { taskId });
  const ledger = path.join(home, "ledger.jsonl");
  appendLedger(ledger, { type: "mandate_created", taskId }, now);
  writePrivateJson(path.join(home, "hire-input.json"), { version: "subetha-hire-input-v1", requests: calls.length, ended });
  writePrivateJson(path.join(home, "hire.json"), { version: HIRE_RECORD_VERSION, taskId, worker: { kind: "local", workerKind: "double" }, seqs: [], supplied: [] });
  calls.forEach((verified, index) => {
    const callNumber = index + 1;
    const orderId = `o-${callNumber}`;
    appendLedger(ledger, { type: "call_reserved", callNumber, orderId, intentSha256: "11".repeat(32), quoteId: `q-${callNumber}`, paymentId: `pay-${callNumber}`, total: "11000", upstream: "10000", routerFee: "1000" }, now);
    appendLedger(ledger, { type: "call_signed", callNumber }, now);
    appendLedger(ledger, { type: "call_purchase", callNumber, outcome: "awaiting_session" }, now);
    appendLedger(ledger, { type: "call_verdict", callNumber, orderId, verified, ...(verified ? {} : { unverifiedReason: "no_bundle" }) }, now);
    const callDir = privateDir(callDirFor(home, callNumber));
    if (verified) writeFileSync(path.join(callDir, "response.bin"), '{"price":3120.5}\n');
    writePrivateJson(path.join(callDir, "verdict.json"), { callNumber, orderId, verified, unverifiedReason: verified ? null : "no_bundle", ...(verified ? { local: { decryptOk: true, responseSha256: RESPONSE_SHA, responseBytes: 17 }, proofCheck: { by: "requester" } } : {}) });
  });
  writePrivateJson(path.join(home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId, answer: "ETH is 3120.5", claims: [] });
  const counts = options.taskVerdict ?? { paidCalls: calls.length, verifiedCalls: calls.filter((verified) => verified).length };
  writePrivateJson(path.join(home, "task-verdict.json"), { version: "subetha-task-verdict-v1", claims: [], summary: { ...counts, claims: 0, backedClaims: 0, quotes: "none", uncheckedSentences: 0 } });
  writePrivateJson(path.join(dir, "view.json"), {
    id,
    state: "done",
    createdAt: new Date(T0).toISOString(),
    name: NAME,
    // Stale on purpose: a stored decision and counts that the records do not support.
    verification: { allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 9, reservedCalls: 9, recordsComplete: true },
    hire: { ended: options.publishedEnded ?? ended, calls: [], summary: { reservedCalls: 9, paidCalls: 9, verifiedCalls: 9 }, spending: { fromRequesterLedger: true, committedAtomic: "99000", reservedCalls: 9 } },
  });
}

function newDesk(overrides: Partial<HireConfig> = {}, requester?: DelegatedRequester, exact = false): HireDesk {
  return new HireDesk({
    config: exact ? (overrides as HireConfig) : config(overrides),
    ...(requester === undefined ? {} : { delegatedRequester: requester }),
    dataDir: root,
    gate: live,
    resolve,
    catalogue: async () => ({ ok: true, version: "test-1", providers: [PROVIDER] }),
    requester: {
      router: fakeRouter(now),
      lab: fakeLab(),
      transportFor: () => ({ kind: "witness" }) as never,
      connection: { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false } },
    },
    guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey]),
    now,
    sleep: async () => undefined,
    onSavedViewRebuilt: (id) => void rebuilt.push(id),
  });
}
/** Every rebuild of a finished hire's view from disk (a miss of the saved-view cache), in order. */
let rebuilt: string[] = [];

async function boot(withDesk: HireDesk): Promise<void> {
  server = createLiveServer({ config: testConfig(root), service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey]), publicDir, advertiseAgentTasks: true, hire: withDesk });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string): Promise<Response> => fetch(`${base}${route}`);
const post = (route: string, body: unknown): Promise<Response> => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const budget = (): { spentLifetime: string; reservations: Record<string, string> } => JSON.parse(readFileSync(path.join(root, "budget.json"), "utf8")) as { spentLifetime: string; reservations: Record<string, string> };

beforeEach(() => {
  rebuilt = [];
  clock = T0;
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-hire-delegated-"));
  initializeBudget(root, T0);
  live = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now, sleep: async () => undefined });
});

afterEach(async () => {
  await desk?.idle();
  if (server?.listening === true) {
    await new Promise<void>((done) => {
      server!.closeAllConnections();
      server!.close(() => done());
    });
  }
  server = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("/hire nested option: configuration", () => {
  const env = { HIRE_ENABLED: "1", HIRE_DEFAULT_NAME: NAME, HIRE_WITNESS_ORIGIN: "https://witness.example.org" };
  const liveOpts = { publicOrigin: "https://demo.example.org", trust: "mozilla" as const };

  it("is off by default and with HIRE_DELEGATED_ENABLED=0: no delegated member at all", () => {
    expect(hireConfigOf(env, liveOpts)?.delegated).toBeUndefined();
    expect(hireConfigOf({ ...env, HIRE_DELEGATED_ENABLED: "0", HIRE_CHILD_NAMES: CHILD }, liveOpts)?.delegated).toBeUndefined();
  });

  it("on: one child from HIRE_CHILD_NAMES, a fixed child budget inside the root caps, a fixed instruction", () => {
    const parsed = hireConfigOf({ ...env, HIRE_DELEGATED_ENABLED: "1", HIRE_CHILD_NAMES: CHILD }, liveOpts)!;
    expect(parsed.delegated).toEqual({ rootNames: [NAME], childNames: [CHILD], maxChildren: 1, childBudget: { maxCalls: 1, totalMaxAtomic: 20_000n, perCallMaxAtomic: 20_000n }, instruction: delegatedInstructionOf([CHILD], 1, 20_000n) });
    expect(parsed.delegated!.instruction).toContain(CHILD);
    expect(parsed.delegated!.instruction).toContain("at most 20000 in the asset's smallest unit");
    // The default instruction is unchanged.
    expect(parsed.instruction).toBe(DEFAULT_INSTRUCTION);
  });

  it("refuses incomplete or unsafe nested settings, naming the variable", () => {
    const on = { ...env, HIRE_DELEGATED_ENABLED: "1" };
    expect(() => hireConfigOf(on, liveOpts)).toThrow(/HIRE_CHILD_NAMES/);
    expect(() => hireConfigOf({ ...env, HIRE_DELEGATED_ENABLED: "yes", HIRE_CHILD_NAMES: CHILD }, liveOpts)).toThrow(/HIRE_DELEGATED_ENABLED/);
    expect(() => hireConfigOf({ ...on, HIRE_CHILD_NAMES: "Worker-01.eth" }, liveOpts)).toThrow(/HIRE_CHILD_NAMES/);
    expect(() => hireConfigOf({ ...on, HIRE_CHILD_NAMES: NAME }, liveOpts)).toThrow(/HIRE_CHILD_NAMES/);
    expect(() => hireConfigOf({ ...on, HIRE_CHILD_NAMES: CHILD, HIRE_DELEGATED_NAMES: "stranger.eth" }, liveOpts)).toThrow(/HIRE_DELEGATED_NAMES/);
    expect(() => hireConfigOf({ ...on, HIRE_CHILD_NAMES: CHILD, HIRE_CHILD_TOTAL_MAX_ATOMIC: "50000" }, liveOpts)).toThrow(/HIRE_CHILD_TOTAL_MAX_ATOMIC/);
    expect(() => hireConfigOf({ ...on, HIRE_CHILD_NAMES: CHILD, HIRE_CHILD_MAX_CALLS: "3" }, liveOpts)).toThrow(/HIRE_CHILD_MAX_CALLS/);
  });
});

describe("/hire nested option: requests", () => {
  it("off: /api/hire has no delegated member and a nested request is refused before anything is reserved", async () => {
    const { delegated: _off, ...withoutNested } = config();
    desk = newDesk(withoutNested, undefined, true);
    await boot(desk);
    const info = (await (await get("/api/hire")).json()) as Record<string, unknown>;
    expect(info).not.toHaveProperty("delegated");
    const refused = await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "delegated_off" });
    expect(budget().reservations).toEqual({});
  });

  it("checks the flag, the root name and the adapter; nothing is reserved for a refusal", async () => {
    desk = newDesk({}, undefined);
    await boot(desk);
    const info = (await (await get("/api/hire")).json()) as { delegated: Record<string, unknown> };
    expect(info.delegated).toMatchObject({ enabled: true, available: false, rootNames: [NAME], childNames: [CHILD], maxChildren: 1, childBudget: { maxCalls: 1, totalMaxAtomic: "20000" } });
    expect(String(info.delegated["realRun"])).toMatch(/^A real nested run is recorded/);
    expect((await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: "yes" })).status).toBe(400);
    const notRoot = await post("/api/hire", { name: OTHER_SPONSORED, apis: ["eth-price"], delegated: true });
    expect(notRoot.status).toBe(403);
    expect(await notRoot.json()).toMatchObject({ error: "delegated_name_not_allowed" });
    const unavailable = await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({ error: "delegated_unavailable" });
    expect(budget().reservations).toEqual({});
  });

  it("runs the nested hire through the adapter with the root's terms, shows the tree, and settles over the sub-worker's ledger", async () => {
    const recorder: Recorder = { runs: [] };
    desk = newDesk({}, requesterDouble(recorder));
    await boot(desk);
    const started = await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true });
    expect(started.status).toBe(202);
    const { id, mode } = (await started.json()) as { id: string; mode: string };
    expect(mode).toBe("nested");
    await desk.idle();
    // The root's whole cap was held on disk before the requester ran (the tree charges every sub-worker call to the
    // root too); no contrast is held.
    expect(recorder.reservedAtRun).toEqual({ [id]: "40000" });

    expect(recorder.runs).toHaveLength(1);
    const run = recorder.runs[0]!;
    expect(run).toMatchObject({ childNames: [CHILD], maxChildren: 1, requester: "sponsored:https://demo.example.org", trust: "lab-fixture-ca", mandate: { taskId: `task-${id}`, totalMax: "40000", perCallMaxTotal: "20000", maxCalls: 2 } });
    expect(run.options.instruction).toBe(delegatedInstructionOf([CHILD], 1, 20_000n));
    expect(run.options.name).toBe(NAME);
    // Every paid step still goes through the desk's gated Router (the paid gate before every quote and signature).
    expect(run.deps.commonOperator).toBe(true);

    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view).toMatchObject({ state: "done", mode: "nested", hire: { ended: "done" }, contrast: { kind: "none", available: false } });
    expect(view.hire).not.toHaveProperty("refused");
    const d = view.delegated;
    expect(d).toMatchObject({ available: true, rootTaskId: `task-${id}`, allowed: { childNames: [CHILD], maxChildren: 1, childBudget: { maxCalls: 1, totalMaxAtomic: "20000" } } });
    expect(d.tree.nodes).toEqual([
      // Every amount in the smallest unit has the same amount in test USDC beside it (6 decimals).
      { taskId: `task-${id}`, parentTaskId: null, depth: 0, role: "root", caps: { totalAtomic: "40000", totalTestUsdc: "0.04 test USDC", perCallAtomic: "20000", perCallTestUsdc: "0.02 test USDC", maxCalls: 2, expiresAtMs: T0 + 1_200_000 }, used: { consumedAtomic: "11000", consumedTestUsdc: "0.011 test USDC", calls: 1, children: 1 } },
      { taskId: CHILD_ID, parentTaskId: `task-${id}`, depth: 1, role: "sub_worker", caps: { totalAtomic: "20000", totalTestUsdc: "0.02 test USDC", perCallAtomic: "20000", perCallTestUsdc: "0.02 test USDC", maxCalls: 1, expiresAtMs: T0 + 1_200_000 }, used: { consumedAtomic: "11000", consumedTestUsdc: "0.011 test USDC", calls: 1, children: 0 } },
    ]);
    expect(view.caps).toEqual({ maxCalls: 2, perCallMaxAtomic: "20000", perCallMaxTestUsdc: "0.02 test USDC", totalMaxAtomic: "40000", totalMaxTestUsdc: "0.04 test USDC" });
    expect(d.allowed.childBudget).toMatchObject({ totalMaxTestUsdc: "0.02 test USDC", perCallMaxTestUsdc: "0.02 test USDC" });
    const child = d.children[0];
    expect(child).toMatchObject({ childTaskId: CHILD_ID, parentSeq: 1, ensName: CHILD, status: "answered", attribution: { acceptanceValid: true, answerSignatureValid: true }, summary: { reservedCalls: 1, verifiedCalls: 1, committedAtomic: "11000" }, budget: { withinConfigured: true, used: { consumedAtomic: "11000", calls: 1 } } });
    // The child's ENS snapshot comes from the requester's own hire record of it, cleaned; never a link from ENS text.
    expect(child.worker).toMatchObject({ ensName: CHILD, records: { address: CHILD_ADDRESS, "agent-context": { untrusted: true, text: "<script>alert(1)</script>evil <img src=x onerror=alert(2)>" }, "agent-endpoint[mcp]": { untrusted: true, text: "javascript:alert(3)" } }, operatedBySubEtha: true });
    expect(child.snapshot.links).toEqual({ ensApp: `https://sepolia.app.ens.domains/${CHILD}`, address: `https://sepolia.etherscan.io/address/${CHILD_ADDRESS}`, block: "https://sepolia.etherscan.io/block/7000001" });
    // The child's call, from the child home's ledger and per-call verdict: tx link only from a checked hash.
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0]).toMatchObject({ callNumber: 1, url: "https://api.example.com/v1/price", policy: { state: "pass", totalAtomic: "11000" }, paid: { state: "paid", inboundTx: `https://sepolia.basescan.org/tx/${TX}` }, verified: { state: "pass", proofCheckedBy: "requester" } });
    expect(child.calls[0].paid).not.toHaveProperty("outboundTx");
    // The Router's raw purchase answer: its own named field with a meaning, never `routerOutcome` beside "paid".
    expect(child.calls[0].paid).toMatchObject({ routerPurchaseOutcome: "awaiting_session" });
    expect(child.calls[0].paid.routerPurchaseOutcomeMeaning).toContain("not an unfinished state");
    expect(child.calls[0].paid).not.toHaveProperty("routerOutcome");
    // The digest of the response the requester decrypted for the sub-worker's verified call.
    expect(child.calls[0]).toMatchObject({ responseSha256: RESPONSE_SHA, responseBytes: 17 });

    // Whole-hire totals: the root made no call itself (its own figures stay as they are); the tree figures add the
    // sub-worker's call the requester paid for and verified.
    expect(view.hire.calls).toEqual([]);
    expect(view.hire.spending).toMatchObject({ committedAtomic: "0", reservedCalls: 0 });
    expect(view.hire.summary.tree).toEqual({
      reservedCalls: 1,
      paidCalls: 1,
      verifiedCalls: 1,
      committedAtomic: "11000",
      committedTestUsdc: "0.011 test USDC",
      own: { reservedCalls: 0, paidCalls: 0, verifiedCalls: 0, committedAtomic: "0", committedTestUsdc: "0 test USDC" },
      subWorkers: { count: 1, reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, committedAtomic: "11000", committedTestUsdc: "0.011 test USDC" },
      // The delegated verdict reports a problem for this sub-worker (below): the totals are not complete.
      complete: false,
      everyNodeVerified: true,
      // A finished hire: the note about its records, never the in-progress one.
      note: `${TREE_TOTALS_NOTE} ${TREE_INCOMPLETE_NOTE}`,
    });
    expect(view.hire.summary.tree).not.toHaveProperty("inProgress");
    // The whole hire, to read first: the tree totals, beside the hired worker's own zero counts.
    expect(view.hire.summary).toMatchObject({ reservedCalls: 0, verifiedCalls: 0 });
    expect(view.hire.summary.wholeHire).toEqual({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, committedAtomic: "11000", committedTestUsdc: "0.011 test USDC", note: WHOLE_HIRE_NOTE });
    expect(child.summary).toMatchObject({ committedAtomic: "11000", committedTestUsdc: "0.011 test USDC" });
    expect(child.calls[0].policy).toMatchObject({ totalAtomic: "11000", totalTestUsdc: "0.011 test USDC" });
    expect(child.recordsComplete).toBe(false);
    expect(d.recordsComplete).toBe(false);
    // ... so the hire is not VERIFIED, although its one reserved call is: the count is a separate field.
    expect(view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false, rule: VERIFICATION_RULE });
    expect(child.answer).toEqual({ present: true, untrusted: true, text: "Price 3120.5 <script>alert(1)</script>evil <img src=x onerror=alert(2)>" });
    // Problems are fixed codes only.
    expect(child.problems).toEqual(["child_result_call_differs:1"]);
    expect(d.refusedHires).toEqual([{ parentTaskId: `task-${id}`, seq: 2, reason: "hire_children", note: expect.any(String) }]);
    // W1's claims from the delegated verdict: the one citing the sub-worker's call matched.
    expect(view.hire.claims[0]).toMatchObject({ source: "sub_worker_call", childTaskId: CHILD_ID, callNumber: 1, matched: true });
    expect(view.hire.claims[1]).toMatchObject({ source: "own_call", matched: false, status: "call_unknown" });
    expect(view.hire.summary).toMatchObject({ claims: 2, matchedQuotes: 1, quotes: "some_matched" });
    expect(d.citedSubWorkerCalls).toEqual({ claims: 1, matched: 1 });

    // Settled to the requester's ledgers, the sub-worker's included.
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
    // The recent list: the headline counts are the whole hire's (as under result.tree, which the badge uses); the
    // hired worker's own counts are under result.own, so no zero stands beside the badge.
    const listed = (await (await get("/api/hires")).json()) as any;
    expect(listed).toMatchObject({ hires: [{ id, nested: true, result: { reservedCalls: 1, verifiedCalls: 1, paidCalls: 1, own: { reservedCalls: 0, paidCalls: 0, verifiedCalls: 0 }, allCallsVerified: false, badge: "FINISHED", tree: { reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, subWorkerVerifiedCalls: 1 } } }] });
    expect(listed.note).toContain("count the WHOLE hire");
    expect(listed.note).toContain("result.own");
    expect(await (await get("/hire")).text()).toContain("<strong>FINISHED</strong> · 1 verified call(s) (1 by its sub-worker)");

    // A nested view published before the tree totals and the badge decision existed gets them on reading, from that
    // same published view and by the same rules (a recorded problem still makes it incomplete, hence not VERIFIED).
    const viewFile = path.join(root, "hire", id, "view.json");
    const published = JSON.parse(readFileSync(viewFile, "utf8"));
    delete published.hire.summary.tree;
    delete published.verification;
    delete published.delegated.recordsComplete;
    delete published.delegated.children[0].recordsComplete;
    writePrivateJson(viewFile, published);
    clock += 5_000;
    const reread = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(reread.hire.summary.tree).toMatchObject({ verifiedCalls: 1, paidCalls: 1, committedAtomic: "11000", complete: false });
    expect(reread.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false });
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ allCallsVerified: false, badge: "FINISHED", tree: { verifiedCalls: 1, subWorkerVerifiedCalls: 1 } });
    // A stored decision is never trusted: a file that claims VERIFIED and a complete, problem-free tree is still served
    // by the current rule, from the requester's records on disk (whose delegated verdict reports the problem).
    published.verification = { allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true };
    published.hire.summary.tree = { reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, complete: true, everyNodeVerified: true };
    published.delegated.children[0].problems = [];
    published.delegated.recordsComplete = true;
    published.delegated.children[0].recordsComplete = true;
    writePrivateJson(viewFile, published);
    clock += 5_000;
    const stale = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(stale.delegated.children[0].problems).toEqual(["child_result_call_differs:1"]);
    expect(stale.hire.summary.tree).toMatchObject({ complete: false });
    expect(stale.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false });
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    expect(await (await get("/hire")).text()).toContain("<strong>FINISHED</strong> · 1 verified call(s) (1 by its sub-worker)");

    // The no-JavaScript view: escaped, links only of checked shape.
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain("Sub-worker worker-01.subetha-agents.eth (hire seq 1)");
    expect(html).toContain("Refused hire (seq 2)");
    expect(html).toContain("Whole hire (the worker and its sub-workers):</strong> 1 verified call(s), 1 paid as the Router confirmed, 1 reserved; of these, by its sub-worker(s): 1 verified, 1 paid, 1 reserved. Committed against the cap: 11000 smallest units (0.011 test USDC).");
    expect(html).toContain("used 11000 smallest units (0.011 test USDC) of 40000 smallest units (0.04 test USDC), 1 of 2 calls, per call at most 20000 smallest units (0.02 test USDC)");
    expect(html).toContain(`proven response sha256 <code>${RESPONSE_SHA}</code>`);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain(`href="https://sepolia.basescan.org/tx/${TX}"`);
  });

  it("a nested hire that is still running says its totals are provisional (inProgress), never that records could not be read; when it has finished the note is the finished one", async () => {
    // The requester's run is held open after it has written the sub-worker's records, so the view is read mid-hire.
    const inner = requesterDouble({ runs: [] });
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let reached!: () => void;
    const written = new Promise<void>((done) => (reached = done));
    desk = newDesk({}, {
      run: async (input) => {
        const outcome = await inner.run(input);
        reached();
        await held;
        return outcome;
      },
      verdict: inner.verdict,
    });
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await written;
    const running = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(running).toMatchObject({ state: "running", mode: "nested" });
    expect(running).not.toHaveProperty("verification");
    const tree = running.hire.summary.tree;
    // `complete` is as computed (this double's verdict reports a problem); the note is about progress only.
    expect(tree).toMatchObject({ reservedCalls: 1, verifiedCalls: 1, complete: false, inProgress: true, note: `${TREE_TOTALS_NOTE} ${TREE_IN_PROGRESS_NOTE}` });
    expect(tree.note).toContain("still in progress");
    expect(tree.note).toContain("provisional");
    expect(tree.note).not.toContain("NOT complete");
    expect(tree.note).not.toContain("could not be read");
    expect(running.hire.summary.wholeHire).toMatchObject({ reservedCalls: 1, verifiedCalls: 1, inProgress: true });
    // The no-JavaScript view prints that same note.
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain("This hire is still in progress: these totals are provisional");
    expect(html).not.toContain("These totals are NOT complete");
    // The page script says the same for a running hire, before it would say anything about records.
    expect(readFileSync(path.join(publicDir, "hire.js"), "utf8")).toContain('tree.inProgress ? " The hire is still in progress: these totals are provisional."');

    release();
    await desk.idle();
    clock += 5_000;
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.state).toBe("done");
    // Finished: the rule's own note (here: records that disagree), and no in-progress mark anywhere.
    expect(done.hire.summary.tree).toMatchObject({ complete: false, note: `${TREE_TOTALS_NOTE} ${TREE_INCOMPLETE_NOTE}` });
    expect(done.hire.summary.tree).not.toHaveProperty("inProgress");
    expect(done.hire.summary.wholeHire).not.toHaveProperty("inProgress");
    expect(done.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
  });

  it("each sub-worker has its operator note (fixed when the hire started) and its own filled-in check commands, in the JSON and without JavaScript", async () => {
    const SCRIPT_NOTE = "deterministic script, no model";
    desk = newDesk({ workerNotes: { [NAME]: "LLM agent (Anthropic Claude via API)", [CHILD]: SCRIPT_NOTE } }, requesterDouble({ runs: [], clean: true }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
    const note = { text: SCRIPT_NOTE, declaredBy: "operator", verifiedByRequester: false, label: OPERATOR_NOTE_LABEL };
    expect(view.delegated.children[0].worker.operatorNote).toEqual(note);

    // independentCheck: the root's lines as before, then one entry per sub-worker with its own jq paths and name.
    const check = view.independentCheck;
    expect(check.cast[0]).toBe(`curl -s https://demo.example.org/api/hire/${id} > hire.json`);
    expect(check.cast[1]).toContain(".hire.signedTexts.signer");
    expect(check.subWorkers).toHaveLength(1);
    const sub = check.subWorkers[0];
    expect(sub).toMatchObject({ index: 0, ensName: CHILD, signedTexts: "delegated.children[0].signedTexts" });
    expect(sub.cast).toEqual([
      `cast wallet verify --address "$(jq -r '.delegated.children[0].signedTexts.signer' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.acceptance.text' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.acceptance.signature' hire.json)"`,
      `cast wallet verify --address "$(jq -r '.delegated.children[0].signedTexts.signer' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.answer.text' hire.json)" "$(jq -r '.delegated.children[0].signedTexts.answer.signature' hire.json)"`,
    ]);
    expect(sub.ens.rpcCheck).toBe(SEPOLIA_RPC_CHECK);
    expect(sub.ens.cast.address).toContain(`$(cast namehash ${CHILD})`);
    expect(sub.ens.cast.address).toContain(dnsEncodeHex(CHILD));
    expect(check.scope).toBe(OUTSIDER_CHECK_SCOPE);

    // Without JavaScript: the sub-worker's note with its label.
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain(`What runs sub-worker ${CHILD} (the operator&#39;s statement):</strong> ${SCRIPT_NOTE} <em>Declared by the operator`);
    // The page script prints the sub-worker commands as text, after the root's.
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).toContain("(check.subWorkers || []).forEach");
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);

    // Served again from the records, by a service whose configuration now says something else (or nothing): the
    // sub-worker keeps the note of its hire, the commands are built again, and the badge is unchanged.
    clock += 60_000;
    for (const later of [newDesk({ workerNotes: { [CHILD]: "something else" } }, requesterDouble({ runs: [], clean: true })), newDesk({}, requesterDouble({ runs: [], clean: true }))]) {
      const again = later.view(id) as any;
      expect(again.delegated.children[0].worker.operatorNote).toEqual(note);
      expect(again.independentCheck.subWorkers[0].cast).toEqual(sub.cast);
      expect(again.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
    }
    // A view published before these commands covered sub-workers gets them when it is served.
    const viewFile = path.join(root, "hire", id, "view.json");
    const published = JSON.parse(readFileSync(viewFile, "utf8"));
    delete published.independentCheck.subWorkers;
    delete published.independentCheck.scope;
    writePrivateJson(viewFile, published);
    clock += 60_000;
    expect(((await (await get(`/api/hire/${id}`)).json()) as any).independentCheck).toMatchObject({ scope: OUTSIDER_CHECK_SCOPE, subWorkers: [{ index: 0, ensName: CHILD }] });
  });

  it("a saved view is always recomputed as it is served: an old-shape nested view with its homes on disk is VERIFIED when the records are clean, and a stored VERIFIED never survives an unclean ending or a count mismatch", async () => {
    desk = newDesk({}, requesterDouble({ runs: [], clean: true }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    const viewFile = path.join(root, "hire", id, "view.json");
    const home = path.join(root, "hire", id, "main", `task-${id}`, "requester-home");
    const fresh = JSON.parse(readFileSync(viewFile, "utf8"));
    expect(fresh.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
    let published: any;
    const serve = async (): Promise<{ view: any; recent: any; html: string; list: string }> => {
      writePrivateJson(viewFile, published);
      clock += 5_000;
      return { view: await (await get(`/api/hire/${id}`)).json(), recent: ((await (await get("/api/hires")).json()) as any).hires[0].result, html: await (await get(`/hire/${id}`)).text(), list: await (await get("/hire")).text() };
    };
    /** The view as a service before these fields existed saved it (the shape of the nested hires already published). */
    const oldShape = (): any => {
      const old = JSON.parse(JSON.stringify(fresh));
      delete old.verification;
      delete old.hire.summary.tree;
      delete old.delegated.recordsComplete;
      for (const child of old.delegated.children) {
        delete child.recordsComplete;
        delete child.ledgerReservedCalls;
        delete child.ended;
        for (const call of child.calls) delete call.responseSha256;
      }
      return old;
    };
    const STALE = { allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true };

    // 1. Old shape, homes on disk, clean records: VERIFIED everywhere, with the new figures read from the records.
    published = oldShape();
    const old = await serve();
    expect(old.view.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
    expect(old.view.hire.summary.tree).toMatchObject({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, committedAtomic: "11000", complete: true, everyNodeVerified: true });
    expect(old.view.delegated.children[0]).toMatchObject({ ledgerReservedCalls: 1, recordsComplete: true, calls: [{ responseSha256: RESPONSE_SHA }] });
    expect(old.recent).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", tree: { verifiedCalls: 1, subWorkerVerifiedCalls: 1 } });
    expect(old.html).toContain("<strong>VERIFIED</strong>: every reserved call was verified by the requester (1 of 1 reserved call(s) verified)");
    expect(old.list).toContain("<strong>VERIFIED</strong> · 1 verified call(s) (1 by its sub-worker)");

    // 2. A stored VERIFIED with an unclean ending: FINISHED (homes on disk).
    for (const ended of ["worker_gone", "idle_timeout", "mandate_expired"]) {
      published = { ...fresh, verification: STALE, hire: { ...fresh.hire, ended } };
      const unclean = await serve();
      expect(unclean.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
      expect(unclean.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
      expect(unclean.html).toContain("<strong>FINISHED</strong>, not all verified");
      expect(unclean.list).toContain("<strong>FINISHED</strong> · 1 verified call(s)");
    }

    // 3. A stored VERIFIED, while the sub-worker's ledger on disk now shows a second reservation: incomplete, FINISHED.
    published = { ...fresh, verification: STALE };
    const childLedger = path.join(home, "children", CHILD_ID, "ledger.jsonl");
    const childLedgerBefore = readFileSync(childLedger, "utf8");
    appendLedger(childLedger, { type: "call_reserved", callNumber: 2, orderId: "o-2", intentSha256: "22".repeat(32), quoteId: "q-2", paymentId: "pay-2", total: "11000", upstream: "10000", routerFee: "1000" }, now);
    const childMismatch = await serve();
    // (The sub-worker's per-call records now show two reserved calls, its section one: the records disagree.)
    expect(childMismatch.view.verification.recordsUnreadable).toContain("no longer agree");
    expect(childMismatch.view.hire.summary.tree.complete).toBe(false);
    expect(childMismatch.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    expect(childMismatch.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    // ... and with the sub-worker's ledger damaged (unreadable): no count, incomplete, FINISHED.
    writeFileSync(childLedger, "not a ledger line\n");
    const childUnreadable = await serve();
    // (A ledger that cannot be read makes the whole re-read fail: the view is served as unreadable.)
    expect(childUnreadable.view.verification.recordsUnreadable).toContain("could not be read");
    expect(childUnreadable.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    writeFileSync(childLedger, childLedgerBefore);
    expect((await serve()).view.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });

    // 4. A stored VERIFIED, while the root's ledger on disk shows a reservation its task verdict does not count.
    const rootLedger = path.join(home, "ledger.jsonl");
    const rootLedgerBefore = readFileSync(rootLedger, "utf8");
    appendLedger(rootLedger, { type: "call_reserved", callNumber: 1, orderId: "o-r", intentSha256: "33".repeat(32), quoteId: "q-r", paymentId: "pay-r", total: "11000", upstream: "10000", routerFee: "1000" }, now);
    const rootMismatch = await serve();
    expect(rootMismatch.view.verification.recordsUnreadable).toContain("no longer agree");
    expect(rootMismatch.view.hire.summary.tree.complete).toBe(false);
    expect(rootMismatch.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    expect(rootMismatch.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    writeFileSync(rootLedger, rootLedgerBefore);

    // 5. The homes are gone: only the saved view is left. A view and its home are kept and pruned together, so a
    // view without its home has lost every record behind the badge. Whatever its own fields say (the clean view as
    // published, the old shape, a stored VERIFIED, any count in any combination), it is served as unreadable:
    // FINISHED, records not complete, its published display fields kept. The view's own fields never decide.
    rmSync(path.join(root, "hire", id, "main"), { recursive: true, force: true });
    const variants: any[] = [fresh, { ...fresh, verification: STALE }, oldShape(), { ...oldShape(), verification: STALE }];
    const journalDiffers = oldShape();
    journalDiffers.delegated.children[0].budget.used.calls = 2;
    const noJournalCount = oldShape();
    delete noJournalCount.delegated.children[0].budget.used.calls;
    const nullLedgerCount = { ...oldShape(), verification: STALE };
    nullLedgerCount.delegated.children[0].ledgerReservedCalls = null;
    variants.push(journalDiffers, noJournalCount, nullLedgerCount);
    variants.push({ ...fresh, verification: STALE, hire: { ...fresh.hire, ended: "idle_timeout" } });
    variants.push({ ...fresh, verification: STALE, hire: { ...fresh.hire, spending: { ...fresh.hire.spending, reservedCalls: 2 } } });
    for (const variant of variants) {
      published = variant;
      const gone = await serve();
      expect(gone.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      expect(gone.view.verification.recordsUnreadable).toContain("could not be read");
      expect(gone.view.hire.summary.tree.complete).toBe(false);
      expect(gone.view.delegated.children[0]).toMatchObject({ ensName: CHILD, status: "answered" });
      expect(gone.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
      expect(gone.html).toContain("<strong>FINISHED</strong>, not all verified");
      expect(gone.list).toContain("<strong>FINISHED</strong> · 1 verified call(s)");
    }
  });

  it("records on disk that cannot be read never restore a stored VERIFIED: the view keeps its published fields and is FINISHED, records not complete", async () => {
    desk = newDesk({}, requesterDouble({ runs: [], clean: true }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    const viewFile = path.join(root, "hire", id, "view.json");
    const home = path.join(root, "hire", id, "main", `task-${id}`, "requester-home");
    const childDir = path.join(home, "children", CHILD_ID);
    const fresh = JSON.parse(readFileSync(viewFile, "utf8"));
    expect(fresh.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
    // The published file claims VERIFIED and holds clean, complete-looking fields.
    const stale = { ...fresh, verification: { allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true } };
    let round = 0;
    const serve = async (): Promise<{ view: any; recent: any; html: string; text: string }> => {
      // Written anew each time (a different size), so the saved-view cache is not what answers.
      round += 1;
      writePrivateJson(viewFile, { ...stale, round: "x".repeat(round) });
      const response = await get(`/api/hire/${id}`);
      const text = await response.text();
      clock += 5_000;
      return { view: JSON.parse(text), recent: ((await (await get("/api/hires")).json()) as any).hires[0].result, html: await (await get(`/hire/${id}`)).text(), text };
    };
    const expectUnreadable = (served: { view: any; recent: any; html: string }): void => {
      expect(served.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false, verifiedCalls: 1, reservedCalls: 1 });
      expect(served.view.verification.recordsUnreadable).toContain("could not be read");
      expect(served.view.hire.summary.tree).toMatchObject({ complete: false, verifiedCalls: 1 });
      expect(served.view.hire.summary.tree.note).toContain("could not be read");
      // The published display fields stay.
      expect(served.view.delegated.children[0]).toMatchObject({ ensName: CHILD, status: "answered" });
      expect(served.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED", tree: { verifiedCalls: 1 } });
      expect(served.html).toContain("<strong>FINISHED</strong>, not all verified");
    };
    const withDamage = async (file: string, damaged: string | undefined, check: (served: { view: any; recent: any; html: string; text: string }) => void): Promise<void> => {
      const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
      if (damaged === undefined) rmSync(file);
      else writeFileSync(file, damaged);
      check(await serve());
      if (before === undefined) rmSync(file, { force: true });
      else writeFileSync(file, before);
      // Repaired: the records decide again, and they are clean.
      expect((await serve()).view.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", recordsComplete: true });
    };
    expect((await serve()).view.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });

    // A sub-worker hire record cut down to its version line: it passes the reader's first check, and reading it throws.
    await withDamage(path.join(childDir, "hire.json"), JSON.stringify({ version: HIRE_RECORD_VERSION }), expectUnreadable);
    // The same for the root's own hire record.
    await withDamage(path.join(home, "hire.json"), JSON.stringify({ version: HIRE_RECORD_VERSION }), expectUnreadable);
    // A record file that is simply gone. Each of these is written by the requester before the first reservation (or,
    // for the answer and the sub-worker's result, before the hire can end "done" / the sub-worker can be "answered"),
    // so a root or sub-worker home without one has lost records: unreadable, FINISHED.
    for (const name of ["hire.json", "mandate.json", "hire-input.json", "worker-answer.json", "task-verdict.json"]) await withDamage(path.join(home, name), undefined, expectUnreadable);
    for (const name of ["hire.json", "mandate.json", "child-mandate.json", "hire-input.json", "worker-answer.json", "child-result.json"]) await withDamage(path.join(childDir, name), undefined, expectUnreadable);
    // A truncated hire record, and a task verdict that is not JSON.
    await withDamage(path.join(childDir, "hire.json"), '{"version": "subetha-hire-re', expectUnreadable);
    await withDamage(path.join(home, "task-verdict.json"), "{ not json", expectUnreadable);
    await withDamage(path.join(home, "task-verdict.json"), "[]", expectUnreadable);
    // The ROOT's ledger deleted. This root reserved no call itself, so an absent ledger reads like "nothing reserved"
    // and would agree with its task verdict's zero. But the desk appends `mandate_created` to every root's ledger
    // before the hire starts (and the child runner to every sub-worker's): a home without its ledger file has lost
    // records. FINISHED, records not complete.
    await withDamage(path.join(home, "ledger.jsonl"), undefined, expectUnreadable);
    // The same for a root ledger emptied (its first line gone), and for the sub-worker's ledger deleted or emptied.
    await withDamage(path.join(home, "ledger.jsonl"), "", expectUnreadable);
    await withDamage(path.join(childDir, "ledger.jsonl"), undefined, expectUnreadable);
    await withDamage(path.join(childDir, "ledger.jsonl"), "", expectUnreadable);
    // An entry under children/ that is not a sub-worker home.
    privateDir(path.join(home, "children", "not-a-child"));
    expectUnreadable(await serve());
    rmSync(path.join(home, "children", "not-a-child"), { recursive: true });
    // The re-read is rejected by the output guard (a record now holds a value that must never be emitted): the value
    // is not served, and the stored VERIFIED does not come back.
    const childRecord = JSON.parse(readFileSync(path.join(childDir, "hire.json"), "utf8"));
    await withDamage(path.join(childDir, "hire.json"), JSON.stringify({ ...childRecord, worker: { ...childRecord.worker, agentContext: `leak ${CANARY.bearer}` } }), (served) => {
      expectUnreadable(served);
      expect(served.text).not.toContain(CANARY.bearer);
      expect(served.html).not.toContain(CANARY.bearer);
    });
    // The delegated verdict cannot be decided from the records (the requester's code throws): not VERIFIED either.
    // (That is case (b): the records were read, and they do not show a complete tree.)
  });

  it("the verified count behind the badge comes from the per-call records as they are now, for the root's own call and for the sub-worker's: a deleted or damaged call verdict, or a task verdict claiming more, gives FINISHED", async () => {
    desk = newDesk({}, requesterDouble({ runs: [], clean: true, rootCall: true }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    const home = path.join(root, "hire", id, "main", `task-${id}`, "requester-home");
    const served = async (): Promise<any> => {
      clock += SAVED_VIEW_TTL_MS + 1_000;
      const view = (await (await get(`/api/hire/${id}`)).json()) as any;
      expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ badge: view.verification.badge, allCallsVerified: view.verification.allCallsVerified });
      return view;
    };
    // Clean: the root's own verified call and the sub-worker's verified call, two of two.
    const clean = await served();
    expect(clean.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 2, reservedCalls: 2, recordsComplete: true });
    expect(clean.hire.summary.tree).toMatchObject({ own: { reservedCalls: 1, verifiedCalls: 1 }, subWorkers: { reservedCalls: 1, verifiedCalls: 1 }, complete: true, everyNodeVerified: true });
    const damage = async (file: string, content: string | undefined): Promise<void> => {
      const before = readFileSync(file);
      if (content === undefined) rmSync(file);
      else writeFileSync(file, content);
      const damaged = await served();
      expect(damaged.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      expect(damaged.verification.recordsUnreadable).toContain("no longer agree");
      expect(damaged.hire.summary.tree.complete).toBe(false);
      writeFileSync(file, before);
      expect((await served()).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 2, reservedCalls: 2 });
    };
    for (const callHome of [home, path.join(home, "children", CHILD_ID)]) {
      const verdictFile = path.join(callDirFor(callHome, 1), "verdict.json");
      const verdict = JSON.parse(readFileSync(verdictFile, "utf8"));
      await damage(verdictFile, undefined);
      await damage(verdictFile, "{ not json");
      await damage(verdictFile, JSON.stringify({ ...verdict, verified: false, unverifiedReason: "no_bundle" }));
      await damage(verdictFile, JSON.stringify({ ...verdict, orderId: "another-order" }));
      await damage(path.join(callDirFor(callHome, 1), "response.bin"), undefined);
      // The response file must still be the bytes the verdict recorded: emptied, or same length but other bytes.
      await damage(path.join(callDirFor(callHome, 1), "response.bin"), "");
      await damage(path.join(callDirFor(callHome, 1), "response.bin"), '{"price":9999.9}\n');
    }
    // The root's stored task verdict claims more verified calls than its per-call records support, or fewer.
    const taskVerdictFile = path.join(home, "task-verdict.json");
    const taskVerdict = JSON.parse(readFileSync(taskVerdictFile, "utf8"));
    await damage(taskVerdictFile, JSON.stringify({ ...taskVerdict, summary: { ...taskVerdict.summary, paidCalls: 2, verifiedCalls: 2 } }));
    await damage(taskVerdictFile, JSON.stringify({ ...taskVerdict, summary: { ...taskVerdict.summary, verifiedCalls: 0 } }));
    await damage(taskVerdictFile, undefined);
  });

  it("after a restart with the nested option off, published nested hires are still judged from their records: clean stays VERIFIED, a missing or damaged sub-worker ledger gives FINISHED, and no verdict code at all gives FINISHED", async () => {
    desk = newDesk({}, requesterDouble({ runs: [], clean: true }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    expect((desk.view(id) as any).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
    const childLedger = path.join(root, "hire", id, "main", `task-${id}`, "requester-home", "children", CHILD_ID, "ledger.jsonl");
    const ledgerBefore = readFileSync(childLedger, "utf8");

    // The same data directory, a new process: HIRE_DELEGATED_ENABLED=0 (no `delegated` configuration). The read-only
    // verdict code is still there, as `hireDeskFromEnv` always loads it.
    const { delegated: _off, ...withoutNested } = config();
    const restarted = newDesk(withoutNested, requesterDouble({ runs: [], clean: true }), true);
    expect(restarted.config.delegated).toBeUndefined();
    expect((await restarted.info()) as any).not.toHaveProperty("delegated");
    // Starting a nested hire is refused there; reading the published one is not.
    expect(await restarted.start({ name: NAME, apis: ["eth-price"], delegated: true }, "203.0.113.9")).toMatchObject({ ok: false, error: "delegated_off" });
    const clean = restarted.view(id) as any;
    expect(clean.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
    // Rebuilt from the records, not taken from the file: the sub-worker's ledger count is the one on disk.
    expect(clean.delegated.children[0]).toMatchObject({ ledgerReservedCalls: 1, recordsComplete: true });
    expect(restarted.recent(10)[0]!.result).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });

    // The sub-worker's ledger removed, then damaged: FINISHED, also once the cache window has passed.
    rmSync(childLedger);
    clock += SAVED_VIEW_TTL_MS + 1_000;
    const removed = restarted.view(id) as any;
    // Every home gets its ledger when it is created: a home without one has lost records, and is served as unreadable.
    expect(removed.verification.recordsUnreadable).toContain("could not be read");
    expect(removed.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    expect(restarted.recent(10)[0]!.result).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    writeFileSync(childLedger, "not a ledger line\n");
    clock += SAVED_VIEW_TTL_MS + 1_000;
    expect((restarted.view(id) as any).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    writeFileSync(childLedger, ledgerBefore);
    clock += SAVED_VIEW_TTL_MS + 1_000;
    expect((restarted.view(id) as any).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });

    // A desk with no verdict code at all, the home on disk and clean published fields: the records cannot be read,
    // so the view is served as unreadable (FINISHED), never by its saved fields.
    for (const bare of [newDesk(withoutNested, undefined, true), newDesk({}, undefined)]) {
      const served = bare.view(id) as any;
      expect(served.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false, verifiedCalls: 1, reservedCalls: 1 });
      expect(served.verification.recordsUnreadable).toContain("could not be read");
      expect(served.hire.summary.tree).toMatchObject({ complete: false });
      expect(served.delegated.children[0]).toMatchObject({ ensName: CHILD, status: "answered" });
      expect(bare.recent(10)[0]!.result).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    }
    // The job note without its nested terms (damaged): unreadable as well, with the verdict code present.
    const jobFile = path.join(root, "hire", id, "job.json");
    const job = JSON.parse(readFileSync(jobFile, "utf8"));
    const { delegated: _terms, ...withoutTerms } = job;
    writePrivateJson(jobFile, withoutTerms);
    expect((newDesk(withoutNested, requesterDouble({ runs: [], clean: true }), true).view(id) as any).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    writePrivateJson(jobFile, job);
    // With the home gone there is no fall-back to the published view's own (clean) fields either: every record behind
    // the badge is missing, so the view is served as unreadable, with or without the verdict code.
    rmSync(path.join(root, "hire", id, "main"), { recursive: true, force: true });
    for (const gone of [newDesk(withoutNested, undefined, true), newDesk(withoutNested, requesterDouble({ runs: [], clean: true }), true), newDesk({}, requesterDouble({ runs: [], clean: true }))]) {
      const served = gone.view(id) as any;
      expect(served.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false, verifiedCalls: 1, reservedCalls: 1 });
      expect(served.verification.recordsUnreadable).toContain("could not be read");
      expect(gone.recent(10)[0]!.result).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    }
  });

  it("finished hires are rebuilt from disk at most once per window: one bounded cache shared by the detail, the page and the recent list", async () => {
    desk = newDesk({ retain: 2 }, requesterDouble({ runs: [], clean: true }));
    await boot(desk);
    const start = async (): Promise<string> => {
      const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
      await desk.idle();
      clock += 3_000;
      return id;
    };
    const count = (id: string): number => rebuilt.filter((entry) => entry === id).length;
    const first = await start();
    rebuilt = [];
    // Two detail reads, the no-JavaScript page and the recent list (rebuilt after its own 2 s cache): one disk read.
    expect(((await (await get(`/api/hire/${first}`)).json()) as any).verification.badge).toBe("VERIFIED");
    expect(((await (await get(`/api/hire/${first}`)).json()) as any).verification.badge).toBe("VERIFIED");
    expect(await (await get(`/hire/${first}`)).text()).toContain("<strong>VERIFIED</strong>");
    clock += 3_000;
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result.badge).toBe("VERIFIED");
    clock += 3_000;
    expect(await (await get("/hire")).text()).toContain("<strong>VERIFIED</strong>");
    expect(count(first)).toBe(1);
    // Inside the window a record damaged on disk is not seen yet; after the window (30 s) it is.
    const childHire = path.join(root, "hire", first, "main", `task-${first}`, "requester-home", "children", CHILD_ID, "hire.json");
    const before = readFileSync(childHire, "utf8");
    writeFileSync(childHire, JSON.stringify({ version: HIRE_RECORD_VERSION }));
    clock += 3_000;
    expect(((await (await get(`/api/hire/${first}`)).json()) as any).verification.badge).toBe("VERIFIED");
    expect(count(first)).toBe(1);
    clock = T0 + 3_000 + SAVED_VIEW_TTL_MS + 3_000;
    expect(((await (await get(`/api/hire/${first}`)).json()) as any).verification).toMatchObject({ badge: "FINISHED", recordsComplete: false });
    expect(count(first)).toBe(2);
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result.badge).toBe("FINISHED");
    expect(count(first)).toBe(2);
    writeFileSync(childHire, before);
    // A view file written again is served at once, not from the cache.
    const viewFile = path.join(root, "hire", first, "view.json");
    writePrivateJson(viewFile, { ...JSON.parse(readFileSync(viewFile, "utf8")), rewritten: true });
    expect(((await (await get(`/api/hire/${first}`)).json()) as any).verification.badge).toBe("VERIFIED");
    expect(count(first)).toBe(3);

    // Bounded (here: 2 entries, the number of hires kept): a third finished hire evicts the oldest entry.
    const second = await start();
    const third = await start();
    // (Starting a hire reads the recent list, which fills the same cache: let those entries expire first.)
    clock += SAVED_VIEW_TTL_MS + 1_000;
    rebuilt = [];
    await get(`/api/hire/${second}`);
    await get(`/api/hire/${third}`);
    await get(`/api/hire/${second}`);
    await get(`/api/hire/${third}`);
    expect([count(second), count(third)]).toEqual([1, 1]);
    // `first` was pruned with its files when the third hire closed (retain 2): its cache entry went with it.
    expect((await get(`/api/hire/${first}`)).status).toBe(404);
    expect(count(first)).toBe(0);
  });

  it("the saved-view cache never holds more entries than its bound", async () => {
    desk = newDesk({ retain: 50 }, requesterDouble({ runs: [], clean: true }));
    await boot(desk);
    // Finished plain hires of an earlier process, each with its home and the records a hire leaves (so each is
    // VERIFIED from its records): more of them than the cache may hold.
    expect(SAVED_VIEW_CACHE_MAX).toBeGreaterThan(50);
    const ids = Array.from({ length: 60 }, (_, index) => index.toString(16).padStart(24, "0"));
    for (const id of ids) plainHire(id, [true]);
    // retain 50 is the bound here (the smaller of HIRE_RETAIN and SAVED_VIEW_CACHE_MAX).
    for (const id of ids.slice(0, 60)) expect(desk.view(id)).toMatchObject({ verification: { badge: "VERIFIED", allCallsVerified: true, recordsComplete: true, verifiedCalls: 1, reservedCalls: 1 } });
    expect(rebuilt).toHaveLength(60);
    // The last 50 read are still held; the first 10 were evicted and are rebuilt when read again.
    rebuilt = [];
    for (const id of ids.slice(10, 60)) desk.view(id);
    expect(rebuilt).toHaveLength(0);
    desk.view(ids[0]!);
    expect(rebuilt).toEqual([ids[0]]);
    // Writes 60 hires to disk: about 10 s alone, over the default 30 s when the whole suite runs in parallel.
  }, 180_000);

  it("a saved plain view with a stored VERIFIED is recomputed too", async () => {
    const { delegated: _off, ...plainConfig } = config();
    desk = newDesk(plainConfig, undefined, true);
    await boot(desk);
    // No hire ran here: a finished plain hire as an earlier process would have left it, its home with the records a
    // hire leaves and a view file that claims VERIFIED whatever the records say. The records decide.
    const id = "b".repeat(24);
    const serve = async (calls: readonly boolean[], options: Parameters<typeof plainHire>[2] = {}): Promise<any> => {
      plainHire(id, calls, options);
      clock += SAVED_VIEW_TTL_MS + 1_000;
      return { view: await (await get(`/api/hire/${id}`)).json(), recent: ((await (await get("/api/hires")).json()) as any).hires[0].result };
    };
    // Two reserved calls, both verified, ended "done": VERIFIED, from the records (the file's own counts are wrong).
    const clean = await serve([true, true]);
    expect(clean.view.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 2, reservedCalls: 2, recordsComplete: true });
    expect(clean.view.hire.spending).toMatchObject({ fromRequesterLedger: true, committedAtomic: "22000", reservedCalls: 2 });
    expect(clean.recent).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 2 });
    // One verified and one unverified call, every record saying so: complete records, FINISHED by the rule.
    const mixed = await serve([true, false]);
    expect(mixed.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 2, recordsComplete: true });
    expect(mixed.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    // An unclean ending, recorded by the requester and published: complete records, FINISHED by the rule.
    const unclean = await serve([true, true], { ended: "worker_gone" });
    expect(unclean.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 2, reservedCalls: 2, recordsComplete: true });
    // The published ending says "done" while the requester's own record of the hire says otherwise: unreadable.
    const endingDiffers = await serve([true, true], { ended: "worker_gone", publishedEnded: "done" });
    expect(endingDiffers.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    expect(endingDiffers.view.verification.recordsUnreadable).toContain("no longer agree");
    // The stored task verdict counts fewer, or more, calls than the per-call records show: unreadable.
    for (const taskVerdict of [{ paidCalls: 1, verifiedCalls: 1 }, { paidCalls: 3, verifiedCalls: 3 }]) {
      const differs = await serve([true, true], { taskVerdict });
      expect(differs.view.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      expect(differs.view.verification.recordsUnreadable).toContain("no longer agree");
      expect(differs.recent).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    }
    // The home removed, the view file (claiming VERIFIED, with clean fields) left: unreadable.
    await serve([true, true]);
    rmSync(path.join(root, "hire", id, "main"), { recursive: true, force: true });
    clock += SAVED_VIEW_TTL_MS + 1_000;
    const gone = (await (await get(`/api/hire/${id}`)).json()) as any;
    // (The counts shown are then the published ones, which the note says are not confirmed against the records.)
    expect(gone.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false, verifiedCalls: 9, reservedCalls: 9 });
    expect(gone.verification.recordsUnreadable).toContain("could not be read");
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
  });

  it("a verdict that cannot be decided yet is shown as not available, and the page never trusts verdict fields", async () => {
    const recorder: Recorder = { runs: [] };
    desk = newDesk({}, requesterDouble(recorder, { verdict: false }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view.delegated).toMatchObject({ available: false });
    // Without the delegated verdict nothing of a sub-worker is counted, and the totals say they are incomplete.
    expect(view.hire.summary.tree).toMatchObject({ reservedCalls: 0, paidCalls: 0, verifiedCalls: 0, committedAtomic: "0", subWorkers: { count: 0, verifiedCalls: 0 }, complete: false });
    expect(view.hire.summary.tree.note).toContain("only the hired worker's own calls are counted");
    // Settlement still reads the sub-worker's ledger.
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
  });
});

describe("/hire nested option: rendering pieces", () => {
  it("delegatedView drops fields of the wrong shape and never builds a path from a child id", () => {
    const hostile = verdictDouble("task-x") as any;
    hostile.delegated.children[0].childTaskId = "../../etc";
    hostile.delegated.children[0].ensName = HOSTILE;
    hostile.delegated.children[0].snapshot = { address: "javascript:alert(1)", block: "1; DROP", blockHash: "x" };
    hostile.delegated.tree.nodes[0].used.consumed = "-1";
    const view = delegatedView({ rootHome: root, verdict: hostile, active: false, allowed: { childNames: [CHILD, "<b>.eth"], maxChildren: 1 }, operated: [] }) as any;
    expect(view.allowed.childNames).toEqual([CHILD]);
    expect(view.children[0].childTaskId).toBe("");
    expect(view.children[0].ensName).toBe("<script>alert(1)</script>evil <img src=x onerror=alert(2)>");
    expect(view.children[0].snapshot).toEqual({ address: null, block: null, blockHash: null, links: {} });
    expect(view.children[0].worker).toBeUndefined();
    // Without a child home the call is shown from the verdict only.
    expect(view.children[0].calls[0]).toEqual({ callNumber: 1, url: "https://api.example.com/v1/price", verified: { state: "pass" } });
    expect(view.tree.nodes[0].used.consumedAtomic).toBe("0");
    const html = hireNoscript({ id: "a".repeat(24), state: "done", name: NAME, hire: {}, delegated: view, contrast: {} });
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&lt;script&gt;");
  });

  it("delegatedAnswerOf reads worker-answer.json only (R1's full answer, child-citing claims kept), never delegated-answer.json", () => {
    const home = privateDir(path.join(root, "answer-home"));
    const claims = [{ text: "ETH 3120.5", callNumber: 1, quote: "3120.5", childTaskId: CHILD_ID }];
    // Missing primary file: no answer, even when R1's copy exists (the view and the audit would have none either).
    writePrivateJson(path.join(home, "delegated-answer.json"), { version: "subetha-delegated-answer-v1", taskId: "task-x", answer: "a", claims });
    expect(delegatedAnswerOf(home)).toBeUndefined();
    // Malformed primary file: returned as is, and R2's parser refuses it (nothing is shown as backed).
    writePrivateJson(path.join(home, "worker-answer.json"), { version: "not-an-answer", claims });
    expect(parseDelegatedAgentAnswer(delegatedAnswerOf(home)).ok).toBe(false);
    writePrivateJson(path.join(home, "worker-answer.json"), { version: AGENT_ANSWER_VERSION, taskId: "task-x", answer: "b", claims });
    expect(delegatedAnswerOf(home)).toEqual({ version: AGENT_ANSWER_VERSION, taskId: "task-x", answer: "b", claims });
    expect(parseDelegatedAgentAnswer(delegatedAnswerOf(home)).ok).toBe(true);
  });

  it("a nested view with no readable records offers no answer text (never the plain rebuild) and keeps the signature", () => {
    const part = { signedTexts: { signer: CHILD_ADDRESS, acceptance: { text: "acc" }, answer: { text: "rebuilt without child rows", signature: "0xsig", validByRequester: true } } };
    for (const home of [undefined, path.join(os.tmpdir(), "no-such-home-for-nested-text")]) {
      const out = withNestedAnswerText(part, home) as any;
      expect(out.signedTexts.acceptance).toEqual({ text: "acc" });
      expect(out.signedTexts.answer).toMatchObject({ text: null, signature: "0xsig", validByRequester: true });
      expect(out.signedTexts.answer.detail).toContain("is not shown");
    }
    expect(withNestedAnswerText({}, undefined)).toEqual({});
  });

  it("ledgerFilesOf lists the root ledger and each sub-worker ledger, and refuses an unexpected entry", () => {
    const home = privateDir(path.join(root, "home"));
    expect(ledgerFilesOf(home)).toEqual([path.join(home, "ledger.jsonl")]);
    privateDir(path.join(home, "children", CHILD_ID));
    expect(ledgerFilesOf(home)).toEqual([path.join(home, "ledger.jsonl"), path.join(home, "children", CHILD_ID, "ledger.jsonl")]);
    privateDir(path.join(home, "children", "not-a-child"));
    expect(() => ledgerFilesOf(home)).toThrow();
  });

  it("the production adapter is defined (R1's and R2's code is statically part of this build)", async () => {
    const loaded = await loadDelegatedRequester();
    expect(loaded).toBeDefined();
    expect(typeof loaded?.run).toBe("function");
    expect(typeof loaded?.verdict).toBe("function");
    // A home with no mandate has no verdict yet (read-only: nothing is written).
    const home = privateDir(path.join(root, "no-mandate"));
    expect(loaded?.verdict(home)).toBeUndefined();
    expect(existsSync(path.join(home, "tree.jsonl"))).toBe(false);
  });

  it("withTreeTotals counts only what the requester's records show, and never more verified calls than reserved ones", () => {
    const own = { calls: [{ paid: { state: "paid" } }, { paid: { state: "uncertain" } }], summary: { reservedCalls: 2, paidCalls: 1, verifiedCalls: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "22000", reservedCalls: 2 } };
    const children = [
      { status: "answered", problems: [], recordsComplete: true, ledgerReservedCalls: 1, summary: { reservedCalls: 1, verifiedCalls: 5, committedAtomic: "11000" }, calls: [{ paid: { state: "paid" } }] },
      { status: "answered", problems: [], recordsComplete: true, ledgerReservedCalls: 1, summary: { reservedCalls: 1, verifiedCalls: 0, committedAtomic: "not-a-number" }, calls: [{ paid: { state: "refused_by_router" } }] },
    ];
    // The budget journal's root node: every reservation of the tree is charged to it (4 calls, 33000).
    const delegated = { available: true, tree: { nodes: [{ role: "root", used: { calls: 4, consumedAtomic: "33000", children: 2 } }] }, problems: [], recordsComplete: true, children };
    const tree = (withTreeTotals(own, delegated) as any).summary.tree;
    expect(tree).toMatchObject({ reservedCalls: 4, paidCalls: 2, verifiedCalls: 2, committedAtomic: "33000", own: { reservedCalls: 2, paidCalls: 1, verifiedCalls: 1, committedAtomic: "22000" }, subWorkers: { count: 2, reservedCalls: 2, paidCalls: 1, verifiedCalls: 1, committedAtomic: "11000" }, complete: true, everyNodeVerified: false });
    // The root's own figures are not changed.
    expect((withTreeTotals(own, delegated) as any).summary).toMatchObject({ reservedCalls: 2, paidCalls: 1, verifiedCalls: 1 });
    // No delegated verdict: the children are not counted at all.
    expect((withTreeTotals(own, { ...delegated, available: false }) as any).summary.tree).toMatchObject({ verifiedCalls: 1, paidCalls: 1, subWorkers: { count: 0 }, complete: false });
    // An entry that is not a sub-worker section, an unread root ledger, a missing tree: never complete.
    expect((withTreeTotals(own, { ...delegated, children: [...children, "not a child"] }) as any).summary.tree.complete).toBe(false);
    expect((withTreeTotals({ ...own, spending: { readable: false } }, delegated) as any).summary.tree.complete).toBe(false);
    expect((withTreeTotals(own, { ...delegated, tree: null }) as any).summary.tree.complete).toBe(false);
    expect((withTreeTotals(own, { available: true, children }) as any).summary.tree.complete).toBe(false);
  });

  describe("the VERIFIED badge is one server-side decision (verificationOf)", () => {
    const rootId = "task-" + "a".repeat(24);
    const ownNone = { ended: "done", calls: [], summary: { reservedCalls: 0, paidCalls: 0, verifiedCalls: 0, claims: 1, matchedQuotes: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "0", reservedCalls: 0 } };
    /** A finished nested view built the way the desk builds it: delegatedView over a verdict, then the tree totals. */
    const nested = (change: (verdict: any) => void, own: Record<string, unknown> = ownNone, extra: Record<string, unknown> = {}): any => {
      // The requester's own files of the sub-worker (one reserved call, ended "done") unless a test wrote others.
      if (!existsSync(path.join(root, "children", CHILD_ID))) childHome(1, "done");
      const verdict = verdictDouble(rootId) as any;
      verdict.delegated.children[0].problems = [];
      verdict.delegated.refusedHires = [];
      change(verdict);
      const delegated = delegatedView({ rootHome: root, verdict, active: false, allowed: { childNames: [CHILD], maxChildren: 1 }, operated: [] });
      const view = { state: "done", mode: "nested", hire: withTreeTotals({ ended: "done", ...own }, delegated), delegated, ...extra };
      return { view, tree: (view.hire as any).summary.tree, verification: verificationOf(view) };
    };

    it("a nested hire whose only reserved call is a sub-worker's verified call is VERIFIED; a cleanly refused hire request does not change that", () => {
      expect(nested(() => undefined).verification).toEqual({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true, rule: VERIFICATION_RULE });
      // A hire request the requester refused before anything was resolved, reserved or signed: nothing unverified exists.
      const refusedRequest = nested((verdict) => { verdict.delegated.refusedHires = [{ parentTaskId: rootId, seq: 2, reason: "hire_children" }]; });
      expect(refusedRequest.tree).toMatchObject({ complete: true, everyNodeVerified: true });
      expect(refusedRequest.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
    });

    it("one verified and one unverified call in the tree: FINISHED, with the real count kept beside it", () => {
      // The sub-worker's second call was reserved but not verified.
      childHome(2, "done");
      const inChild = nested((verdict) => {
        verdict.delegated.children[0].summary = { paidCalls: 2, verifiedCalls: 1, consumed: "22000" };
        verdict.delegated.children[0].budget.used = { consumed: "22000", calls: 2 };
        verdict.delegated.tree.nodes[0].used = { consumed: "22000", calls: 2, children: 1 };
      });
      expect(inChild.tree).toMatchObject({ reservedCalls: 2, verifiedCalls: 1, complete: true, everyNodeVerified: false });
      expect(inChild.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 2, recordsComplete: true });
      // The sub-worker's call is verified, the root's own call is not.
      childHome(1, "done");
      const inRoot = nested(() => undefined, { calls: [{ paid: { state: "paid" } }], summary: { reservedCalls: 1, paidCalls: 1, verifiedCalls: 0 }, spending: { fromRequesterLedger: true, committedAtomic: "11000", reservedCalls: 1 } });
      expect(inRoot.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 2 });
    });

    it("a sub-worker whose ledger could not be read: the totals are not complete and the hire is not VERIFIED", () => {
      const unreadable = nested((verdict) => {
        verdict.delegated.children[0].problems = ["child_ledger_unreadable"];
        verdict.delegated.children[0].summary = { paidCalls: 1, verifiedCalls: 1, consumed: "0" };
      });
      expect(unreadable.view.delegated.children[0]).toMatchObject({ recordsComplete: false, problems: ["child_ledger_unreadable"] });
      expect(unreadable.tree).toMatchObject({ complete: false, committedAtomic: "0" });
      expect(unreadable.tree.note).toContain("a zero is not a statement that nothing was reserved or paid");
      expect(unreadable.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, recordsComplete: false });
      // A problem the display drops (not a fixed code) still makes the records incomplete.
      const odd = nested((verdict) => { verdict.delegated.children[0].problems = ["<b>not a code</b>"]; });
      expect(odd.view.delegated.children[0].problems).toEqual([]);
      expect(odd.verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      // The same for a problem of the whole section.
      expect(nested((verdict) => { verdict.delegated.problems = ["tree_root_differs_from_task"]; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
    });

    it("a sub-worker that ended without an answer, or was refused, leaving a reserved call unverified: FINISHED", () => {
      const noAnswer = nested((verdict) => {
        Object.assign(verdict.delegated.children[0], { status: "no_answer", reason: "worker_refused", answer: { present: false }, summary: { paidCalls: 1, verifiedCalls: 0, consumed: "11000" } });
      });
      expect(noAnswer.tree).toMatchObject({ complete: true, everyNodeVerified: false, reservedCalls: 1, verifiedCalls: 0 });
      expect(noAnswer.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 0, reservedCalls: 1 });
      // Even with its call verified, a sub-worker that reserved a call and handed in no answer does not give VERIFIED.
      expect(nested((verdict) => { Object.assign(verdict.delegated.children[0], { status: "no_answer", answer: { present: false } }); }).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1 });
      // A sub-worker still shown as running in a finished hire.
      expect(nested((verdict) => { verdict.delegated.children[0].status = "running"; }).verification).toMatchObject({ allCallsVerified: false });
      // The only sub-worker was refused before anything was reserved: no reserved call at all, so not VERIFIED either.
      expect(nested((verdict) => { verdict.delegated.children = []; verdict.delegated.refusedHires = [{ parentTaskId: rootId, seq: 1, reason: "hire_name_not_allowed" }]; }).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", reservedCalls: 0 });
    });

    it("a budget journal that could not be read: tree null, not complete, never VERIFIED, even with a verified own call", () => {
      const ownVerified = { calls: [{ paid: { state: "paid" } }], summary: { reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "11000", reservedCalls: 1 } };
      const failed = nested((verdict) => { verdict.delegated = { version: "subetha-task-verdict-delegated-v1", rootTaskId: rootId, tree: null, children: [], refusedHires: [], problems: ["tree_journal_missing"] }; }, ownVerified);
      expect(failed.view.delegated).toMatchObject({ available: true, tree: null, recordsComplete: false, problems: ["tree_journal_missing"] });
      expect(failed.tree).toMatchObject({ complete: false, verifiedCalls: 1, reservedCalls: 1 });
      expect(failed.tree.note).toContain("NOT complete");
      expect(failed.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false });
      // No delegated verdict at all.
      const none = nested((verdict) => { delete verdict.delegated; }, ownVerified);
      expect(none.view.delegated.available).toBe(false);
      expect(none.verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
    });

    it("an interrupted, refused, running or withheld hire is never VERIFIED", () => {
      expect(nested(() => undefined, ownNone, { interrupted: "The service restarted during this hire." }).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1 });
      expect(nested(() => undefined, { ...ownNone, refused: { reason: "worker_unreachable" } }).verification).toMatchObject({ allCallsVerified: false });
      expect(nested(() => undefined, ownNone, { state: "running" }).verification).toMatchObject({ allCallsVerified: false });
      expect(verificationOf({ id: "x", state: "done", withheld: true })).toMatchObject({ allCallsVerified: false, badge: "FINISHED", reservedCalls: 0 });
    });

    it("plain hires follow the same rule: all reserved calls verified is VERIFIED; one verified and one unverified is not", () => {
      const plain = (summary: Record<string, unknown> | undefined, spending: Record<string, unknown>, extra: Record<string, unknown> = {}): any => verificationOf({ state: "done", hire: { ended: "done", ...(summary === undefined ? {} : { summary }), spending, ...(extra["hire"] as object | undefined) }, ...(extra["view"] as object | undefined) });
      const ledger = (calls: number): Record<string, unknown> => ({ fromRequesterLedger: true, committedAtomic: String(11000 * calls), reservedCalls: calls });
      expect(plain({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, ledger(1))).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
      expect(plain({ reservedCalls: 2, paidCalls: 2, verifiedCalls: 2 }, ledger(2))).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
      expect(plain({ reservedCalls: 2, paidCalls: 2, verifiedCalls: 1 }, ledger(2))).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 2, recordsComplete: true });
      expect(plain({ reservedCalls: 0, paidCalls: 0, verifiedCalls: 0 }, ledger(0))).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
      // No task verdict, an unread ledger, or a ledger that shows more reserved calls than the verdict: not complete.
      expect(plain(undefined, ledger(1))).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      expect(plain({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, { readable: false })).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      expect(plain({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, ledger(2))).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      expect(plain({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, ledger(1), { view: { interrupted: "restarted" } })).toMatchObject({ allCallsVerified: false });
    });

    // Every ending of the requester's hire orchestrator (HireEnd) but "done", and no ending at all.
    const UNCLEAN_ENDINGS = ["worker_not_authenticated", "worker_gone", "internal_mismatch", "mandate_expired", "request_limit", "idle_timeout", "seq_conflict", "supply_conflict", undefined, "DONE", ""];

    it("only the requester's ending \"done\" can be VERIFIED: worker_gone, idle_timeout, mandate_expired and every other ending give FINISHED after a verified call, plain and nested", () => {
      const ownVerified = { summary: { reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "11000", reservedCalls: 1 } };
      expect(verificationOf({ state: "done", hire: { ended: "done", ...ownVerified } })).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
      expect(nested(() => undefined).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
      for (const ended of UNCLEAN_ENDINGS) {
        // Plain: one reserved, verified call, complete records, but the hire did not end "done".
        expect(verificationOf({ state: "done", hire: { ...(ended === undefined ? {} : { ended }), ...ownVerified } })).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
        // Nested: the sub-worker's call is verified and the records are complete, but the root did not end "done".
        const root = nested(() => undefined, { ...ownNone, ended });
        expect(root.tree).toMatchObject({ complete: true, everyNodeVerified: true });
        expect(root.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
      }
    });

    /** The requester's own files of the sub-worker's home: a ledger with `reservations` reserved calls, and how its hire ended. */
    const childHome = (reservations: number, ended?: string): void => {
      rmSync(path.join(root, "children", CHILD_ID), { recursive: true, force: true });
      const home = privateDir(path.join(root, "children", CHILD_ID));
      appendLedger(path.join(home, "ledger.jsonl"), { type: "mandate_created", taskId: CHILD_ID }, now);
      for (let callNumber = 1; callNumber <= reservations; callNumber += 1) {
        appendLedger(path.join(home, "ledger.jsonl"), { type: "call_reserved", callNumber, orderId: `o-${callNumber}`, intentSha256: "11".repeat(32), quoteId: `q-${callNumber}`, paymentId: `pay-${callNumber}`, total: "11000", upstream: "10000", routerFee: "1000" }, now);
      }
      if (ended !== undefined) writePrivateJson(path.join(home, "hire-input.json"), { version: "subetha-hire-input-v1", taskSecret: "never shown", ended });
    };

    it("a sub-worker that reserved a call and whose recorded ending is not \"done\" gives FINISHED; ended \"done\" stays VERIFIED", () => {
      childHome(1, "done");
      const clean = nested(() => undefined);
      expect(clean.view.delegated.children[0]).toMatchObject({ ended: "done", ledgerReservedCalls: 1 });
      expect(JSON.stringify(clean.view)).not.toContain("never shown");
      expect(clean.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
      for (const ended of UNCLEAN_ENDINGS.filter((entry): entry is string => typeof entry === "string" && /^[a-z_]+$/.test(entry))) {
        writePrivateJson(path.join(root, "children", CHILD_ID, "hire-input.json"), { version: "subetha-hire-input-v1", ended });
        const unclean = nested(() => undefined);
        expect(unclean.view.delegated.children[0].ended).toBe(ended);
        expect(unclean.tree).toMatchObject({ complete: true, everyNodeVerified: false });
        expect(unclean.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1 });
      }
    });

    it("a nested root whose ledger shows two reservations while its verdict counts one: incomplete, FINISHED", () => {
      const mismatch = nested(() => undefined, { calls: [{ paid: { state: "paid" } }], summary: { reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "22000", reservedCalls: 2 } });
      expect(mismatch.tree).toMatchObject({ complete: false, everyNodeVerified: true });
      expect(mismatch.tree.note).toContain("NOT complete");
      expect(mismatch.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 2, reservedCalls: 2, recordsComplete: false });
      // The same figures in agreement (the journal's root node records both calls): complete and VERIFIED.
      expect(nested((verdict) => { verdict.delegated.tree.nodes[0].used = { consumed: "22000", calls: 2, children: 1 }; }, { calls: [{ paid: { state: "paid" } }], summary: { reservedCalls: 1, paidCalls: 1, verifiedCalls: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "11000", reservedCalls: 1 } }).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 2, reservedCalls: 2 });
      // A root without a task verdict's counts: not complete either.
      expect(nested(() => undefined, { calls: [], summary: { claims: 1 }, spending: { fromRequesterLedger: true, committedAtomic: "0", reservedCalls: 0 } }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
    });

    it("a sub-worker whose own ledger shows two reservations while the delegated verdict counts one: incomplete, FINISHED", () => {
      childHome(2);
      const mismatch = nested(() => undefined);
      expect(mismatch.view.delegated.children[0]).toMatchObject({ ledgerReservedCalls: 2, summary: { reservedCalls: 1, verifiedCalls: 1 } });
      expect(mismatch.tree).toMatchObject({ complete: false, everyNodeVerified: true });
      expect(mismatch.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false });
    });

    it("fails closed on a sub-worker ledger count that is missing: neither null nor an absent field is ever rescued by the journal's count", () => {
      const verificationFor = (change: (child: any) => void): any => {
        const view = nested(() => undefined).view;
        change(view.delegated.children[0]);
        const again = { ...view, hire: withTreeTotals(view.hire, view.delegated) };
        return { tree: (again.hire as any).summary.tree, verification: verificationOf(again) };
      };
      // As built: the ledger was read and agrees.
      expect(verificationFor(() => undefined).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
      // The ledger was looked for and could not be read (null), no other count: incomplete, FINISHED.
      const nullNoFallback = verificationFor((child) => { child.ledgerReservedCalls = null; delete child.budget.used.calls; });
      expect(nullNoFallback.tree.complete).toBe(false);
      expect(nullNoFallback.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false });
      // null with a matching journal count: still incomplete (null means the ledger was unreadable; the journal does not replace it).
      const nullWithFallback = verificationFor((child) => { child.ledgerReservedCalls = null; child.budget.used.calls = 1; });
      expect(nullWithFallback.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      // No such field at all: the journal's count never stands in for the ledger's, matching or not. (A published
      // view is never judged by its own fields: its sections are always built again from the records.)
      expect(verificationFor((child) => { delete child.ledgerReservedCalls; child.budget.used.calls = 1; }).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      // A section without its recordsComplete flag is not complete either, whatever its problems list shows.
      expect(verificationFor((child) => { delete child.recordsComplete; child.problems = []; }).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      // No such field and no journal count either: incomplete.
      expect(verificationFor((child) => { delete child.ledgerReservedCalls; delete child.budget.used.calls; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      // Built from records with no sub-worker ledger on disk at all: null, incomplete.
      rmSync(path.join(root, "children", CHILD_ID, "ledger.jsonl"));
      const missing = nested(() => undefined);
      expect(missing.view.delegated.children[0].ledgerReservedCalls).toBeNull();
      expect(missing.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
    });

    it("the budget journal's root node must equal the ledgers' sums: a root ledger that lost reservations (truncated or emptied) is incomplete, FINISHED", () => {
      // The journal charged two calls to the root (one of its own, one of the sub-worker), but the root's ledger and
      // its task verdict now both show none: the two zeros agree with each other, and still the tree is incomplete.
      const truncated = nested((verdict) => { verdict.delegated.tree.nodes[0].used = { consumed: "22000", calls: 2, children: 1 }; });
      expect(truncated.tree).toMatchObject({ complete: false, everyNodeVerified: true, reservedCalls: 1, verifiedCalls: 1 });
      expect(truncated.tree.note).toContain("NOT complete");
      expect(truncated.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: false });
      // The same call count but a different amount.
      expect(nested((verdict) => { verdict.delegated.tree.nodes[0].used = { consumed: "12000", calls: 1, children: 1 }; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      // A sub-worker the journal knows and the sections do not show; no root node; two root nodes.
      expect(nested((verdict) => { verdict.delegated.tree.nodes[0].used.children = 2; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      expect(nested((verdict) => { verdict.delegated.tree.nodes = [verdict.delegated.tree.nodes[1]]; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      expect(nested((verdict) => { verdict.delegated.tree.nodes = [verdict.delegated.tree.nodes[0], { ...verdict.delegated.tree.nodes[0] }]; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      // The journal's figures for the sub-worker itself differ from its ledger's.
      expect(nested((verdict) => { verdict.delegated.children[0].budget.used = { consumed: "11000", calls: 2 }; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      expect(nested((verdict) => { verdict.delegated.children[0].budget.used = { consumed: "9000", calls: 1 }; }).verification).toMatchObject({ allCallsVerified: false, recordsComplete: false });
      // In agreement: VERIFIED.
      expect(nested(() => undefined).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", recordsComplete: true });
    });

    it("the rule in words: one short lead sentence, then four numbered points and the closing remarks", () => {
      const lines = VERIFICATION_RULE.split("\n");
      expect(lines).toHaveLength(6);
      expect(lines[0]!.startsWith("VERIFIED: the hire ended done, at least one call was reserved, every reserved call of the worker and its sub-workers was verified by the requester, and the requester's records are all present and agree with each other. Otherwise FINISHED.")).toBe(true);
      expect(lines.slice(1, 5).map((line) => line.split(".")[0])).toEqual(["1", "2", "3", "4"]);
      expect(lines.slice(1, 5).map((line) => line.split(". ")[1])).toEqual(["Ending", "Records", "Calls", "Verification"]);
      // The same conditions as before, each still named.
      for (const phrase of ['recorded the ending "done"', "worker_gone, idle_timeout or mandate_expired", "its task verdict's count of reserved calls equals its ledger's", "the budget journal's figures", "requester home is no longer on disk", "At least one paid call was reserved", "every sub-worker's", "never decide the badge alone", "refused before anything was reserved"]) {
        expect(VERIFICATION_RULE, phrase).toContain(phrase);
      }
    });

    it("recomputedView never keeps a stored decision", () => {
      const clean = nested(() => undefined).view;
      const stale = { ...clean, verification: { allCallsVerified: true, badge: "VERIFIED" }, hire: { ...clean.hire, ended: "idle_timeout" } };
      expect((recomputedView(stale) as any).verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
      // A stored tree without the delegated part to compute it from is dropped, not believed.
      const { delegated: _gone, ...noDelegated } = clean;
      const out = recomputedView({ ...noDelegated, verification: { allCallsVerified: true, badge: "VERIFIED" } }) as any;
      expect(out.hire.summary).not.toHaveProperty("tree");
      expect(out.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", recordsComplete: false });
      expect((recomputedView(clean) as any).verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
      // Not a finished hire view: returned as is, with no badge.
      expect(recomputedView({ id: "x", state: "done", withheld: true })).toEqual({ id: "x", state: "done", withheld: true });
    });
  });

  it("/llms.txt and /api document the nested request and answer fields only when the option is enabled", async () => {
    desk = newDesk({}, requesterDouble({ runs: [] }));
    await boot(desk);
    const text = await (await get("/llms.txt")).text();
    expect(text).toContain("Nested hire (enabled on this service)");
    expect(text).toContain('"delegated":true}');
    for (const field of ['"mode": "nested"', '"hire.summary.tree"', '"delegated.tree.nodes[]"', '"delegated.children[]"', '"delegated.children[].signedTexts"', CHILD]) expect(text).toContain(field);
    // Which field to read first, the list's whole-hire figures, and the sub-worker's check lines.
    expect(text).toContain('"hire.summary.wholeHire"        READ THIS FIRST');
    expect(text).toContain('"result.own"');
    expect(text).toContain('"independentCheck.subWorkers[]"');
    expect(text).toContain(`cast wallet verify --address "$(jq -r '.delegated.children[0].signedTexts.signer' hire.json)"`);
    expect(((await (await get("/api")).json()) as any).hireByEnsName.nestedHire).toMatchObject({ enabled: true, subWorkerNames: [CHILD], request: { body: { delegated: true } } });
    await new Promise<void>((done) => {
      server!.closeAllConnections();
      server!.close(() => done());
    });
    const { delegated: _off, ...withoutNested } = config();
    desk = newDesk(withoutNested, undefined, true);
    await boot(desk);
    const off = await (await get("/llms.txt")).text();
    expect(off).toContain("/api/hire/resolve");
    expect(off).not.toContain("Nested hire");
    expect(off).not.toContain('"delegated"');
    expect(((await (await get("/api")).json()) as any).hireByEnsName).not.toHaveProperty("nestedHire");
  });

  it("the page script builds the tree with text nodes only", () => {
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).toContain("renderTree");
    // The Router's raw purchase code is not printed beside "Paid", and nothing sets an inline style (CSP style-src 'self').
    expect(script).not.toContain('"Paid" + (');
    // The VERIFIED badge only reads the server's decision; no count decides it in the page.
    expect(script).toContain('r.badge === "VERIFIED" && r.allCallsVerified === true');
    expect(script).not.toMatch(/verified(Calls)? > 0 \? "VERIFIED"/);
    expect(script).not.toMatch(/\.style\b|setAttribute\(\s*["']style|cssText/);
    expect(readFileSync(path.join(publicDir, "hire.html"), "utf8")).not.toMatch(/\sstyle=|<style/);
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });
});

/**
 * `/hire` nested option (variant D, specs/delegated-d.md DU-1), with doubles behind the requester adapter: the desk's
 * own gate, configuration, request checks, settlement over the sub-worker ledgers, and the tree view rendered from a
 * delegated task verdict (R2's `decideDelegatedTaskVerdict` shape) and the requester's own child home. The nested
 * requester itself (R1) is a double here: `DelegatedRequester.run` writes the files R1 would write.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { DEFAULT_INSTRUCTION, delegatedAnswerOf, delegatedInstructionOf, delegatedView, withNestedAnswerText, HireDesk, hireConfigOf, hireNoscript, ledgerFilesOf, loadDelegatedRequester, type DelegatedRequester, type DelegatedRunInput, type HireConfig } from "../../live/src/hire.js";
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
}

/** R1's nested hire as a double: writes the child home R1 would write (a paid, verified sub-worker call). */
function requesterDouble(recorder: Recorder, options: { readonly verdict?: boolean } = {}): DelegatedRequester {
  return {
    run: async (input) => {
      recorder.runs.push(input);
      recorder.reservedAtRun = { ...budget().reservations };
      const home = privateDir(path.join(input.options.home, "children", CHILD_ID));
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
      writePrivateJson(path.join(privateDir(callDirFor(home, 1)), "verdict.json"), { callNumber: 1, verified: true, unverifiedReason: null, router: { inboundTxRef: TX, outboundTxRef: "not-a-hash" }, proofCheck: { by: "requester" } });
      return { ok: true, ended: "done" };
    },
    verdict: (rootHome) => (options.verdict === false ? undefined : verdictDouble(path.basename(path.dirname(rootHome)))),
  };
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
  });
}

async function boot(withDesk: HireDesk): Promise<void> {
  server = createLiveServer({ config: testConfig(root), service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey]), publicDir, advertiseAgentTasks: true, hire: withDesk });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string): Promise<Response> => fetch(`${base}${route}`);
const post = (route: string, body: unknown): Promise<Response> => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const budget = (): { spentLifetime: string; reservations: Record<string, string> } => JSON.parse(readFileSync(path.join(root, "budget.json"), "utf8")) as { spentLifetime: string; reservations: Record<string, string> };

beforeEach(() => {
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
      { taskId: `task-${id}`, parentTaskId: null, depth: 0, role: "root", caps: { totalAtomic: "40000", perCallAtomic: "20000", maxCalls: 2, expiresAtMs: T0 + 1_200_000 }, used: { consumedAtomic: "11000", calls: 1, children: 1 } },
      { taskId: CHILD_ID, parentTaskId: `task-${id}`, depth: 1, role: "sub_worker", caps: { totalAtomic: "20000", perCallAtomic: "20000", maxCalls: 1, expiresAtMs: T0 + 1_200_000 }, used: { consumedAtomic: "11000", calls: 1, children: 0 } },
    ]);
    const child = d.children[0];
    expect(child).toMatchObject({ childTaskId: CHILD_ID, parentSeq: 1, ensName: CHILD, status: "answered", attribution: { acceptanceValid: true, answerSignatureValid: true }, summary: { reservedCalls: 1, verifiedCalls: 1, committedAtomic: "11000" }, budget: { withinConfigured: true, used: { consumedAtomic: "11000", calls: 1 } } });
    // The child's ENS snapshot comes from the requester's own hire record of it, cleaned; never a link from ENS text.
    expect(child.worker).toMatchObject({ ensName: CHILD, records: { address: CHILD_ADDRESS, "agent-context": { untrusted: true, text: "<script>alert(1)</script>evil <img src=x onerror=alert(2)>" }, "agent-endpoint[mcp]": { untrusted: true, text: "javascript:alert(3)" } }, operatedBySubEtha: true });
    expect(child.snapshot.links).toEqual({ ensApp: `https://sepolia.app.ens.domains/${CHILD}`, address: `https://sepolia.etherscan.io/address/${CHILD_ADDRESS}`, block: "https://sepolia.etherscan.io/block/7000001" });
    // The child's call, from the child home's ledger and per-call verdict: tx link only from a checked hash.
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0]).toMatchObject({ callNumber: 1, url: "https://api.example.com/v1/price", policy: { state: "pass", totalAtomic: "11000" }, paid: { state: "paid", inboundTx: `https://sepolia.basescan.org/tx/${TX}` }, verified: { state: "pass", proofCheckedBy: "requester" } });
    expect(child.calls[0].paid).not.toHaveProperty("outboundTx");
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
    expect((await (await get("/api/hires")).json()) as any).toMatchObject({ hires: [{ id, nested: true }] });

    // The no-JavaScript view: escaped, links only of checked shape.
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain("Sub-worker worker-01.subetha-agents.eth (hire seq 1)");
    expect(html).toContain("Refused hire (seq 2)");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain(`href="https://sepolia.basescan.org/tx/${TX}"`);
  });

  it("a verdict that cannot be decided yet is shown as not available, and the page never trusts verdict fields", async () => {
    const recorder: Recorder = { runs: [] };
    desk = newDesk({}, requesterDouble(recorder, { verdict: false }));
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true })).json()) as { id: string };
    await desk.idle();
    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view.delegated).toMatchObject({ available: false });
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

  it("the page script builds the tree with text nodes only", () => {
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).toContain("renderTree");
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });
});

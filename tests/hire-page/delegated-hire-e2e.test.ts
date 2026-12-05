/**
 * `/hire` nested option (variant D) end to end on doubles, with the REAL requester code behind the desk: the production
 * adapter (`productionDelegatedRequester`: R1's `hireEns` with `delegation`, R2's `decideDelegatedTaskVerdict`), two
 * real worker services (lane W, `WORKER_BRAIN=sub-hire`) on a loopback TLS server reached through the pinned
 * transport, the Router and lab doubles, the witness gateway double and the live service's real gate. W1 asks the
 * requester to hire W2; W2's one call is paid and verified under the child task; W1's answer cites it; the view shows
 * the tree and the reservation settles to the sum of the sub-worker's ledger.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readTreeEvents, treeFile } from "../../agents/requester/src/budget-tree.js";
import type { EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { readLedger, summarize } from "../../agents/requester/src/ledger.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { brainFactory } from "../../agents/worker-service/src/brain.js";
import { workerConfigFromEnv } from "../../agents/worker-service/src/config.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import { outputGuard } from "../../live/src/guard.js";
import { DEFAULT_INSTRUCTION, delegatedInstructionOf, HireDesk, productionDelegatedRequester, withNestedAnswerText, type HireConfig, type HireGate, type HireProvider } from "../../live/src/hire.js";
import { initializeBudget } from "../../live/src/limits.js";
import { createLiveServer } from "../../live/src/server.js";
import { LiveService } from "../../live/src/service.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { recoverTextSigner, signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { canonicalFinalOrder } from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { CANARY, fakeLab, fakeRouter, sessionRecorded, type FakeLab, type FakeRouter } from "../fakes.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { doubles, testConfig } from "../live-doubles.js";
import { startGatewayDouble, type GatewayDouble } from "../requester-remote/gateway-double.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "live", "public");
const NAME = "research.subetha-agents.eth";
const CHILD = "worker-01.subetha-agents.eth";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PROVIDER: HireProvider = { id: "eth-price", description: "Reference ETH price in USDC (JSON)", method: "GET", host: "api.example.com", path: "/v1/price", profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: "0x9014000000000000000000000000000000006fE1", maxAmount: "10000" } };
const tls = makeTestCert();
const T0 = Date.UTC(2026, 11, 5, 12, 0, 5);

const clock = { ms: T0 };
const now = (): number => clock.ms;
/** Virtual time for the requester, a short real wait so the workers' brains can run. */
const sleep = async (ms: number): Promise<void> => {
  clock.ms += Math.max(ms, 1);
  await new Promise((done) => setTimeout(done, 5));
};

interface Hosted {
  readonly name: string;
  readonly signer: IdentitySigner;
  readonly endpoint: string;
  readonly service: WorkerService;
  readonly store: TaskStore;
  readonly dir: string;
}

let root: string;
let workerServer: HttpsServer;
let workerPort = 0;
const hosted = new Map<string, Hosted>();
let gateway: GatewayDouble;
let router: FakeRouter;
let lab: FakeLab;
let live: LiveService;
let server: Server | undefined;
let base = "";
let desk: HireDesk | undefined;
let fundingKey: `0x${string}`;
let resolutions: string[] = [];
let destinations: string[] = [];

/** A real worker service configured as its deployment would be (`WORKER_BRAIN=sub-hire`), served under `/<prefix>/mcp`. */
function hostWorker(prefix: string, name: string): Hosted {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-d-hire-worker-"));
  const endpoint = `https://${TEST_HOSTNAME}/${prefix}/mcp`;
  const loaded = workerConfigFromEnv({ WORKER_DATA_DIR: dir, WORKER_SIGNER_KEY_FILE: path.join(dir, "key"), WORKER_ENDPOINT: endpoint, WORKER_ENS_NAMES: name, WORKER_BRAIN: "sub-hire" });
  if (!loaded.ok) throw new Error(loaded.reason);
  const store = new TaskStore(dir);
  store.open();
  const signer = signerFromPrivateKey(generatePrivateKey());
  const service = new WorkerService({ store, signer, own: { endpoint, ensNames: loaded.config.ensNames }, brainFor: brainFactory(loaded.config), brainName: loaded.config.brain, limits: loaded.config.limits, now });
  const entry: Hosted = { name, signer, endpoint, service, store, dir };
  hosted.set(prefix, entry);
  return entry;
}

const snapshotOf = (worker: Hosted): EnsSnapshot => ({ ensName: worker.name, chainId: 11155111, address: worker.signer.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "test worker", endpoints: { mcp: worker.endpoint } });

/** The fake ENS port: each configured name resolves to its hosted worker. */
const resolve: EnsResolutionPort = async (name) => {
  resolutions.push(name);
  const worker = [...hosted.values()].find((candidate) => candidate.name === name);
  return worker === undefined ? { ok: false, reason: "ens_name_not_found", ensName: name } : { ok: true, snapshot: snapshotOf(worker) };
};

/** Every requester home of every hire: the main home and each sub-worker home under it. */
function homes(): string[] {
  const out: string[] = [];
  const hireRoot = path.join(root, "hire");
  if (!existsSync(hireRoot)) return out;
  for (const id of readdirSync(hireRoot)) {
    const home = path.join(hireRoot, id, "main", `task-${id}`, "requester-home");
    if (!existsSync(home)) continue;
    out.push(home);
    const children = path.join(home, "children");
    if (existsSync(children)) for (const child of readdirSync(children)) out.push(path.join(children, child));
  }
  return out;
}

/** The Router facts the T3b read would return, from the requester's call records (root and sub-worker homes). */
function factsFrom(paymentId: string) {
  for (const home of homes()) {
    const calls = path.join(home, "calls");
    if (!existsSync(calls)) continue;
    for (const entry of readdirSync(calls)) {
      const call = readJson(path.join(calls, entry, "call.json")) as Record<string, unknown> | undefined;
      if (call?.["paymentId"] !== paymentId) continue;
      const orderFile = path.join(calls, entry, "order_final.json");
      if (!existsSync(orderFile)) return undefined;
      const canonical = canonicalFinalOrder(readFileSync(orderFile), "lab");
      if (!canonical.ok) return undefined;
      return { ownerKey: CANARY.ownerKey, orderId: String(call["orderId"]), intentSha256: String(call["intentSha256"]), payer: privateKeyToAccount(fundingKey).address, finalOrderSha256: canonical.value.sha256 };
    }
  }
  return undefined;
}

/** The paid gate of the desk: the live service's real gate, closable by a test (as a pause would close it). */
let gateClosed = false;
/** Close the paid gate when the sub-worker's endpoint is first contacted (before its first quote). */
let closeOnChildContact = false;
/** Close the paid gate right after the Router answered the first quote (between quote and signing). */
let closeAfterQuote = false;
const gate = (): HireGate => ({
  admitTask: (address, id, cap) => live.admitTask(address, id, cap),
  settleTask: (id, spent, payment) => live.settleTask(id, spent, payment),
  unresolvedTasks: () => live.unresolvedTasks(),
  paidGate: () => (gateClosed ? { ok: false, reason: "demo_paused" } : live.paidGate()),
});

/** The Router double, whose status reports the digest of the bundle the requester attested (as the Router does). */
function routerDouble(): FakeRouter {
  const double = fakeRouter(now);
  const quote = double.privateQuote.bind(double);
  double.privateQuote = async (input) => {
    const result = await quote(input);
    if (closeAfterQuote) gateClosed = true;
    return result;
  };
  const attested = new Map<string, string>();
  const attest = double.privateAttest.bind(double);
  double.privateAttest = async (input) => {
    attested.set(input.paymentId, createHash("sha256").update(Buffer.from(input.bundleB64, "base64")).digest("hex"));
    return attest(input);
  };
  const status = double.status.bind(double);
  double.status = async (paymentId, ownerKey) => {
    const result = await status(paymentId, ownerKey);
    const digest = attested.get(paymentId);
    if (!result.found || digest === undefined) return result;
    const projection = result.projection as Record<string, unknown> & { private: Record<string, unknown>; status: string };
    return { found: true, projection: { ...projection, private: { ...projection.private, attest: { bundleSha256: digest, result: projection.status === "delivered_private" ? "delivered_private" : "unknown" } } } };
  };
  return double;
}

function hireConfig(): HireConfig {
  return {
    defaultName: NAME,
    sponsoredNames: [NAME],
    operatedNames: [NAME, CHILD],
    witnessOrigin: gateway.origin,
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
  };
}

function newDesk(): HireDesk {
  return new HireDesk({
    config: hireConfig(),
    delegatedRequester: productionDelegatedRequester(),
    dataDir: root,
    gate: gate(),
    resolve,
    catalogue: async () => ({ ok: true, version: "test-1", providers: [PROVIDER] }),
    requester: {
      router,
      lab,
      transportFor: (home) => new WitnessTransport({ home, witnessOrigin: gateway.origin, access: { principalId: "witness-judge", token: "witness-token" }, signText: (text) => signPersonalWithKey(fundingKey, text), now, sleep, pollMs: 1_000 }),
      // The loopback test server is let through the classifier here only; production uses the real one.
      connection: { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port: workerPort, ca: tls.cert, onConnect: (remote) => destinations.push(remote) } },
    },
    guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey, "witness-token"]),
    now,
    sleep,
    idleTimeoutMs: 120_000,
  });
}

async function boot(withDesk: HireDesk): Promise<void> {
  server = createLiveServer({ config: testConfig(root), service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey]), publicDir, advertiseAgentTasks: true, hire: withDesk });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string): Promise<Response> => fetch(`${base}${route}`);
const post = (route: string, body: unknown): Promise<Response> => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const budget = (): { spentLifetime: string; reservations: Record<string, string> } => JSON.parse(readFileSync(path.join(root, "budget.json"), "utf8")) as { spentLifetime: string; reservations: Record<string, string> };

beforeEach(async () => {
  clock.ms = T0;
  gateClosed = false;
  closeOnChildContact = false;
  closeAfterQuote = false;
  resolutions = [];
  destinations = [];
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-hire-d-e2e-"));
  initializeBudget(root, T0);
  fundingKey = generatePrivateKey();
  router = routerDouble();
  lab = fakeLab();
  gateway = await startGatewayDouble({ facts: factsFrom, now, onSession: (id) => sessionRecorded(router, id) });
  live = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now, sleep: async () => undefined });
  workerServer = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    const prefix = (request.url ?? "").split("/")[1] ?? "";
    const target = hosted.get(prefix);
    if (target === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (prefix === "w2" && closeOnChildContact) gateClosed = true;
    request.url = (request.url ?? "").slice(prefix.length + 1);
    workerRequestListener({ service: target.service, access: workerAccessOf(target.endpoint, workerPort, [`${TEST_HOSTNAME}:${workerPort}`]) })(request, response);
  });
  await new Promise<void>((done) => workerServer.listen(0, "127.0.0.1", done));
  workerPort = (workerServer.address() as AddressInfo).port;
});

afterEach(async () => {
  await desk?.idle();
  desk = undefined;
  if (server?.listening === true) {
    await new Promise<void>((done) => {
      server!.closeAllConnections();
      server!.close(() => done());
    });
  }
  server = undefined;
  await new Promise<void>((done) => workerServer.close(() => done()));
  for (const entry of hosted.values()) {
    entry.service.stop();
    entry.store.close();
    rmSync(entry.dir, { recursive: true, force: true });
  }
  hosted.clear();
  await gateway.close();
  rmSync(root, { recursive: true, force: true });
});

describe("/hire nested option end to end: real R1/R2 requester code, real sub-hire workers over pinned MCP", () => {
  it("POST /api/hire {delegated:true} runs W1 → W2; the view shows the tree, the verified child call and W1's claims citing it; the books settle to the child ledger", async () => {
    const w1 = hostWorker("w1", NAME);
    const w2 = hostWorker("w2", CHILD);
    desk = newDesk();
    await boot(desk);

    const info = (await (await get("/api/hire")).json()) as { delegated: Record<string, unknown> };
    expect(info.delegated).toMatchObject({ enabled: true, available: true, rootNames: [NAME], childNames: [CHILD] });

    const started = await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true });
    expect(started.status).toBe(202);
    const { id, mode } = (await started.json()) as { id: string; mode: string };
    expect(mode).toBe("nested");
    // The root's whole cap is held before anything is signed.
    expect(budget().reservations[id]).toBe("40000");
    await desk.idle();

    const taskId = `task-${id}`;
    const home = path.join(root, "hire", id, "main", taskId, "requester-home");
    // The journal: the root, one bound child, one call reserved along [root, child], the child's end.
    const events = readTreeEvents(treeFile(home));
    expect(events.map((event) => event.type)).toEqual(["tree_root", "child_bound", "tree_reserved", "child_ended"]);
    const bound = events.find((event) => event.type === "child_bound");
    const childTaskId = bound !== undefined && bound.type === "child_bound" ? bound.node.taskId : "";
    expect(childTaskId).toMatch(/^c-[0-9a-f]{32}$/);
    expect(events.find((event) => event.type === "tree_reserved")).toMatchObject({ path: [taskId, childTaskId], callNumber: 1 });
    // A fresh pinned resolution for the root, then one for the sub-worker; only the loopback worker server is contacted.
    expect(resolutions).toEqual([NAME, CHILD]);
    expect(new Set(destinations)).toEqual(new Set(["127.0.0.1"]));
    // One quote, one signature, one purchase in the whole tree (the sub-worker's call, made by the requester).
    expect({ quote: router.counts.quote, sign: router.counts.sign, purchase: router.counts.purchase }).toEqual({ quote: 1, sign: 1, purchase: 1 });

    // R1 writes W1's FULL answer (claims citing the child call included) to worker-answer.json.
    const answer = JSON.parse(readFileSync(path.join(home, "worker-answer.json"), "utf8")) as { claims: { childTaskId?: string; callNumber: number }[] };
    expect(answer.claims.length).toBeGreaterThan(0);
    for (const claim of answer.claims) expect(claim).toMatchObject({ childTaskId, callNumber: 1 });

    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view).toMatchObject({ state: "done", mode: "nested", name: NAME, hire: { ended: "done" }, contrast: { kind: "none", available: false } });
    expect(view.hire).not.toHaveProperty("refused");
    // The root worker: challenge signed by its pinned address, answer signature valid; the root made no call itself.
    expect(view.hire.worker).toMatchObject({ ensName: NAME, records: { address: w1.signer.address }, pinnedAddress: "127.0.0.1" });
    expect(view.hire.steps).toEqual([expect.objectContaining({ step: "resolve", state: "done" }), expect.objectContaining({ step: "challenge_signed", state: "pass", expectedSigner: w1.signer.address })]);
    expect(view.hire.answer).toMatchObject({ present: true, untrusted: true, signature: { checkedAgainst: w1.signer.address, valid: true } });
    // The worker signed delegated digests: the page rebuilds that exact text from the requester's records, and anyone
    // can recover the signer from it.
    expect(view.hire.signedTexts.answer).toMatchObject({ validByRequester: true });
    expect(view.hire.signedTexts.answer.text).toContain("task: " + taskId);
    expect(await recoverTextSigner(view.hire.signedTexts.answer.text, view.hire.signedTexts.answer.signature)).toBe(w1.signer.address);
    expect(await recoverTextSigner(view.hire.signedTexts.acceptance.text, view.hire.signedTexts.acceptance.signature)).toBe(w1.signer.address);
    // W1's claims cite the sub-worker's call and are backed by it (checked by R2's verdict).
    expect(view.hire.claims.length).toBe(answer.claims.length);
    for (const claim of view.hire.claims) expect(claim).toMatchObject({ source: "sub_worker_call", childTaskId, callNumber: 1, status: "backed", matched: true });
    expect(view.hire.summary).toMatchObject({ claims: answer.claims.length, matchedQuotes: answer.claims.length, quotes: "all_matched" });

    // The tree from the delegated verdict.
    const d = view.delegated;
    expect(d).toMatchObject({ available: true, rootTaskId: taskId, problems: [], refusedHires: [], citedSubWorkerCalls: { claims: answer.claims.length, matched: answer.claims.length } });
    expect(d.tree.nodes).toHaveLength(2);
    expect(d.tree.nodes[0]).toMatchObject({ taskId, parentTaskId: null, depth: 0, role: "root", used: { calls: 1, children: 1 } });
    expect(d.tree.nodes[1]).toMatchObject({ taskId: childTaskId, parentTaskId: taskId, depth: 1, role: "sub_worker", used: { calls: 1 } });
    expect(d.children).toHaveLength(1);
    const child = d.children[0];
    expect(child).toMatchObject({ childTaskId, parentTaskId: taskId, ensName: CHILD, status: "answered", attribution: { acceptanceValid: true, answerSignatureValid: true }, summary: { reservedCalls: 1, verifiedCalls: 1 }, problems: [] });
    expect(child.worker).toMatchObject({ ensName: CHILD, records: { address: w2.signer.address }, operatedBySubEtha: true });
    expect(child.snapshot).toMatchObject({ address: w2.signer.address, block: "7000000" });
    // The sub-worker's own signed texts, recoverable to its address the same way.
    expect(child.signedTexts).toMatchObject({ signer: w2.signer.address, ensName: CHILD });
    expect(await recoverTextSigner(child.signedTexts.acceptance.text, child.signedTexts.acceptance.signature)).toBe(w2.signer.address);
    expect(await recoverTextSigner(child.signedTexts.answer.text, child.signedTexts.answer.signature)).toBe(w2.signer.address);
    // No text is offered once the records no longer rebuild what was signed, or the requester's check did not pass.
    const part = { signedTexts: view.hire.signedTexts };
    const textOf = (): unknown => (withNestedAnswerText(part, home) as any).signedTexts.answer.text;
    expect(textOf()).toBe(view.hire.signedTexts.answer.text);
    const tamper = (file: string, change: (value: any) => void): void => {
      const full = path.join(home, file);
      const original = readFileSync(full, "utf8");
      const value = JSON.parse(original);
      change(value);
      writeFileSync(full, JSON.stringify(value));
      expect(textOf()).toBeNull();
      writeFileSync(full, original);
      expect(textOf()).toBe(view.hire.signedTexts.answer.text);
    };
    tamper("hire-seqs.json", (value) => { value.seqs = []; });
    tamper("worker-answer.json", (value) => { value.answer = value.answer + " and more"; });
    tamper("worker-answer.json", (value) => { value.claims = []; });
    tamper("hire.json", (value) => { value.result.valid = false; });
    tamper("hire.json", (value) => { value.acceptance.text = value.acceptance.text.replace("nonce: ", "nonce: 0"); });
    const seqsFile = path.join(home, "hire-seqs.json");
    renameSync(seqsFile, seqsFile + ".away");
    expect(textOf()).toBeNull();
    renameSync(seqsFile + ".away", seqsFile);
    expect(textOf()).toBe(view.hire.signedTexts.answer.text);
    expect(child.answer).toMatchObject({ present: true, untrusted: true });
    expect(child.claims.length).toBeGreaterThan(0);
    expect(child.claims.every((claim: { matched: boolean }) => claim.matched)).toBe(true);
    // The child's call, step by step from the child home's records: inside the caps, paid, witnessed, verified.
    expect(child.calls).toHaveLength(1);
    expect(child.calls[0]).toMatchObject({ callNumber: 1, url: "https://api.example.com/v1/price", policy: { state: "pass" }, paid: { state: "paid" }, witnessed: { state: "pass" }, verified: { state: "pass" } });

    // Settlement: the reservation is released and the lifetime spend is the sum of the sub-worker's ledger (the root
    // reserved no call of its own).
    const rootLedger = summarize(readLedger(path.join(home, "ledger.jsonl")));
    const childLedger = summarize(readLedger(path.join(home, "children", childTaskId, "ledger.jsonl")));
    expect(rootLedger.consumed).toBe(0n);
    expect(childLedger.consumed).toBeGreaterThan(0n);
    expect(child.summary.committedAtomic).toBe(childLedger.consumed.toString());
    expect(budget()).toMatchObject({ spentLifetime: childLedger.consumed.toString(), reservations: {} });

    // The page renders the nested hire (no-JavaScript view included) and leaks nothing.
    const page = await get(`/hire/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain(CHILD);
    expect(html).toContain(childTaskId);
    expect(html).not.toContain(root);
  }, 60_000);

  /** Starts a nested hire, waits for it to end, and returns the root home and the sum of every ledger under it. */
  async function nestedHire(): Promise<{ readonly id: string; readonly home: string; readonly committed: bigint }> {
    hostWorker("w1", NAME);
    hostWorker("w2", CHILD);
    desk = newDesk();
    await boot(desk);
    const started = await post("/api/hire", { name: NAME, apis: ["eth-price"], delegated: true });
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    await desk.idle();
    const home = path.join(root, "hire", id, "main", `task-${id}`, "requester-home");
    let committed = summarize(readLedger(path.join(home, "ledger.jsonl"))).consumed;
    const children = path.join(home, "children");
    if (existsSync(children)) for (const child of readdirSync(children)) committed += summarize(readLedger(path.join(children, child, "ledger.jsonl"))).consumed;
    return { id, home, committed };
  }

  it("the sub-worker's calls go through the desk's paid gate: closed before the child's first quote, nothing is quoted, signed or bought", async () => {
    closeOnChildContact = true;
    const { id, committed } = await nestedHire();
    // The child was contacted (the gate was closed then), but the Router never saw a quote, a signature or a purchase.
    expect(gateClosed).toBe(true);
    expect({ quote: router.counts.quote, sign: router.counts.sign, purchase: router.counts.purchase }).toEqual({ quote: 0, sign: 0, purchase: 0 });
    expect(committed).toBe(0n);
    expect(budget()).toMatchObject({ spentLifetime: "0", reservations: {} });
    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view.state).toBe("done");
    for (const claim of view.hire.claims ?? []) expect(claim.matched).toBe(false);
    for (const child of view.delegated?.children ?? []) for (const call of child.calls) expect(call.paid.state).not.toBe("paid");
  }, 60_000);

  it("the sub-worker's calls go through the desk's paid gate: closed between quote and signing, nothing is signed or bought", async () => {
    closeAfterQuote = true;
    const { id, committed } = await nestedHire();
    expect(gateClosed).toBe(true);
    expect({ quote: router.counts.quote, sign: router.counts.sign, purchase: router.counts.purchase }).toEqual({ quote: 1, sign: 0, purchase: 0 });
    // Settled to what the ledgers committed (a reservation made before the refused signature stays charged), no more.
    expect(budget()).toMatchObject({ spentLifetime: committed.toString(), reservations: {} });
    const view = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(view.state).toBe("done");
    for (const claim of view.hire.claims ?? []) expect(claim.matched).toBe(false);
    for (const child of view.delegated?.children ?? []) for (const call of child.calls) expect(call.paid.state).not.toBe("paid");
  }, 60_000);
});

/**
 * `/hire` (witness design 10, requirements H-1..H-4, N-5) over HTTP, with doubles behind the requester: a fake ENS
 * resolution port, the real worker service (lane W) on a loopback TLS server reached through the pinned transport,
 * the Router and lab doubles, and the witness gateway double. The desk runs the same requester code as the toolkit
 * (`ensHireSeam` → `hireEns`), and the live service's real gate (budget file, rate limits, pause).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { appendLedger } from "../../agents/requester/src/ledger.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { callDirFor } from "../../agents/requester/src/transport-local.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { quoteFirstValues, scriptedBrain } from "../../agents/worker/src/agent.js";
import { memoryOnlyBrain } from "../../agents/worker/src/brains.js";
import { DEFAULT_LIMITS } from "../../agents/worker-service/src/config.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import { llmsTxt } from "../../live/src/guide.js";
import { outputGuard } from "../../live/src/guard.js";
import { SEPOLIA_RPC_CHECK } from "../../live/src/hire-directory.js";
import { DEFAULT_INSTRUCTION, HIRE_DISCLOSURES, HIRE_EXECUTION_MODE, HireDesk, hireConfigOf, hireNoscript, OPERATOR_NOTE_LABEL, OUTSIDER_CHECK_SCOPE, signedPaymentOf, signedTextsOf, untrustedText, type HireConfig, type HireDeskDeps, type HireGate, type HireProvider } from "../../live/src/hire.js";
import { initializeBudget } from "../../live/src/limits.js";
import { createLiveServer } from "../../live/src/server.js";
import { LiveService } from "../../live/src/service.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { BODY_PRIVACY_STATE, bodyPrivacySentence, canonicalFinalOrder, COMMON_OPERATOR_NON_CLAIM, ENS_SIGNATURE_NON_CLAIM, HIRE_RECORD_VERSION, TASK_NON_CLAIMS, WITNESS_NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { CANARY, fakeLab, fakeRouter, sessionRecorded, type FakeLab, type FakeRouter } from "../fakes.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { doubles, testConfig } from "../live-doubles.js";
import { startGatewayDouble, type GatewayDouble } from "../requester-remote/gateway-double.js";

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "live", "public");
const NAME = "research.subetha-agents.eth";
const NOCALL = "no-calls.subetha-agents.eth";
const STRANGER = "stranger.eth";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PROVIDER: HireProvider = { id: "eth-price", description: "Reference ETH price in USDC (JSON)", method: "GET", host: "api.example.com", path: "/v1/price", profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: "0x9014000000000000000000000000000000006fE1", maxAmount: "10000" } };
const OTHER: HireProvider = { ...PROVIDER, id: "eth-other", path: "/v1/other" };
const tls = makeTestCert();
const T0 = Date.UTC(2026, 11, 4, 12, 0, 5);
// Attacker-controlled ENS text, built from code points so that no invisible character sits in this source file.
const BIDI = String.fromCharCode(0x202e);
const HOSTILE_CONTEXT = `<script>alert(1)</script>${BIDI}evil\u0007 <img src=x onerror=alert(2)>`;

const clock = { ms: T0 };
const now = (): number => clock.ms;
const sleep = async (ms: number): Promise<void> => {
  clock.ms += Math.max(ms, 1);
  await new Promise((done) => setTimeout(done, 5));
};

interface Hosted {
  readonly signer: IdentitySigner;
  readonly endpoint: string;
  readonly service: WorkerService;
  readonly store: TaskStore;
  posts: number;
}

let root: string;
let workerServer: HttpsServer;
let workerPort = 0;
const hosted = new Map<string, Hosted>();
let gateway: GatewayDouble;
let router: FakeRouter & { attested: Map<string, string> };
let lab: FakeLab;
let live: LiveService;
let server: Server | undefined;
let base = "";
let desk: HireDesk;
let fundingKey: `0x${string}`;
let resolutions: string[] = [];
const snapshots = new Map<string, EnsSnapshot>();

function hostWorker(prefix: string, ensName: string, brain: "scripted" | "memory-only"): Hosted {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-hire-page-worker-"));
  const store = new TaskStore(dir);
  store.open();
  const signer = signerFromPrivateKey(generatePrivateKey());
  const endpoint = `https://${TEST_HOSTNAME}/${prefix}/mcp`;
  const service = new WorkerService({
    store,
    signer,
    own: { endpoint, ensNames: [ensName] },
    brainFor: (task) => (brain === "scripted" ? scriptedBrain(task.apis.map((api) => ({ call: api.id })), (outcomes) => quoteFirstValues(outcomes)) : memoryOnlyBrain()),
    brainName: brain,
    limits: DEFAULT_LIMITS,
    now,
  });
  const entry: Hosted = { signer, endpoint, service, store, posts: 0 };
  hosted.set(prefix, entry);
  (entry as Hosted & { dir: string }).dir = dir;
  return entry;
}

const snapshotOf = (ensName: string, worker: Hosted, overrides: Partial<EnsSnapshot> = {}): EnsSnapshot => ({ ensName, chainId: 11155111, address: worker.signer.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: worker.endpoint, web: "https://demo.example.org" }, ...overrides });

const resolve: EnsResolutionPort = async (name) => {
  resolutions.push(name);
  const snapshot = snapshots.get(name);
  return snapshot === undefined ? { ok: false, reason: "ens_name_not_found", ensName: name } : { ok: true, snapshot };
};

/** The Router facts the T3b read would return, from the requester's call records under the desk's data directory. */
function factsFrom(paymentId: string) {
  const hireRoot = path.join(root, "hire");
  if (!existsSync(hireRoot)) return undefined;
  for (const id of readdirSync(hireRoot)) {
    for (const part of ["main", "contrast"]) {
      const calls = path.join(hireRoot, id, part, `task-${id}`, "requester-home", "calls");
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
  }
  return undefined;
}

function routerDouble(): FakeRouter & { attested: Map<string, string> } {
  const base = fakeRouter(now) as FakeRouter & { attested: Map<string, string> };
  base.attested = new Map();
  const attest = base.privateAttest.bind(base);
  base.privateAttest = async (input) => {
    base.attested.set(input.paymentId, createHash("sha256").update(Buffer.from(input.bundleB64, "base64")).digest("hex"));
    return attest(input);
  };
  const status = base.status.bind(base);
  base.status = async (paymentId, ownerKey) => {
    const result = await status(paymentId, ownerKey);
    const digest = base.attested.get(paymentId);
    if (!result.found || digest === undefined) return result;
    const projection = result.projection as Record<string, unknown> & { private: Record<string, unknown>; status: string };
    return { found: true, projection: { ...projection, private: { ...projection.private, attest: { bundleSha256: digest, result: projection.status === "delivered_private" ? "delivered_private" : "unknown" } } } };
  };
  return base;
}

function hireConfig(overrides: Partial<HireConfig> = {}): HireConfig {
  return {
    defaultName: NAME,
    sponsoredNames: [NAME],
    operatedNames: [NAME, NOCALL],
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
    ...overrides,
  };
}

function newDesk(overrides: Partial<HireConfig> = {}, gate: HireGate = live, catalogue: HireDeskDeps["catalogue"] = async () => ({ ok: true, version: "test-1", providers: [PROVIDER, OTHER] })): HireDesk {
  return new HireDesk({
    config: hireConfig(overrides),
    dataDir: root,
    gate,
    resolve,
    catalogue,
    requester: {
      router,
      lab,
      transportFor: (home) => new WitnessTransport({ home, witnessOrigin: gateway.origin, access: { principalId: "witness-judge", token: "witness-token" }, signText: (text) => signPersonalWithKey(fundingKey, text), now, sleep, pollMs: 1_000 }),
      connection: { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port: workerPort, ca: tls.cert } },
    },
    guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey, "witness-token"]),
    now,
    sleep,
    idleTimeoutMs: 60_000,
  });
}

async function boot(withDesk: HireDesk | undefined): Promise<void> {
  server = createLiveServer({ config: testConfig(root), service: live, guard: outputGuard([root, os.tmpdir(), CANARY.bearer, CANARY.fundingKey, CANARY.principalToken, CANARY.ownerKey]), publicDir, advertiseAgentTasks: true, ...(withDesk === undefined ? {} : { hire: withDesk }) });
  await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const get = (route: string): Promise<Response> => fetch(`${base}${route}`);
const post = (route: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> => fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const budget = (): { spentLifetime: string; reservations: Record<string, string> } => JSON.parse(readFileSync(path.join(root, "budget.json"), "utf8")) as { spentLifetime: string; reservations: Record<string, string> };

beforeEach(async () => {
  clock.ms = T0;
  resolutions = [];
  snapshots.clear();
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-hire-page-"));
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
    if (request.method === "POST") target.posts += 1;
    request.url = (request.url ?? "").slice(prefix.length + 1);
    workerRequestListener({ service: target.service, access: workerAccessOf(target.endpoint, workerPort, [`${TEST_HOSTNAME}:${workerPort}`]) })(request, response);
  });
  await new Promise<void>((done) => workerServer.listen(0, "127.0.0.1", done));
  workerPort = (workerServer.address() as AddressInfo).port;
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
  await new Promise<void>((done) => workerServer.close(() => done()));
  for (const entry of hosted.values()) {
    entry.service.stop();
    entry.store.close();
    rmSync((entry as Hosted & { dir: string }).dir, { recursive: true, force: true });
  }
  hosted.clear();
  await gateway.close();
  rmSync(root, { recursive: true, force: true });
});

describe("/hire end to end (doubles behind the sponsored requester)", () => {
  it("resolve shows every record at a pinned block; hire runs through the same requester code; each step, the signed answer, quote matches, spending and the no-call contrast are shown; the books are settled", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk();
    await boot(desk);

    const info = (await (await get("/api/hire")).json()) as any;
    expect(info).toMatchObject({ enabled: true, accepting: true, defaultName: NAME, requester: { label: "Sponsored requester; team test funds", operatedBy: "SubEtha" }, caps: { maxApis: 2, maxCalls: 2, totalMaxAtomic: "40000" }, noCallContrast: { kind: "local" } });
    expect(info.apis.map((api: { id: string }) => api.id)).toEqual(["eth-price", "eth-other"]);
    expect(Object.keys(info.disclosures)).toEqual(expect.arrayContaining(["sponsoredRequester", "commonOperator", "executorSeesPlaintext", "verifierSees", "ensSignature"]));

    const resolved = await post("/api/hire/resolve", { name: NAME });
    expect(resolved.status).toBe(200);
    const view = (await resolved.json()) as any;
    expect(view.resolution).toEqual({
      ensName: NAME,
      chainId: 11155111,
      records: { address: worker.signer.address, "agent-context": { untrusted: true, text: "research worker" }, "agent-endpoint[mcp]": { untrusted: true, text: worker.endpoint }, "agent-endpoint[web]": { untrusted: true, text: "https://demo.example.org" } },
      block: { number: "7000000", hash: `0x${"ab".repeat(32)}` },
      links: { ensApp: `https://sepolia.app.ens.domains/${NAME}`, address: `https://sepolia.etherscan.io/address/${worker.signer.address}`, block: "https://sepolia.etherscan.io/block/7000000" },
    });
    expect(view).toMatchObject({ sponsored: true, operatedBySubEtha: true });
    // Resolving contacts nothing but the ENS port.
    expect(worker.posts).toBe(0);

    const started = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    expect(id).toMatch(/^[0-9a-f]{24}$/);
    // The whole cap is reserved on disk before anything is signed.
    expect(budget().reservations[id]).toBe("40000");
    await desk.idle();

    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.state).toBe("done");
    expect(done.requester).toEqual({ id: "sponsored:https://demo.example.org", label: "Sponsored requester; team test funds", operatedBy: "SubEtha" });
    expect(done.hire.worker).toMatchObject({ ensName: NAME, records: { address: worker.signer.address }, block: { number: "7000000" }, pinnedAddress: "127.0.0.1", operatedBySubEtha: true });
    expect(done.hire.steps).toEqual([expect.objectContaining({ step: "resolve", state: "done" }), expect.objectContaining({ step: "challenge_signed", state: "pass", expectedSigner: worker.signer.address })]);
    expect(done.hire.calls).toHaveLength(1);
    expect(done.hire.calls[0]).toMatchObject({ seq: 1, apiId: "eth-price", url: "https://api.example.com/v1/price", callNumber: 1, policy: { state: "pass", totalAtomic: "11000" }, paid: { state: "paid", routerPurchaseOutcome: "awaiting_session" }, witnessed: { state: "pass", executionState: "bundle_ready" }, verified: { state: "pass", proofCheckedBy: "requester" } });
    // The Router's raw answer to the purchase has its own named field and a one-line meaning; a paid call is "paid".
    expect(done.hire.calls[0].paid.routerPurchaseOutcomeMeaning).toContain("payment accepted");
    expect(done.hire.calls[0].paid.routerPurchaseOutcomeMeaning).toContain("not an unfinished state");
    expect(done.hire.calls[0].paid).not.toHaveProperty("routerOutcome");
    // A verified call carries the digest of the response the requester decrypted itself (not the body).
    const provenResponse = readFileSync(path.join(callDirFor(path.join(root, "hire", id, "main", `task-${id}`, "requester-home"), 1), "response.bin"));
    expect(done.hire.calls[0].responseSha256).toBe(createHash("sha256").update(provenResponse).digest("hex"));
    expect(done.hire.calls[0].responseBytes).toBe(provenResponse.length);
    expect(done.hire.calls[0]).not.toHaveProperty("response");
    // A plain hire has no tree totals.
    expect(done.hire.summary).not.toHaveProperty("tree");
    // Its one reserved call is verified and its records are complete: the server's badge decision is VERIFIED.
    expect(done.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true });
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1 });
    expect(done.hire.answer).toMatchObject({ present: true, untrusted: true, signature: { checkedAgainst: worker.signer.address, valid: true } });
    expect(done.hire.claims.length).toBeGreaterThan(0);
    expect(done.hire.claims.every((claim: { matched: boolean }) => claim.matched)).toBe(true);
    expect(done.hire.summary).toMatchObject({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, quotes: "all_matched" });
    expect(done.hire.spending).toMatchObject({ fromRequesterLedger: true, committedAtomic: "11000", reservedCalls: 1, routerConfirmedPaidCalls: 1 });
    expect(done.hire.spending.note).toContain("not a statement that every reserved amount was paid");
    // The same answer from a worker that made no call: nothing it quotes matches.
    expect(done.contrast).toMatchObject({ kind: "local", available: true, calls: [], summary: { reservedCalls: 0, paidCalls: 0, verifiedCalls: 0, matchedQuotes: 0 }, answer: { present: true, signature: { valid: false } } });
    expect(done.contrast.answer.text).toBe(done.hire.answer.text);
    expect(done.contrast.claims.every((claim: { matched: boolean }) => !claim.matched)).toBe(true);
    expect(done.disclosures.executorSeesPlaintext).toContain("plaintext");
    // Requirement C-3: the hire names its execution mode, and the mode disclosure travels with it.
    expect(done.executionMode).toEqual(HIRE_EXECUTION_MODE);
    expect(done.disclosures.mode).toBe(HIRE_DISCLOSURES.mode);
    expect(done.nonClaims.length).toBeGreaterThan(3);
    // /hire: every call through the witness, an ENS worker, and SubEtha runs the requester too.
    expect(done.nonClaims).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM, COMMON_OPERATOR_NON_CLAIM]);
    // The requester's own saved task verdict says the same.
    const savedVerdict = readJson(path.join(root, "hire", id, "main", `task-${id}`, "requester-home", "task-verdict.json"), 1024 * 1024) as { nonClaims: string[] };
    expect(savedVerdict.nonClaims).toEqual(done.nonClaims);
    // Exactly one quote, one signature, one purchase, one execution.
    expect({ quote: router.counts.quote, sign: router.counts.sign, purchase: router.counts.purchase, posts: gateway.counts.admitted }).toEqual({ quote: 1, sign: 1, purchase: 1, posts: 1 });
    // A fresh resolution for the hire (not the page's earlier look-up).
    expect(resolutions).toEqual([NAME, NAME]);
    // Settled to the requester's ledger.
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });

    // The page and its no-JavaScript view.
    const page = await get(`/hire/${id}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Sponsored requester; team test funds.");
    expect(html).toContain("SubEtha's executor sees the request and the response in plaintext.");
    expect(html).toContain("The Verifier sees the request.");
    expect(html).toContain(bodyPrivacySentence(BODY_PRIVACY_STATE));
    expect(html).toContain("What the ENS signature says.");
    expect(html).toContain(`<code>${worker.signer.address}</code>`);
    // The no-JavaScript view shows the contrast's answer too.
    expect(html).toContain("Its answer (untrusted text):");
    expect(html).not.toMatch(/<script(?![^>]*src=)/);
    expect((await get("/hire.js")).headers.get("content-type")).toContain("javascript");
  });

  it("the badge of a finished plain hire rests on the call records as they are now: a deleted or damaged per-call verdict, a lost response, or a task verdict that claims more than the calls show gives FINISHED", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk();
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    const home = path.join(root, "hire", id, "main", `task-${id}`, "requester-home");
    // Read again after the saved-view cache window (30 s), on the detail and the recent-list paths.
    const served = async (): Promise<any> => {
      clock.ms += 60_000;
      const view = (await (await get(`/api/hire/${id}`)).json()) as any;
      expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ badge: view.verification.badge, allCallsVerified: view.verification.allCallsVerified });
      return view.verification;
    };
    const VERIFIED = { allCallsVerified: true, badge: "VERIFIED", verifiedCalls: 1, reservedCalls: 1, recordsComplete: true };
    const FINISHED = { allCallsVerified: false, badge: "FINISHED", recordsComplete: false };
    const damage = async (file: string, content: string | undefined): Promise<void> => {
      const before = readFileSync(file);
      if (content === undefined) rmSync(file);
      else writeFileSync(file, content);
      const verification = await served();
      expect(verification).toMatchObject(FINISHED);
      expect(verification.recordsUnreadable).toContain("no longer agree");
      writeFileSync(file, before);
      expect(await served()).toMatchObject(VERIFIED);
    };
    const filesUnder = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(path.join(dir, entry.name)) : [path.join(dir, entry.name)])).sort();
    const filesBefore = filesUnder(home);
    // The record files a finished plain hire leaves in its home (beside the call directory), and its two lock
    // directories: they stay for good (specs/requester-crash-recovery.md 3.1), given back — each holds the free baton.
    expect(readdirSync(home).sort()).toEqual(["calls", "hire-input.json", "hire.json", "hire.lock", "ledger.jsonl", "mandate.json", "plan.lock", "task-verdict.json", "worker-answer.json"]);
    for (const lock of ["hire.lock", "plan.lock"]) expect(readdirSync(path.join(home, lock))).toEqual(["free"]);
    expect(await served()).toMatchObject(VERIFIED);
    const callDir = callDirFor(home, 1);
    // The ledger and the stored task verdict stay as they are; only the call's own records change.
    await damage(path.join(callDir, "verdict.json"), undefined);
    await damage(path.join(callDir, "verdict.json"), "{ not json");
    await damage(path.join(callDir, "verdict.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(callDir, "verdict.json"), "utf8")), verified: false, unverifiedReason: "no_bundle" }));
    await damage(path.join(callDir, "verdict.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(callDir, "verdict.json"), "utf8")), orderId: "another-order" }));
    // The response the requester decrypted is gone: nothing could be quoted from the call any more.
    await damage(path.join(callDir, "response.bin"), undefined);
    await damage(path.join(callDir, "response.bin"), "");
    await damage(path.join(callDir, "response.bin"), "x".repeat(readFileSync(path.join(callDir, "response.bin")).length));
    // A stored task verdict that claims more verified calls than the per-call records support.
    const taskVerdict = JSON.parse(readFileSync(path.join(home, "task-verdict.json"), "utf8"));
    await damage(path.join(home, "task-verdict.json"), JSON.stringify({ ...taskVerdict, summary: { ...taskVerdict.summary, paidCalls: 2, verifiedCalls: 2 } }));
    await damage(path.join(home, "task-verdict.json"), JSON.stringify({ ...taskVerdict, summary: { ...taskVerdict.summary, verifiedCalls: 0 } }));
    // A record file that is simply gone, with the ledger and the call records intact. The requester writes
    // mandate.json with the home, hire-input.json and hire.json before the worker is asked anything (so before any
    // reservation), and the answer and the task verdict before a hire can end "done": a home without one of them has
    // lost records. FINISHED; restored, VERIFIED again.
    for (const name of ["hire.json", "mandate.json", "hire-input.json", "worker-answer.json", "task-verdict.json", "ledger.jsonl"]) await damage(path.join(home, name), undefined);
    // The requester's own record of how the hire ended (hire-input.json) emptied, or saying another ending than the
    // published "done": the published ending is not confirmed by the records.
    const hireInput = JSON.parse(readFileSync(path.join(home, "hire-input.json"), "utf8"));
    expect(hireInput.ended).toBe("done");
    await damage(path.join(home, "hire-input.json"), "{}");
    await damage(path.join(home, "hire-input.json"), JSON.stringify({ ...hireInput, ended: "worker_gone" }));
    const { ended: _ended, ...withoutEnding } = hireInput;
    await damage(path.join(home, "hire-input.json"), JSON.stringify(withoutEnding));
    // Nothing was written to the home while it was being read: the same files as before the first re-read.
    expect(filesUnder(home)).toEqual(filesBefore);
    // The home directory removed, the published view left: every record behind the badge is gone. FINISHED.
    rmSync(path.join(root, "hire", id, "main"), { recursive: true, force: true });
    const gone = await served();
    expect(gone).toMatchObject({ ...FINISHED, verifiedCalls: 1, reservedCalls: 1 });
    expect(gone.recordsUnreadable).toContain("could not be read");
  });

  it("a name off the sponsor allowlist is resolved and shown, then refused as not_sponsored: nothing reserved, contacted or paid", async () => {
    const worker = hostWorker("a", STRANGER, "scripted");
    snapshots.set(STRANGER, snapshotOf(STRANGER, worker));
    desk = newDesk();
    await boot(desk);
    const resolved = (await (await post("/api/hire/resolve", { name: STRANGER })).json()) as any;
    expect(resolved).toMatchObject({ sponsored: false, operatedBySubEtha: false, resolution: { ensName: STRANGER } });
    expect(resolved.notSponsored).toContain("not_sponsored");
    const refused = await post("/api/hire", { name: STRANGER, apis: ["eth-price"] });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "not_sponsored" });
    expect(worker.posts).toBe(0);
    expect(router.counts.quote).toBe(0);
    expect(budget().reservations).toEqual({});
    // An unknown name is a fixed ENS refusal, not sponsor policy.
    const unknown = await post("/api/hire/resolve", { name: "nobody.eth" });
    expect(unknown.status).toBe(422);
    expect(await unknown.json()).toMatchObject({ error: "ens_name_not_found" });
  });

  it("attacker-controlled ENS text is shown as text: invisible characters removed, never a link, escaped in the no-JavaScript view", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker, { agentContext: HOSTILE_CONTEXT, endpoints: { mcp: worker.endpoint, web: "javascript:alert(3)" } }));
    desk = newDesk();
    await boot(desk);
    const resolved = (await (await post("/api/hire/resolve", { name: NAME })).json()) as any;
    expect(resolved.resolution.records["agent-context"]).toEqual({ untrusted: true, text: "<script>alert(1)</script>evil <img src=x onerror=alert(2)>" });
    expect(resolved.resolution.records["agent-endpoint[web]"]).toEqual({ untrusted: true, text: "javascript:alert(3)" });
    expect(Object.values(resolved.resolution.links).every((href) => typeof href === "string" && /^https:\/\/sepolia\./.test(href))).toBe(true);

    const started = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    const html = await (await get(`/hire/${started.id}`)).text();
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;evil &lt;img src=x onerror=alert(2)&gt;");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain('href="javascript:');
    // The page script never writes HTML.
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });

  it("with HIRE_NOCALL_NAME the contrast is a live hire of the labelled no-call worker by its ENS name", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    const nocall = hostWorker("b", NOCALL, "memory-only");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    snapshots.set(NOCALL, snapshotOf(NOCALL, nocall, { agentContext: "Labelled no-call test worker" }));
    desk = newDesk({ noCallName: NOCALL });
    await boot(desk);
    const started = await post("/api/hire", { name: NAME, apis: ["eth-price", "eth-other"] });
    expect(started.status).toBe(202);
    const { id } = (await started.json()) as { id: string };
    // Both hires' caps are held.
    expect(budget().reservations[id]).toBe("80000");
    await desk.idle();
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.hire.summary).toMatchObject({ paidCalls: 2, verifiedCalls: 2 });
    expect(done.contrast).toMatchObject({ kind: "ens", worker: { ensName: NOCALL, operatedBySubEtha: true }, answer: { present: true, signature: { valid: true, checkedAgainst: nocall.signer.address } }, summary: { paidCalls: 0, verifiedCalls: 0 }, calls: [] });
    expect(done.contrast.answer.text).toContain("No current data was fetched");
    expect(budget()).toMatchObject({ spentLifetime: "22000", reservations: {} });
  });

  it("paid work turned off after admission: the gate stops the hire before any quote; nothing is signed and the reservation is released", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    const gate: HireGate = { admitTask: (address, id, cap) => live.admitTask(address, id, cap), settleTask: (id, spent, payment) => live.settleTask(id, spent, payment), unresolvedTasks: () => live.unresolvedTasks(), paidGate: () => ({ ok: false, reason: "paid_runs_paused" }) };
    desk = newDesk({}, gate);
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    expect({ quote: router.counts.quote, sign: router.counts.sign }).toEqual({ quote: 0, sign: 0 });
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.hire.calls[0]).toMatchObject({ policy: { state: "refused" } });
    expect(budget()).toMatchObject({ spentLifetime: "0", reservations: {} });
  });

  it("one hire at a time, the per-address hire limit, and input checks", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk({ hires: { perIpPerHour: 1, perIpPerDay: 1, globalPerHour: 10 } });
    await boot(desk);
    expect((await post("/api/hire", { name: NAME, apis: ["eth-price", "eth-other", "x"] })).status).toBe(400);
    expect((await post("/api/hire", { name: NAME, apis: ["not-listed"] })).status).toBe(400);
    expect((await post("/api/hire", { name: NAME, apis: ["eth-price", "eth-price"] })).status).toBe(400);
    expect((await post("/api/hire", { name: "<b>.eth", apis: ["eth-price"] })).status).toBe(400);
    expect((await post("/api/hire", { name: NAME, apis: ["eth-price"] }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await get("/api/hire/resolve")).status).toBe(405);
    const first = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(first.status).toBe(202);
    const busy = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(busy.status).toBe(503);
    expect(await busy.json()).toMatchObject({ error: "hire_busy" });
    await desk.idle();
    const limited = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).not.toBeNull();
    expect((await get("/api/hire/0123456789abcdef01234567")).status).toBe(404);
  });

  it("a production-shaped `unknown` purchase answer is shown as uncertain (never paid, never refused), stays counted, and adds to the pause streak", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    router.purchaseOutcome = "unknown";
    desk = newDesk();
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.hire.calls[0]).toMatchObject({ policy: { state: "pass" }, paid: { state: "uncertain", routerPurchaseOutcome: "unknown" }, verified: { state: "fail" } });
    expect(done.hire.calls[0].paid.routerPurchaseOutcomeMeaning).toContain("not a statement that nothing was paid");
    // No digest for a call the requester did not verify.
    expect(done.hire.calls[0]).not.toHaveProperty("responseSha256");
    // A reserved call that was not verified: never the VERIFIED badge.
    expect(done.verification).toMatchObject({ allCallsVerified: false, badge: "FINISHED", verifiedCalls: 0, reservedCalls: 1 });
    expect(((await (await get("/api/hires")).json()) as any).hires[0].result).toMatchObject({ allCallsVerified: false, badge: "FINISHED" });
    expect(done.hire.summary).toMatchObject({ reservedCalls: 1, paidCalls: 0, verifiedCalls: 0 });
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
    const admission = JSON.parse(readFileSync(path.join(root, "paid-admission.json"), "utf8")) as { consecutiveAmbiguous: number };
    expect(admission.consecutiveAmbiguous).toBe(1);
    // The one mapping used for display and accounting.
    expect(["awaiting_session", "finalize_failed", "paid_data_unavailable"].map(signedPaymentOf)).toEqual(["paid", "paid", "paid"]);
    expect(["unknown", "response_lost", "uncertain", undefined, "something_new"].map(signedPaymentOf)).toEqual(["uncertain", "uncertain", "uncertain", "uncertain", "uncertain"]);
    expect(["rejected", "payment_required"].map(signedPaymentOf)).toEqual(["refused_by_router", "refused_by_router"]);
  });

  it("two hires started at once behind a slow catalogue: exactly one is admitted", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    desk = newDesk({}, live, async () => {
      await held;
      return { ok: true, version: "test-1", providers: [PROVIDER] };
    });
    const one = desk.start({ name: NAME, apis: ["eth-price"] }, "198.51.100.1");
    const two = desk.start({ name: NAME, apis: ["eth-price"] }, "198.51.100.2");
    release();
    const answers = await Promise.all([one, two]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 503]);
    expect(answers.find((answer) => !answer.ok)).toMatchObject({ error: "hire_busy" });
    expect(Object.keys(budget().reservations)).toHaveLength(1);
    await desk.idle();
    expect(router.counts.purchase).toBe(1);
  });

  it("paid work paused between the quote and the signature: nothing is signed or bought; the reserved call stays counted", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    const gate: HireGate = { admitTask: (address, id, cap) => live.admitTask(address, id, cap), settleTask: (id, spent, payment) => live.settleTask(id, spent, payment), unresolvedTasks: () => live.unresolvedTasks(), paidGate: () => (router.counts.quote >= 1 ? { ok: false, reason: "paid_runs_paused" } : { ok: true }) };
    desk = newDesk({}, gate);
    const started = await desk.start({ name: NAME, apis: ["eth-price"] }, "198.51.100.1");
    expect(started.status).toBe(202);
    await desk.idle();
    expect({ quote: router.counts.quote, sign: router.counts.sign, purchase: router.counts.purchase }).toEqual({ quote: 1, sign: 0, purchase: 0 });
    const done = desk.view((started as { body: { id: string } }).body.id) as any;
    expect(done.hire.calls[0]).toMatchObject({ paid: { state: "not_signed" } });
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
  });

  it("a hire published but not settled before a crash is settled once from its ledger; a second recovery changes nothing", async () => {
    desk = newDesk();
    const id = "89abcdef0123456789abcdef";
    const dir = privateDir(path.join(root, "hire", id));
    writePrivateJson(path.join(dir, "job.json"), { version: "subetha-live-hire-v1", id, createdAt: new Date(T0).toISOString(), name: NAME, apiIds: ["eth-price"], reserved: "40000", contrast: "local" });
    expect(live.admitTask("203.0.113.9", id, 40_000n)).toEqual({ ok: true });
    const home = path.join(dir, "main", `task-${id}`, "requester-home");
    mkdirSync(home, { recursive: true });
    const ledger = path.join(home, "ledger.jsonl");
    appendLedger(ledger, { type: "call_reserved", callNumber: 1, orderId: "a".repeat(64), intentSha256: "b".repeat(64), quoteId: "q", paymentId: "p", total: "11000", upstream: "10000", routerFee: "1000" });
    appendLedger(ledger, { type: "call_signed", callNumber: 1 });
    appendLedger(ledger, { type: "call_purchase", callNumber: 1, outcome: "awaiting_session" });
    writePrivateJson(path.join(dir, "view.json"), { id, state: "done" });
    const restarted = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now, sleep: async () => undefined });
    newDesk({}, restarted).recover();
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
    const again = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now, sleep: async () => undefined });
    newDesk({}, again).recover();
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
    expect(router.counts.quote).toBe(0);
  });

  it("a recovered hire never shows a pending state: a purchased call without a verdict is not verified (interrupted), a reserved but unsigned call is not signed", async () => {
    const id = "fedcba9876543210fedcba98";
    const dir = privateDir(path.join(root, "hire", id));
    writePrivateJson(path.join(dir, "job.json"), { version: "subetha-live-hire-v1", id, createdAt: new Date(T0).toISOString(), name: NAME, apiIds: ["eth-price", "eth-other"], reserved: "40000", contrast: "local" });
    expect(live.admitTask("203.0.113.9", id, 40_000n)).toEqual({ ok: true });
    const home = path.join(dir, "main", `task-${id}`, "requester-home");
    mkdirSync(home, { recursive: true });
    const at = new Date(T0).toISOString();
    writePrivateJson(path.join(home, "hire.json"), {
      version: HIRE_RECORD_VERSION,
      taskId: `task-${id}`,
      worker: { kind: "ens", ensName: NAME, chainId: 11155111, address: privateKeyToAccount(generatePrivateKey()).address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: "https://worker.test/a/mcp" }, pinnedAddress: "203.0.113.7" },
      acceptance: { text: "x", signature: "0x", valid: true },
      seqs: [
        { seq: 1, apiId: "eth-price", history: [{ state: "received", at }, { state: "planning", callNumber: 1, at }] },
        { seq: 2, apiId: "eth-other", history: [{ state: "received", at }, { state: "planning", callNumber: 2, at }] },
      ],
      supplied: [],
    });
    const ledger = path.join(home, "ledger.jsonl");
    appendLedger(ledger, { type: "call_reserved", callNumber: 1, orderId: "a".repeat(64), intentSha256: "b".repeat(64), quoteId: "q1", paymentId: "p1", total: "11000", upstream: "10000", routerFee: "1000" });
    appendLedger(ledger, { type: "call_signed", callNumber: 1 });
    appendLedger(ledger, { type: "call_purchase", callNumber: 1, outcome: "awaiting_session" });
    appendLedger(ledger, { type: "call_reserved", callNumber: 2, orderId: "c".repeat(64), intentSha256: "d".repeat(64), quoteId: "q2", paymentId: "p2", total: "11000", upstream: "10000", routerFee: "1000" });
    const restarted = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now, sleep: async () => undefined });
    const fresh = newDesk({}, restarted);
    fresh.recover();
    const view = fresh.view(id) as any;
    expect(view.state).toBe("done");
    expect(view.hire.steps.map((step: { state: string }) => step.state)).toEqual(["done", "pass"]);
    expect(view.hire.calls[0]).toMatchObject({ policy: { state: "pass" }, paid: { state: "paid" }, witnessed: { state: "no_bundle" }, verified: { state: "fail", reason: "interrupted_no_verdict" } });
    expect(view.hire.calls[1]).toMatchObject({ policy: { state: "pass" }, paid: { state: "not_signed" }, witnessed: { state: "none" }, verified: { state: "fail", reason: "not_paid" } });
    expect(JSON.stringify(view)).not.toMatch(/"state":"(pending|running|pending_verdict)"/);
    expect(budget()).toMatchObject({ spentLifetime: "22000", reservations: {} });
    // The page never turns "no Router confirmation" into "nothing was paid".
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).not.toContain("no call paid");
    expect(script).toContain("Router-confirmed paid call(s)");
  });

  it("a hire left open by a crash is not resumed: settled from its own ledger (signed, outcome unknown: counted, ambiguous) and shown as interrupted", async () => {
    desk = newDesk();
    const id = "0123456789abcdef01234567";
    const dir = privateDir(path.join(root, "hire", id));
    writePrivateJson(path.join(dir, "job.json"), { version: "subetha-live-hire-v1", id, createdAt: new Date(T0).toISOString(), name: NAME, apiIds: ["eth-price"], reserved: "40000", contrast: "local" });
    expect(live.admitTask("203.0.113.9", id, 40_000n)).toEqual({ ok: true });
    const home = path.join(dir, "main", `task-${id}`, "requester-home");
    mkdirSync(home, { recursive: true });
    const ledger = path.join(home, "ledger.jsonl");
    appendLedger(ledger, { type: "mandate_created", taskId: `task-${id}` });
    appendLedger(ledger, { type: "call_reserved", callNumber: 1, orderId: "a".repeat(64), intentSha256: "b".repeat(64), quoteId: "q", paymentId: "p", total: "11000", upstream: "10000", routerFee: "1000" });
    appendLedger(ledger, { type: "call_signed", callNumber: 1 });
    // The restart: a new service process inherits the reservation from the budget file.
    const restarted = new LiveService({ config: testConfig(root), steps: doubles({ ms: T0 }).steps, now, sleep: async () => undefined });
    expect(restarted.unresolvedTasks()).toEqual([{ id, amount: 40_000n }]);
    const fresh = newDesk({}, restarted);
    fresh.recover();
    expect(restarted.unresolvedTasks()).toEqual([]);
    expect(budget()).toMatchObject({ spentLifetime: "11000", reservations: {} });
    const admission = JSON.parse(readFileSync(path.join(root, "paid-admission.json"), "utf8")) as { consecutiveAmbiguous: number };
    expect(admission.consecutiveAmbiguous).toBe(1);
    expect(fresh.view(id)).toMatchObject({ id, state: "done", interrupted: expect.stringContaining("not resumed") });
  });
});

describe("/hire configuration, guides and rendering", () => {
  it("is off by default: no route, no link, nothing in the guides", async () => {
    expect(hireConfigOf({}, { publicOrigin: "https://demo.example.org", trust: "mozilla" })).toBeUndefined();
    await boot(undefined);
    expect((await get("/hire")).status).toBe(404);
    expect((await get("/api/hire")).status).toBe(404);
    expect((await post("/api/hire", { name: NAME, apis: ["eth-price"] })).status).toBe(404);
    expect(await (await get("/")).text()).not.toContain('href="/hire"');
    expect(await (await get("/run")).text()).not.toContain('href="/hire"');
    expect(await (await get("/llms.txt")).text()).not.toContain("/api/hire");
  });

  it("reads its configuration from the environment; the default name must be sponsored; names are configuration", () => {
    const env = { HIRE_ENABLED: "1", HIRE_DEFAULT_NAME: NAME, WITNESS_ORIGIN: "https://witness.example.org", HIRE_NOCALL_NAME: NOCALL };
    const config = hireConfigOf(env, { publicOrigin: "https://demo.example.org", trust: "mozilla" })!;
    expect(config).toMatchObject({ defaultName: NAME, sponsoredNames: [NAME], operatedNames: [NAME], noCallName: NOCALL, witnessOrigin: "https://witness.example.org", requesterId: "sponsored:https://demo.example.org", maxApis: 2, maxCalls: 2, perCallMaxAtomic: 20_000n, totalMaxAtomic: 40_000n });
    expect(() => hireConfigOf({ ...env, HIRE_SPONSORED_NAMES: "other.eth" }, { publicOrigin: "https://demo.example.org", trust: "mozilla" })).toThrow(/HIRE_DEFAULT_NAME must be on HIRE_SPONSORED_NAMES/);
    expect(() => hireConfigOf({ ...env, HIRE_DEFAULT_NAME: "Research.Subetha-Agents.eth" }, { publicOrigin: "https://demo.example.org", trust: "mozilla" })).toThrow(/normalized/);
    expect(() => hireConfigOf(env, { publicOrigin: "", trust: "mozilla" })).toThrow(/LIVE_PUBLIC_ORIGIN/);
    expect(() => hireConfigOf({ ...env, HIRE_TOTAL_MAX_ATOMIC: "5000000" }, { publicOrigin: "https://demo.example.org", trust: "mozilla" })).toThrow(/at most/);
    expect(() => hireConfigOf({ ...env, HIRE_MAX_CALLS: "9" }, { publicOrigin: "https://demo.example.org", trust: "mozilla" })).toThrow(/HIRE_MAX_CALLS/);
  });

  it("HIRE_WORKER_NOTES: name=text pairs; a bad name, a bad text, a repeated name or a missing '=' is a ConfigError naming the variable", () => {
    const env = { HIRE_ENABLED: "1", HIRE_DEFAULT_NAME: NAME, WITNESS_ORIGIN: "https://witness.example.org" };
    const opts = { publicOrigin: "https://demo.example.org", trust: "mozilla" as const };
    expect(hireConfigOf(env, opts)!.workerNotes).toBeUndefined();
    expect(hireConfigOf({ ...env, HIRE_WORKER_NOTES: `${NAME}=LLM agent (Anthropic Claude via API); worker-01.subetha-agents.eth = deterministic script, no model ;` }, opts)!.workerNotes).toEqual({
      [NAME]: "LLM agent (Anthropic Claude via API)",
      "worker-01.subetha-agents.eth": "deterministic script, no model",
    });
    for (const bad of [`${NAME}`, `=text`, `Research.Subetha-Agents.eth=text`, `not a name=text`, `${NAME}=`, `${NAME}=${"x".repeat(121)}`, `${NAME}=café`, `${NAME}=a;${NAME}=b`, `${NAME}=two\tcolumns`]) {
      expect(() => hireConfigOf({ ...env, HIRE_WORKER_NOTES: bad }, opts), bad).toThrow(/HIRE_WORKER_NOTES/);
    }
    // The error names the variable, never its value.
    try {
      hireConfigOf({ ...env, HIRE_WORKER_NOTES: `${NAME}=café-secret` }, opts);
    } catch (error) {
      expect(String(error)).not.toContain("secret");
    }
  });

  it("the operator's note is shown beside the worker's records with its fixed label, only for an operated name, and stays as it was when the hire started; a plain hire's summary is the whole hire; amounts are also given in test USDC", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    const NOTE = "LLM agent (Anthropic Claude via API)";
    desk = newDesk({ workerNotes: { [NAME]: NOTE, [STRANGER]: "never shown: not operated" } });
    await boot(desk);
    // Before any hire: the declared notes of operated names only, with the label, and the caps in test USDC too.
    const info = (await (await get("/api/hire")).json()) as any;
    expect(info.operatorNotes).toEqual({ label: OPERATOR_NOTE_LABEL, notes: [{ name: NAME, text: NOTE }] });
    expect(info.caps).toMatchObject({ perCallMaxAtomic: "20000", perCallMaxTestUsdc: "0.02 test USDC", totalMaxAtomic: "40000", totalMaxTestUsdc: "0.04 test USDC" });
    expect(info.disclosures.workerKind).toContain("operator's statement");
    expect(OPERATOR_NOTE_LABEL).toContain("Not verified by the requester");

    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.hire.worker.operatorNote).toEqual({ text: NOTE, declaredBy: "operator", verifiedByRequester: false, label: OPERATOR_NOTE_LABEL });
    // A plain hire: no tree; its summary is the whole hire, and says so with an explicit null.
    expect(done.hire.summary).toMatchObject({ reservedCalls: 1, paidCalls: 1, verifiedCalls: 1, wholeHire: null });
    expect(done.hire.summary).not.toHaveProperty("tree");
    expect(done.verification).toMatchObject({ allCallsVerified: true, badge: "VERIFIED" });
    // Amounts: the smallest-unit figure stays, the same amount in test USDC stands beside it.
    expect(done.caps).toEqual({ maxCalls: 2, perCallMaxAtomic: "20000", perCallMaxTestUsdc: "0.02 test USDC", totalMaxAtomic: "40000", totalMaxTestUsdc: "0.04 test USDC" });
    expect(done.hire.calls[0].policy).toMatchObject({ totalAtomic: "11000", totalTestUsdc: "0.011 test USDC", upstreamAtomic: "10000", upstreamTestUsdc: "0.01 test USDC", routerFeeAtomic: "1000", routerFeeTestUsdc: "0.001 test USDC" });
    expect(done.hire.spending).toMatchObject({ committedAtomic: "11000", committedTestUsdc: "0.011 test USDC" });
    // The list counts the whole hire; a plain hire has no `own` part.
    const listed = ((await (await get("/api/hires")).json()) as any).hires[0];
    expect(listed.result).toMatchObject({ reservedCalls: 1, verifiedCalls: 1, paidCalls: 1, badge: "VERIFIED" });
    expect(listed.result).not.toHaveProperty("own");
    // What an outsider can check and what stays the requester's word; the ENS line starts with the SEPOLIA_RPC check.
    expect(done.independentCheck.scope).toBe(OUTSIDER_CHECK_SCOPE);
    expect(done.independentCheck.scope).toContain("What stays the requester's word");
    expect(done.independentCheck.ens.rpcCheck).toBe(SEPOLIA_RPC_CHECK);
    expect(SEPOLIA_RPC_CHECK.startsWith(': "${SEPOLIA_RPC:?')).toBe(true);
    expect(done.independentCheck).not.toHaveProperty("subWorkers");
    // This service prints no RPC URL of its own (the one it uses is a guarded secret).
    expect(JSON.stringify(done)).not.toContain("publicnode");

    // Without JavaScript: the note with its label, the amounts in both forms, the commands and the scope sentence.
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain(`What runs this worker (the operator&#39;s statement):</strong> ${NOTE} <em>Declared by the operator (SubEtha), as configured when this hire started. Not verified by the requester`);
    expect(html).toContain("11000 smallest units (0.011 test USDC)");
    expect(html).toContain("Check the signatures yourself (cast and jq):</strong> <pre>curl -s https://demo.example.org/api/hire/");
    expect(html).toContain("<pre>: &quot;${SEPOLIA_RPC:?set SEPOLIA_RPC to a Sepolia JSON-RPC URL first");
    expect(html).toContain("What you can check from this page:</strong> What an outsider can check from this page alone");
    // The page has the paragraph the script fills with the declared notes, and the script writes it as text.
    expect(html).toContain('<span id="worker-kinds">');
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).toContain('$("worker-kinds").textContent');
    expect(script).toContain("resolution.operatorNote");

    // The note is the hire's own (its job note): a service restarted with another note, or none, does not relabel it.
    clock.ms += 60_000;
    for (const later of [newDesk({ workerNotes: { [NAME]: "something else" } }), newDesk()]) {
      expect((later.view(id) as any).hire.worker.operatorNote.text).toBe(NOTE);
    }
    // A name that is not operated by SubEtha gets no note, whatever the configuration says.
    const second = newDesk({ operatedNames: [], workerNotes: { [NAME]: NOTE } });
    expect(((await second.info()) as any).operatorNotes.notes).toEqual([]);
  });

  it("the guides tell an assistant how to drive /hire with curl when it is on", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk();
    await boot(desk);
    const text = await (await get("/llms.txt")).text();
    expect(text).toContain("/api/hire/resolve -H 'content-type: application/json' -d '{\"name\":\"research.subetha-agents.eth\"}'");
    expect(text).toContain("/api/hire -H 'content-type: application/json'");
    expect(text).toContain("not_sponsored");
    expect(text).toContain("plaintext");
    const doc = (await (await get("/api")).json()) as any;
    expect(doc.hireByEnsName).toMatchObject({ page: "/hire", defaultName: NAME });
    expect(await (await get("/")).text()).toContain('href="/hire"');
    // The guide without a configured /hire is unchanged.
    expect(llmsTxt(testConfig(root))).not.toContain("/hire");
  });

  it("untrusted text loses control and bidirectional-formatting characters and is cut", () => {
    expect(untrustedText(`a${BIDI}b\u0000c\nd`, 100)).toBe("abcd");
    expect(untrustedText(`a${BIDI}b\nd`, 100, true)).toBe("ab\nd");
    expect(untrustedText("x".repeat(10), 4)).toBe("xxxx…");
    expect(untrustedText(42, 4)).toBe("");
    // Rendering an arbitrary view never emits a tag from its values.
    const html = hireNoscript({ id: "<x>", state: "<y>", name: "<b>n</b>", hire: { worker: { records: { address: "<a>", "agent-context": { text: "<script>" } }, block: { number: "<1>", hash: "<h>" }, links: { ensApp: "javascript:alert(1)", address: "https://evil.example/" } }, answer: { present: true, text: "<i>t</i>", signature: { valid: false, reason: "<r>" } } } });
    expect(html).not.toMatch(/<(script|b|i|a |x|y)[ >]/);
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("evil.example");
  });
});

describe("/hire after the blind judge test: recent hires, watch links, signed texts, independent checks", () => {
  it("GET /api/hires lists hires newest first with public fields only; a refused start (busy, rate limited) points to a live hire to watch, in JSON and on the page", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk({ hires: { perIpPerHour: 2, perIpPerDay: 2, globalPerHour: 10 } });
    await boot(desk);
    expect(await (await get("/api/hires")).json()).toMatchObject({ hires: [] });
    const first = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    // While it runs: listed as running, and a second start is told to watch it.
    const busy = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(busy.status).toBe(503);
    const busyBody = (await busy.json()) as any;
    expect(busyBody).toMatchObject({ error: "hire_busy", watch: { id: first.id, state: "running", links: { page: `/hire/${first.id}` } } });
    expect(busyBody.detail).toContain(`/hire/${first.id}`);
    await desk.idle();
    clock.ms += 1_000;
    const second = (await (await post("/api/hire", { name: NAME, apis: ["eth-other"] })).json()) as { id: string };
    await desk.idle();

    const listed = (await (await get("/api/hires")).json()) as any;
    expect(listed.hires.map((entry: { id: string }) => entry.id)).toEqual([second.id, first.id]);
    for (const entry of listed.hires) expect(Object.keys(entry).sort()).toEqual(["apis", "createdAt", "id", "links", "name", "result", "state"]);
    expect(listed.hires[0]).toMatchObject({ name: NAME, apis: ["eth-other"], state: "done", result: { verifiedCalls: 1, paidCalls: 1, answerSigned: true, interrupted: false }, links: { page: `/hire/${second.id}`, api: `/api/hire/${second.id}` } });
    // Nothing of the files: no data directory, no requester home, no ledger text.
    const raw = JSON.stringify(listed);
    expect(raw).not.toContain(root);
    expect(raw).not.toContain("requester-home");

    // The third start from the same address is rate limited and pointed at the latest hire.
    clock.ms += 1_000;
    const limited = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(limited.status).toBe(429);
    const limitedBody = (await limited.json()) as any;
    expect(limitedBody).toMatchObject({ error: "rate_limited_address", watch: { id: second.id, state: "done", links: { page: `/hire/${second.id}` } } });
    expect(limitedBody.detail).toContain("watch the last live hire");
    expect(limitedBody.detail).toContain("shared network");

    // /hire without JavaScript lists them too, as links to this site's own pages only.
    const html = await (await get("/hire")).text();
    expect(html).toContain(`<a href="/hire/${second.id}">${NAME}</a>`);
    expect(html).toContain("Recent live hires");
    // The page script links only to this site's hire pages and writes no HTML.
    const script = readFileSync(path.join(publicDir, "hire.js"), "utf8");
    expect(script).toContain("var HIRE_PAGE = /^\\/hire\\/[0-9a-f]{24}$/;");
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  it("each hire carries the exact texts the worker signed, the raw signatures and the expected signer; anyone recovers the signer from them", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk();
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    const signed = done.hire.signedTexts;
    expect(signed).toMatchObject({ signer: worker.signer.address, ensName: NAME, ensBlock: "7000000", acceptance: { validByRequester: true }, answer: { validByRequester: true } });
    expect(signed.acceptance.text.startsWith("SubEtha Proof of Call - task acceptance v1\n")).toBe(true);
    expect(signed.acceptance.text).toContain(`ens name: ${NAME}`);
    expect(signed.answer.text.startsWith("SubEtha Proof of Call - task answer v1\n")).toBe(true);
    expect(signed.answer.text).toContain(`answer sha256: ${signed.answer.answerSha256}`);
    // Independent recovery with nothing but the published values.
    expect(await recoverMessageAddress({ message: signed.acceptance.text, signature: signed.acceptance.signature })).toBe(worker.signer.address);
    expect(await recoverMessageAddress({ message: signed.answer.text, signature: signed.answer.signature })).toBe(worker.signer.address);
    // The answer digest is of the worker's exact answer.
    const exact = readJson(path.join(root, "hire", id, "main", `task-${id}`, "requester-home", "worker-answer.json"), 64 * 1024) as { answer: string };
    expect(signed.answer.answerSha256).toBe(createHash("sha256").update(exact.answer, "utf8").digest("hex"));
    // Copyable commands, filled in with this hire's address and the name.
    expect(done.independentCheck.cast[0]).toBe(`curl -s https://demo.example.org/api/hire/${id} > hire.json`);
    expect(done.independentCheck.cast[1]).toContain("cast wallet verify --address");
    expect(done.independentCheck.viem).toContain("recoverMessageAddress");
    expect(done.independentCheck.ens.cast.address).toContain('"resolve(bytes,bytes)(bytes,address)" 0x0872657365617263680e737562657468612d6167656e74730365746800');
    expect(done.independentCheck.ens.note).toContain("PermissionedResolver");
    // No RPC URL is ever printed (the one this service uses is a secret-guarded value): the reader brings their own.
    expect(JSON.stringify(done.independentCheck)).toContain("$SEPOLIA_RPC");
    // Without JavaScript: the texts, escaped, in <pre>.
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain("<pre>SubEtha Proof of Call - task acceptance v1\n");
    expect(html).toContain(`expected signer <code>${worker.signer.address}</code>`);
  });

  it("the guides carry /api/hires and the independent-check one-liners (signatures with cast, the address record through the Universal Resolver)", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    desk = newDesk();
    await boot(desk);
    const text = await (await get("/llms.txt")).text();
    expect(text).toContain("/api/hires");
    expect(text).toContain(`cast wallet verify --address "$(jq -r '.hire.signedTexts.signer' hire.json)"`);
    expect(text).toContain("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe");
    expect(text).toContain("reverts");
    // The ENS one-liner is preceded by the line that stops with a plain message when SEPOLIA_RPC is not set.
    expect(text).toContain(`  ${SEPOLIA_RPC_CHECK}\n  cast abi-decode "f()(address)"`);
    // The badge rule: a short lead sentence, then numbered points; and what an outsider can and cannot check.
    expect(text).toContain("VERIFIED: the hire ended done, at least one call was reserved, every reserved call of the worker and its");
    expect(text).toContain("1. Ending.");
    expect(text).toContain("4. Verification.");
    expect(text).toContain("What stays the requester's word");
    expect(text).toContain('"hire.summary.wholeHire" is null in a plain hire');
    expect(text).toContain("40000 smallest units = 0.04 test USDC per hire");
    // No directory configured: not mentioned.
    expect(text).not.toContain("/api/hire/directory");
    expect(await (await get("/api/hire/directory")).json()).toMatchObject({ enabled: false });
    const doc = (await (await get("/api")).json()) as any;
    expect(doc.hireByEnsName.endpoints.map((entry: { path: string }) => entry.path)).toContain("/api/hires");
    expect(doc.hireByEnsName.readEnsYourself.cast).toContain("cast namehash research.subetha-agents.eth");
  });

  it("a little room per address by default (3 an hour, 6 a day); the global hourly limit is unchanged", () => {
    const config = hireConfigOf({ HIRE_ENABLED: "1", HIRE_DEFAULT_NAME: NAME, WITNESS_ORIGIN: "https://witness.example.org" }, { publicOrigin: "https://demo.example.org", trust: "mozilla" })!;
    expect(config.hires).toEqual({ perIpPerHour: 3, perIpPerDay: 6, globalPerHour: 10 });
  });

  it("a refusal by the service's shared limits (admission gate) points to a live hire too", async () => {
    const worker = hostWorker("a", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker));
    let refuse = false;
    const gate: HireGate = { admitTask: (address, id, cap) => (refuse ? { ok: false, status: 429, error: "rate_limited_address", detail: "Too many runs from this address." } : live.admitTask(address, id, cap)), settleTask: (id, spent, payment) => live.settleTask(id, spent, payment), unresolvedTasks: () => live.unresolvedTasks(), paidGate: () => live.paidGate() };
    desk = newDesk({}, gate);
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    refuse = true;
    const refused = await post("/api/hire", { name: NAME, apis: ["eth-price"] });
    expect(refused.status).toBe(429);
    const body = (await refused.json()) as any;
    expect(body).toMatchObject({ error: "rate_limited_address", watch: { id, links: { page: `/hire/${id}` } } });
    expect(body.detail).toContain(`watch the last live hire: /hire/${id}`);
  });

  it("dollar sequences in records and signed texts reach the no-JavaScript page unchanged (no replacement patterns)", async () => {
    const worker = hostWorker("d$$x", NAME, "scripted");
    snapshots.set(NAME, snapshotOf(NAME, worker, { agentContext: "ctx $& $` $' $$ end" }));
    desk = newDesk();
    await boot(desk);
    const { id } = (await (await post("/api/hire", { name: NAME, apis: ["eth-price"] })).json()) as { id: string };
    await desk.idle();
    const done = (await (await get(`/api/hire/${id}`)).json()) as any;
    expect(done.hire.signedTexts.acceptance.text).toContain("/d$$x/mcp");
    const html = await (await get(`/hire/${id}`)).text();
    expect(html).toContain("ctx $&amp; $` $&#39; $$ end");
    expect(html).toContain("/d$$x/mcp");
    expect(html).toContain(done.hire.signedTexts.acceptance.text.split("\n").find((line: string) => line.startsWith("endpoint: ")));
    expect(html.match(/<!doctype html>/gi)).toHaveLength(1);
  });

  it("the answer text is offered only when it can be rebuilt from the stored transcript texts, as the requester did", () => {
    const record = (supplied: unknown[]) => ({ version: HIRE_RECORD_VERSION, taskId: "task-x", worker: { kind: "ens", ensName: NAME, chainId: 11155111, address: "0x3b206324A6237Ed7Dc5CA6F6694Bc7f895c49Bb3", blockNumber: "1", blockHash: `0x${"ab".repeat(32)}`, agentContext: "c", endpoints: { mcp: "https://w.example/mcp" }, pinnedAddress: "1.2.3.4" }, acceptance: { text: "SubEtha Proof of Call - task acceptance v1\ntask: task-x", signature: `0x${"1".repeat(130)}`, valid: true }, seqs: [], supplied, result: { answerSha256: "a".repeat(64), claimsSha256: "b".repeat(64), signature: `0x${"2".repeat(130)}`, valid: true } }) as never;
    const answer = { taskId: "task-x", answer: "an answer", claims: [] };
    const ok = signedTextsOf(record([{ seq: 1, outcome: "verified", callNumber: 1, text: "body", textSha256: createHash("sha256").update("body").digest("hex") }]), answer).signedTexts as any;
    expect(ok.answer.text.startsWith("SubEtha Proof of Call - task answer v1\n")).toBe(true);
    for (const supplied of [[{ seq: 1, outcome: "verified", callNumber: 1, textSha256: "c".repeat(64) }], [{ seq: 1, outcome: "verified", callNumber: 1, text: "body", textSha256: "d".repeat(64) }]]) {
      const missing = signedTextsOf(record(supplied), answer).signedTexts as any;
      expect(missing.answer.text).toBeNull();
      expect(missing.answer.detail).toContain("could not be rebuilt");
      expect(missing.acceptance.text).toContain("task: task-x");
    }
  });

  it("the signed-text rows of the no-JavaScript view escape everything", () => {
    const html = hireNoscript({ id: "0123456789abcdef01234567", state: "done", hire: { signedTexts: { signer: "<s>", acceptance: { text: "</pre><script>alert(1)</script>", signature: "<sig>" } } } });
    expect(html).toContain("&lt;/pre&gt;&lt;script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<s>");
  });
});

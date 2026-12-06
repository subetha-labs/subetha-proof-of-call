/**
 * WE1 — worker-executor mode end to end on doubles (specs/worker-executor-tasks.md, WE1; design 13).
 *
 * Composition (`worker-executor-harness.ts`): the real requester hire (`hireEns` → `hireWorker` → `planCall` /
 * `verifyCall`, WR3's factory and MCP adapter, `WorkerExecutorTransport`, `httpGrantWitnessAccess`), the REAL worker
 * service (`WorkerService`, `WorkerExecutor`, the stores) behind its MCP listener over TLS, the REAL runner with a fake
 * `delivery` (WK3's stand-in around the committed `fake-executor.mjs`) and the real attach client, the REAL witness
 * gateway (grant routes, grantee front, session front, witness executor), the Verifier double, and the Router and lab
 * doubles. One virtual clock. Counters outside the code under test (the harness's header lists them).
 *
 * Covered here: the whole call verified and attributed (WA-2, WA-4), with retention on all three parties; the
 * statement-missing case end to end (verified, not attributed); a foreign bundle (not verified, never attributed);
 * WET-2's "a grantee cannot read"; the end-to-end parts of WET-3 (one claim per purchase, the uniform 404) and WET-5
 * (the published limit is the enforced one); WET-15's session view of a grantee-attached purchase read on the old path
 * by the requester-executor reader; the stages and the pause file at the witness (WA-6, WET-6 witness side) through
 * the toolkit — refused before anything is resolved, committed or spent — and the description withdrawn between the
 * hire and its call (WET-13); WT1's review SHOULD (a reconstruction after the configured mode changed; a resumed
 * requester-executor hire chosen per hire under a worker-executor configuration); and the listening `main.ts` worker
 * service as its own process, with the grantee attach over TLS to the real witness front (WK3's carry-over).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { readHire } from "../../agents/requester/src/hire.js";
import {
  encodeGranteeRequest,
  finalOrderBytes,
  GRANT_NOT_REGISTERED_BODY,
  GRANT_PATH,
  GRANT_UPGRADE_TOKEN,
  GRANT_VERSION,
  grantBody,
  GRANTEE_REQUEST_VERSION,
  granteeSessionText,
  grantSessionPath,
  grantText,
  grantViewPath,
  HEADER_GRANT_SESSION_REQUEST,
  parseGrantView,
  parseVerifierSessionView,
  sha256Hex,
  type FinalOrder,
  type PurchaseFacts,
} from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { DELIVERY_SHA256_PINS } from "../../packages/toolkit/src/pins.js";
import { platformRefusal } from "../../packages/toolkit/src/delivery.js";
import { CANARY } from "../fakes.js";
import {
  ACCESS,
  API,
  CREDENTIAL,
  holdsMarker,
  INSTRUCTION,
  makeWorkerStandIn,
  markerFiles,
  NAME,
  namedPlaintextFiles,
  pause,
  processesUnder,
  processWorkerSeam,
  refusingTransport,
  relativeTo,
  plaintextViolations,
  REPO,
  RESPONSE,
  spawnWorkerMain,
  startWeWorld,
  toolkitBench,
  useRealClock,
  waitFor,
  type WeWorld,
  type WorkerProcess,
} from "./worker-executor-harness.js";
import { hireEns } from "../../agents/requester/src/hire-ens.js";
import { workerExecutorHireDeps } from "../../agents/requester/src/hire-transport.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
});

async function world(options: Parameters<typeof startWeWorld>[0] = {}): Promise<WeWorld> {
  const w = await startWeWorld(options);
  cleanups.push(() => w.close());
  return w;
}

const callDir = (w: WeWorld, n = 1, home = w.home): string => path.join(home, "calls", String(n));
const verdictOf = (w: WeWorld, n = 1, home = w.home): Record<string, unknown> | undefined => readJson(path.join(callDir(w, n, home), "verdict.json")) as Record<string, unknown> | undefined;
const verdictLines = (w: WeWorld, home = w.home) => w.ledger(home).filter((line) => line.type === "call_verdict");
const tools = (w: WeWorld, tool: string): number => w.worker!.calls.filter((call) => call.tool === tool).length;
const credentials = { "x-router-principal": ACCESS.principalId, authorization: `Bearer ${ACCESS.token}`, "x-router-owner-key": CANARY.ownerKey };

/** One request of the TEST's, as exact bytes, to the witness listener; resolves the complete answer as received. */
function rawExchange(port: number, bytes: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(buffer);
    };
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = buffer.subarray(0, end).toString("latin1");
      if (head.startsWith("HTTP/1.1 101")) return finish();
      const length = /\r\ncontent-length:\s*([0-9]+)/i.exec(head);
      if (length !== null && buffer.length - end - 4 >= Number(length[1])) finish();
    });
    socket.on("error", (error) => (done ? undefined : reject(error)));
    socket.on("close", finish);
    socket.once("connect", () => socket.write(bytes));
  });
}

const statusOf = (answer: Buffer): number => Number(answer.toString("latin1").split(" ")[1]);
const bodyOf = (answer: Buffer): string => answer.subarray(answer.indexOf("\r\n\r\n") + 4).toString("utf8");

/** A grantee attach request (text 7.6) for `paymentId` under the grant digest, signed by `sign`. */
async function granteeAttachBytes(w: WeWorld, paymentId: string, grantSha256: string, sign: (text: string) => Promise<string>, nonce = randomBytes(16).toString("hex")): Promise<string> {
  const fields = { witnessOrigin: w.origin, paymentId, grantSha256, nonce, expiresAtMs: w.r.now() + 30_000 };
  const header = encodeGranteeRequest({ version: GRANTEE_REQUEST_VERSION, paymentId, grantSha256, nonce, expiresAtMs: fields.expiresAtMs, granteeSignature: await sign(granteeSessionText(fields)) });
  const host = new URL(w.origin).host;
  return [`GET ${grantSessionPath(paymentId)} HTTP/1.1`, `host: ${host}`, "connection: Upgrade", `upgrade: ${GRANT_UPGRADE_TOKEN}`, `${HEADER_GRANT_SESSION_REQUEST}: ${header}`, "", ""].join("\r\n");
}

/** The world's plaintext and retention after a call (the kill test's rule, for a run without a kill). */
async function retained(w: WeWorld): Promise<void> {
  const marker = w.worker!.standIn.marker;
  // The world's whole root, the fixtures excluded by exact path (the harness's rule).
  expect(plaintextViolations(w)).toEqual([]);
  for (const file of markerFiles([w.root], [CREDENTIAL, RESPONSE]).filter((entry) => entry !== w.worker!.standIn.controlFile)) expect(file.startsWith(`${w.home}${path.sep}`)).toBe(true);
  expect(readdirSync(w.worker!.runDir)).toEqual([]);
  expect(namedPlaintextFiles([w.worker!.runDir, w.worker!.executionDir, w.worker!.dataDir])).toEqual([]);
  expect(markerFiles([w.worker!.executionDir, w.worker!.runDir, w.worker!.dataDir, w.dataDir, w.runDir], [RESPONSE, CREDENTIAL, marker])).toEqual([]);
  expect(w.logs.filter((line) => holdsMarker(line, [marker, CREDENTIAL, RESPONSE]))).toEqual([]);
  expect(w.worker!.logs.filter((line) => holdsMarker(line, [marker, CREDENTIAL, RESPONSE]))).toEqual([]);
  await waitFor(() => processesUnder(w.root).length === 0, "no process of the call under the world's root", 30_000);
}

// ---------------------------------------------------------------------------------------------------------------

describe("WA-2, WA-4: one hire in worker-executor mode through the real requester, worker service, runner and witness", () => {
  it("ends verified and attributed: one purchase, one grant, one grantee attach, one session, one proof; nothing of the other paths; retention on all three parties", async () => {
    const w = await world();
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });

    // The requester: one call, verified and attributed from the saved files; the ledger agrees.
    expect(verdictOf(w)).toMatchObject({ verified: true, unverifiedReason: null, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } });
    expect(verdictLines(w)).toHaveLength(1);
    expect(verdictLines(w)[0]).toMatchObject({ verified: true, attributed: true });
    expect(readHire(w.home)?.acceptance?.valid).toBe(true);
    // Money and the three parties (counters outside the code under test).
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(w.purchased).toEqual(["pay-1"]);
    expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
    expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: true }]);
    expect(w.payerAttaches).toEqual([]);
    expect(w.counts).toMatchObject({ register: 1, grantee_attach: 1, session_attach: 0, execution: 0, slot: 0 });
    expect(w.verifier.accepts).toBe(1);
    expect(w.dials).toEqual([w.verifier.address]);
    // WET-20, destroy-on-end on the grant stream path: the binary ended the stream, the front ended the Verifier's
    // leg, the record is closed with the bytes forwarded each way.
    await waitFor(() => w.verifier.open === 0, "the Verifier's connection closed");
    expect(w.record("pay-1")).toMatchObject({ state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: w.verifier.bytesToVerifier, fromVerifier: w.verifier.bytesFromVerifier } });
    expect({ reserve: tools(w, "reserve_execution"), execute: tools(w, "execute_call") }).toEqual({ reserve: 1, execute: 1 });
    expect(w.worker!.attaches).toEqual([{ paymentId: "pay-1", result: "ok" }]);
    expect(w.worker!.supervisors.map((entry) => entry.command)).toEqual(["executor-session", "executor-prove"]);
    expect(w.worker!.standIn.starts("executor-session")).toHaveLength(1);
    expect(w.worker!.standIn.starts("executor-prove")).toHaveLength(1);
    // The witness's own record: the purchase claimed on the grantee path by the worker's key, and the grant view says so.
    const record = w.record("pay-1");
    expect(record).toMatchObject({ path: "grantee", attachedBy: w.worker!.address, grantSha256: w.grants.read("pay-1")?.grantSha256 });
    const view = await w.http("GET", grantViewPath("pay-1"), credentials);
    expect(view.status).toBe(200);
    const parsed = parseGrantView(view.body);
    expect(parsed.ok && parsed.value).toMatchObject({ status: "claimed", grantee: w.worker!.address, claim: { path: "grantee", attachedBy: w.worker!.address } });

    // WET-20 (supervisor row, from the worker's executor): the binary got exactly the supervisor's environment, no core
    // dumps, and its output (which carries the marker) reached no log.
    const dumps = w.worker!.standIn.envDumps();
    expect(dumps.map((dump) => dump.command)).toEqual(["executor-session", "executor-prove"]);
    for (const dump of dumps) {
      // macOS adds `__CF_USER_TEXT_ENCODING` to every process it starts (as C1's own tests note).
      expect(Object.keys(dump.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort()).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
      expect(dump.coreLimit).toBe("0");
    }

    // WET-15: the session view of this grantee-attached purchase, read on the OLD path with the owner's credentials,
    // parses with the requester-executor reader.
    const sessionView = await w.http("GET", `/v1/verifier-sessions/pay-1`, credentials);
    expect(sessionView.status).toBe(200);
    expect(parseVerifierSessionView(sessionView.body).ok).toBe(true);

    // WET-3: the witness's own executor and prover were never started on the grantee path (its binary's counter).
    expect(existsSync(path.join(w.root, "witness-fake-counter.txt"))).toBe(false);

    // The worker's retention by its own rules (design 7.1, WORKER_EXECUTOR_BOUNDS_V1): one record, terminal, cleanup
    // done (immediately); the bundle kept (byte for byte what the requester stored) and the statement kept with the
    // record; the record STORES the deadlines — ten minutes (bundle) and one day (record) after the task's deadline.
    // The deletion at those deadlines is not shown here (WK1 / WK3 test it with a fake clock).
    const records = w.worker!.executionStore.list();
    expect(records.quarantine).toEqual([]);
    expect(records.records).toHaveLength(1);
    const kept = records.records[0]!;
    expect(kept).toMatchObject({ state: "bundle_ready", cleanup: "done", bundleRetainUntilMs: kept.taskDeadlineAtMs + 600_000, recordRetainUntilMs: kept.taskDeadlineAtMs + 86_400_000 });
    expect(kept.statement?.signer).toBe(w.worker!.address);
    expect(w.worker!.executionStore.readBundle(kept.taskId, kept.seq)?.equals(readFileSync(path.join(callDir(w), "bundle.json")))).toBe(true);
    expect(w.worker!.executionStore.slotHolder()).toBeUndefined();

    await retained(w);
  }, 120_000);

  it("statement missing (design 10 row 8): the bundle is accepted, the call ends verified and NOT attributed (statement_missing)", async () => {
    const w = await world();
    // A worker that returns the bundle without its statement: every state answer loses its `statement` member.
    w.worker!.stateFilter = (answer) => {
      if (typeof answer !== "object" || answer === null) return answer;
      const { statement: _statement, ...rest } = answer as Record<string, unknown>;
      return rest;
    };
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: true, attribution: { attributed: false, grant: true, sessionRecord: true, statement: false } });
    expect(readJson(path.join(callDir(w), "execution.json"))).toMatchObject({ statementRejected: "statement_missing" });
    expect((readJson(path.join(callDir(w), "execution.json")) as Record<string, unknown>)["statement"]).toBeUndefined();
    expect(verdictLines(w)[0]).toMatchObject({ verified: true, attributed: false });
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    await retained(w);
  }, 120_000);

  it("a bundle the Router does not attest for this purchase (design 10 row 8, a foreign bundle): not verified, and never attributed", async () => {
    const w = await world();
    w.r.router.attestBundleOverride = "00".repeat(32);
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(verdictLines(w)[0]).toMatchObject({ verified: false, attributed: false });
    // The whole evidence of the worker's side is there; it is the verification that failed.
    expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: true }]);
    expect(w.r.router.counts).toMatchObject({ purchase: 1 });
    await retained(w);
  }, 120_000);
});

describe("WET-2, WET-3 end to end: after a worker-executor call, at the real witness", () => {
  it("a grantee cannot read: the grant view and the session view refuse a request without Router credentials, and one with the grantee's signature in their place", async () => {
    const w = await world();
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    const grantSha256 = w.grants.read("pay-1")!.grantSha256;
    const signed = (await granteeAttachBytes(w, "pay-1", grantSha256, (text) => w.worker!.signer.signText(text))).split("\r\n").find((line) => line.startsWith(HEADER_GRANT_SESSION_REQUEST))!;
    const granteeHeader = { [HEADER_GRANT_SESSION_REQUEST]: signed.slice(signed.indexOf(":") + 1).trim() };
    for (const target of [grantViewPath("pay-1"), "/v1/verifier-sessions/pay-1"]) {
      const none = await w.http("GET", target, {});
      const grantee = await w.http("GET", target, granteeHeader);
      expect([none.status, grantee.status]).toEqual([401, 401]);
      // Nothing of the purchase in either answer.
      expect(holdsMarker(none.raw, [w.worker!.address, grantSha256, "claimed"])).toBe(false);
      expect(holdsMarker(grantee.raw, [w.worker!.address, grantSha256, "claimed"])).toBe(false);
    }
  }, 120_000);

  it("one claim per purchase: a second grantee attach, a payer attach and a witness execution after the claim are refused; another key and an unknown purchase get the same 404, byte for byte; nothing more reaches the Verifier", async () => {
    const w = await world();
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    const grantSha256 = w.grants.read("pay-1")!.grantSha256;
    const accepts = w.verifier.accepts;
    const factsReads = w.facts.reads;

    // The registered grantee again: a state-dependent refusal (authenticated), never a 101.
    const again = await rawExchange(w.backendPort, await granteeAttachBytes(w, "pay-1", grantSha256, (text) => w.worker!.signer.signText(text)));
    expect(statusOf(again)).not.toBe(101);
    expect(statusOf(again)).toBeGreaterThanOrEqual(400);
    expect(JSON.parse(bodyOf(again))).toEqual({ error: expect.any(String) as unknown as string });

    // Indistinguishability: another key with the right digest, and the worker's key for an unknown purchase.
    const stranger = privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`);
    const readsBefore = w.facts.reads;
    const otherKey = await rawExchange(w.backendPort, await granteeAttachBytes(w, "pay-1", grantSha256, (text) => stranger.signMessage({ message: text }), "a".repeat(32)));
    const unknown = await rawExchange(w.backendPort, await granteeAttachBytes(w, "pay-unknown", grantSha256, (text) => w.worker!.signer.signText(text), "a".repeat(32)));
    expect(statusOf(otherKey)).toBe(404);
    expect(bodyOf(otherKey)).toBe(GRANT_NOT_REGISTERED_BODY);
    expect(otherKey.equals(unknown)).toBe(true);
    // Neither refusal read anything of the Router.
    expect(w.facts.reads).toBe(readsBefore);

    // The payer's own attach (the requester-executor path) after the grantee's claim.
    const payer = privateKeyToAccount(w.r.fundingKey);
    const call = JSON.parse(readFileSync(path.join(callDir(w), "call.json"), "utf8")) as Record<string, string>;
    const { sessionRequestText, SESSION_REQUEST_VERSION, attachRequestHeaders, SESSION_UPGRADE_TOKEN, executionRequestText } = await import("../../packages/protocol/src/index.js");
    const request = { paymentId: "pay-1", orderId: call["orderId"]!, intentSha256: call["intentSha256"]!, finalOrderSha256: call["finalOrderSha256"]!, nonce: "e".repeat(32), expiresAtMs: w.r.now() + 60_000 };
    const fields = { witnessOrigin: w.origin, ...request };
    const headers = attachRequestHeaders({ principalId: ACCESS.principalId, token: ACCESS.token, ownerKey: CANARY.ownerKey }, { version: SESSION_REQUEST_VERSION, ...request, payerSignature: await payer.signMessage({ message: sessionRequestText(fields) }) });
    const host = new URL(w.origin).host;
    // (`attachRequestHeaders` carries the upgrade headers itself.)
    expect(headers).toMatchObject({ upgrade: SESSION_UPGRADE_TOKEN });
    const payerAttach = await rawExchange(w.backendPort, [`GET /v1/verifier-sessions/pay-1 HTTP/1.1`, `host: ${host}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), "", ""].join("\r\n"));
    expect(statusOf(payerAttach)).toBe(409);
    expect(JSON.parse(bodyOf(payerAttach))).toMatchObject({ error: "session_exists" });

    // A witness execution of the same purchase.
    const execFields = { witnessOrigin: w.origin, paymentId: "pay-1", orderId: fields.orderId, intentSha256: fields.intentSha256, finalOrderSha256: fields.finalOrderSha256, idempotencyKey: "d".repeat(32), expiresAtMs: w.r.now() + 60_000 };
    const body = JSON.stringify({ version: "subetha-exec-request-v1", ...execFields, payerSignature: await payer.signMessage({ message: executionRequestText(execFields) }) });
    const execution = await w.http("POST", "/v1/executions", { ...credentials, "content-type": "application/json" }, body);
    expect(execution.status).toBeGreaterThanOrEqual(400);
    expect(w.verifier.accepts).toBe(accepts);
    expect(w.dials).toHaveLength(1);
    expect(w.facts.reads).toBeGreaterThanOrEqual(factsReads);
    expect(w.granteeAttaches.filter((entry) => entry.ok)).toHaveLength(1);
  }, 120_000);
});

describe("WET-5 end to end: the published registration limit is the enforced one", () => {
  it("the description's openRegistrations.perPayer is where the next registration of this payer is refused; unauthenticated requests naming the payer charge nothing of it", async () => {
    const w = await world({ worker: false });
    const described = await w.http("GET", "/v1/witness", {});
    const limit = (described.body as { verifierGrants: { openRegistrations: { perPayer: number } } }).verifierGrants.openRegistrations.perPayer;
    expect(limit).toBeGreaterThan(0);
    const payer = privateKeyToAccount(w.r.fundingKey);
    const grantee = privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`).address;
    // Purchases of this payer, as the Router knows them (each its own grantee key: only the payer's limit is reached).
    const register = async (index: number, withCredentials: boolean): Promise<number> => {
      const paymentId = `pay-limit-${index}`;
      const orderId = `${"0".repeat(32)}${randomBytes(16).toString("hex")}`;
      const order: FinalOrder = { order_id: orderId, payer_pk: { x: "11".repeat(32), y: "22".repeat(32) }, curve: "grumpkin", target: { host: "api.example.com", port: 443, path: "/v1/price" }, request: { framing: "phase5-get-public-v1", method: "GET", content_type: "", body_len: 0, body_commitment_hex: "", executor_header: "", max_executor_value_len: 0, payment_header: { name: "PAYMENT-SIGNATURE", value: `hdr-${index}` } } };
      const bytes = finalOrderBytes(order);
      const facts: PurchaseFacts = { paymentId, status: "awaiting_session", orderId, intentSha256: sha256Hex(randomBytes(32)), headerSha256: sha256Hex(`hdr-${index}`), finalOrderB64: bytes.toString("base64"), target: { host: "api.example.com", port: 443, path: "/v1/price", method: "GET" }, tlsMode: "proxy", verifierAddress: w.verifier.address, payer: w.r.payer, profileId: "priv-a-x402-get", requestId: `req-${index}`, deadlines: { credentialExpiresAt: w.r.now() + 600_000, sessionBy: w.r.now() + 600_000 } };
      w.facts.purchases.set(paymentId, { facts, owner: { principalId: ACCESS.principalId, token: ACCESS.token, ownerKey: CANARY.ownerKey } });
      const key = index === 0 ? grantee : privateKeyToAccount(`0x${randomBytes(32).toString("hex")}`).address;
      const text = { witnessOrigin: w.origin, paymentId, orderId, intentSha256: facts.intentSha256, finalOrderSha256: sha256Hex(bytes), grantee: key, nonce: randomBytes(16).toString("hex"), expiresAtMs: w.r.now() + 60_000 };
      const grant = { version: GRANT_VERSION, paymentId, orderId, intentSha256: text.intentSha256, finalOrderSha256: text.finalOrderSha256, grantee: key, nonce: text.nonce, expiresAtMs: text.expiresAtMs, payerSignature: await payer.signMessage({ message: grantText(text) }) };
      const answer = await w.http("POST", GRANT_PATH, { ...(withCredentials ? credentials : {}), "content-type": "application/json" }, grantBody(grant as Parameters<typeof grantBody>[0]));
      return answer.status;
    };
    // Unauthenticated registrations naming this payer's purchases: refused, and they charge nothing of the payer.
    for (let index = 100; index < 103; index += 1) expect(await register(index, false)).toBe(401);
    const statuses: number[] = [];
    for (let index = 0; index <= limit; index += 1) statuses.push(await register(index, true));
    expect(statuses).toEqual([...Array.from({ length: limit }, () => 201), 429]);
    expect(w.registrations.filter((entry) => entry.status === 201)).toHaveLength(limit);
  }, 60_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Stages and pause at the witness, through the toolkit (WA-6, WET-6 witness side, WET-13)
// ---------------------------------------------------------------------------------------------------------------

const TERMS = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "12000", maxCalls: 1, expiresInMinutes: 15 };
const supported = platformRefusal() === undefined;

describe("the witness does not offer the mode: a worker-executor configuration is refused before anything is resolved, committed or spent", () => {
  const variants: readonly { readonly name: string; readonly options: Parameters<typeof startWeWorld>[0]; readonly pauseFile?: "withdraw" | "pause" }[] = [
    { name: "stage 0 (mode off)", options: { workerStage: "off" } },
    { name: "restricted, this payer not listed", options: { workerStage: "restricted", payers: [privateKeyToAccount(`0x${"1".repeat(64)}`).address] } },
    { name: "restricted, the pause file says withdraw", options: { workerStage: "restricted" }, pauseFile: "withdraw" },
    { name: "restricted, the pause file says pause", options: { workerStage: "restricted" }, pauseFile: "pause" },
  ];
  for (const variant of variants) {
    it.skipIf(!supported)(`${variant.name}: hire_worker refused mode_unavailable; no resolution, no task at the worker, no quote, no grant`, async () => {
      const w = await world({ ...variant.options, pinnedAs: DELIVERY_SHA256_PINS[0]! });
      if (variant.pauseFile !== undefined) w.setPause(variant.pauseFile);
      const bench = await toolkitBench(w);
      await bench.writeConfig("worker-executor", true);
      const toolkit = await bench.start();
      cleanups.push(() => toolkit.stop());
      const mandateId = String((await toolkit.call("create_mandate", TERMS)).body["mandateId"]);
      const hired = await toolkit.call("hire_worker", { mandateId, task: INSTRUCTION, worker: { kind: "ens", name: NAME } });
      expect(hired.isError).toBe(true);
      expect(JSON.stringify(hired.body)).toContain("mode_unavailable");
      expect(bench.resolutions()).toBe(0);
      expect(w.worker!.taskStore.all()).toEqual([]);
      expect(w.r.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
      expect(w.registrations).toEqual([]);
      expect(w.worker!.calls).toEqual([]);
      // No task directory (the budget's own file is there from the start; so is the data directory's lock, which is a
      // directory since the crash-recovery change and is not a task).
      const tasks = path.join(bench.dataDir, "tasks");
      expect(existsSync(tasks) ? readdirSync(tasks, { withFileTypes: true }).filter((entry) => entry.isDirectory() && entry.name !== "owner.lock" && !entry.name.startsWith("owner.lock.init-")).map((entry) => entry.name) : []).toEqual([]);
    }, 120_000);
  }

  it.skipIf(!supported)("the positive control: the same toolkit and worker with the mode offered (restricted, payer listed) end verified and attributed", async () => {
    const w = await world({ workerStage: "restricted", pinnedAs: DELIVERY_SHA256_PINS[0]! });
    const bench = await toolkitBench(w);
    await bench.writeConfig("worker-executor", true);
    const toolkit = await bench.start();
    cleanups.push(() => toolkit.stop());
    const mandateId = String((await toolkit.call("create_mandate", TERMS)).body["mandateId"]);
    const hired = await toolkit.call("hire_worker", { mandateId, task: INSTRUCTION, worker: { kind: "ens", name: NAME } });
    expect(hired.isError).toBe(false);
    const taskId = String(hired.body["taskId"]);
    expect(await toolkit.ended(taskId)).toMatchObject({ state: "done" });
    expect(verdictOf(w, 1, bench.homeOf(taskId))).toMatchObject({ verified: true, attribution: { attributed: true } });
    expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
  }, 120_000);

  it("the description withdrawn between the hire and its call (WET-13): reserve answers mode_unavailable; nothing is asked of the worker's executor, nothing is quoted", async () => {
    const w = await world();
    // The witness withdraws the mode right after the worker accepted the task.
    const methods = w.worker!.service as unknown as Record<string, (...args: unknown[]) => unknown>;
    const accept = methods["acceptTask"]!.bind(w.worker!.service);
    methods["acceptTask"] = async (...args: unknown[]) => {
      const answer = await accept(...args);
      w.setPause("withdraw");
      return answer;
    };
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    // The call was refused at the transport's reserve, from the description read now (one read), before any quote.
    expect(w.ledger().map((line) => ({ type: line.type, reason: (line as { reason?: string }).reason }))).toEqual([{ type: "call_refused", reason: "execution_capacity:mode_unavailable" }]);
    expect(result.ok && result.record.supplied).toEqual([{ seq: 1, outcome: "failed" }]);
    expect(w.counts.describe).toBe(1);
    expect(w.r.router.counts).toMatchObject({ quote: 0, sign: 0, purchase: 0 });
    // Nothing was asked of the worker's executor (not even a reservation), nothing registered or attached.
    expect(w.worker!.calls).toEqual([]);
    expect(w.registrations).toEqual([]);
    expect(w.granteeAttaches).toEqual([]);
    expect(w.ledger().filter((line) => line.type === "call_reserved")).toEqual([]);
  }, 120_000);
});

// ---------------------------------------------------------------------------------------------------------------
// WT1's review SHOULD (handed to WE1)
// ---------------------------------------------------------------------------------------------------------------

describe("WT1's review SHOULD: reconstruction and per-hire modes", () => {
  it.skipIf(!supported)("reconstruction after the configured mode changed: a worker-executor task interrupted, the configuration rewritten to another mode, a new core resumes the task in its recorded mode", async () => {
    const w = await world({ pinnedAs: DELIVERY_SHA256_PINS[0]! });
    const bench = await toolkitBench(w);
    await bench.writeConfig("worker-executor", true);
    const first = await bench.start();
    cleanups.push(() => first.stop());
    // The requester stops while the worker accepts the task: the hire stops at its next safe point, resumable.
    let stopping: Promise<void> | undefined;
    const methods = w.worker!.service as unknown as Record<string, (...args: unknown[]) => unknown>;
    const accept = methods["acceptTask"]!.bind(w.worker!.service);
    methods["acceptTask"] = async (...args: unknown[]) => {
      const answer = await accept(...args);
      stopping ??= first.core.shutdown();
      return answer;
    };
    const mandateId = String((await first.call("create_mandate", TERMS)).body["mandateId"]);
    const taskId = String((await first.call("hire_worker", { mandateId, task: INSTRUCTION, worker: { kind: "ens", name: NAME } })).body["taskId"]);
    expect(await first.ended(taskId)).toMatchObject({ state: "failed", failure: "requester_stopping" });
    await stopping;
    await first.stop();
    methods["acceptTask"] = accept;
    expect(w.r.router.counts).toMatchObject({ quote: 0, purchase: 0 });

    // The configured mode is now another one; the task's own record of its mode decides how it resumes.
    await bench.writeConfig("requester-executor", true);
    const second = await bench.start();
    cleanups.push(() => second.stop());
    expect(second.deps.modeFor?.()).toBe("requester-executor");
    expect(second.core.resumeTasks()).toEqual([taskId]);
    expect(await second.ended(taskId)).toMatchObject({ state: "done" });
    const home = bench.homeOf(taskId);
    expect(JSON.parse(readFileSync(path.join(home, "mode.json"), "utf8"))).toEqual({ version: "subetha-task-mode-v1", mode: "worker-executor" });
    expect(verdictOf(w, 1, home)).toMatchObject({ verified: true, attribution: { attributed: true } });
    expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
    expect(w.payerAttaches).toEqual([]);
    expect(bench.delivery.starts("executor-session")).toEqual([]);
    expect(w.worker!.taskStore.all()).toHaveLength(1);
  }, 180_000);

  it.skipIf(!supported)("a requester-executor hire chosen per hire under a worker-executor configuration, interrupted and resumed, still runs in requester-executor mode", async () => {
    const w = await world({ pinnedAs: DELIVERY_SHA256_PINS[0]! });
    const bench = await toolkitBench(w);
    await bench.writeConfig("worker-executor", true);
    const first = await bench.start();
    cleanups.push(() => first.stop());
    let stopping: Promise<void> | undefined;
    const methods = w.worker!.service as unknown as Record<string, (...args: unknown[]) => unknown>;
    const accept = methods["acceptTask"]!.bind(w.worker!.service);
    methods["acceptTask"] = async (...args: unknown[]) => {
      const answer = await accept(...args);
      stopping ??= first.core.shutdown();
      return answer;
    };
    const mandateId = String((await first.call("create_mandate", TERMS)).body["mandateId"]);
    const hired = await first.call("hire_worker", { mandateId, task: INSTRUCTION, worker: { kind: "ens", name: NAME }, mode: "requester-executor" });
    expect(hired.isError).toBe(false);
    const taskId = String(hired.body["taskId"]);
    expect(await first.ended(taskId)).toMatchObject({ state: "failed", failure: "requester_stopping" });
    await stopping;
    await first.stop();
    methods["acceptTask"] = accept;
    const home = bench.homeOf(taskId);
    expect(JSON.parse(readFileSync(path.join(home, "mode.json"), "utf8"))).toEqual({ version: "subetha-task-mode-v1", mode: "requester-executor" });

    const second = await bench.start();
    cleanups.push(() => second.stop());
    expect(second.deps.modeFor?.()).toBe("worker-executor");
    expect(second.core.resumeTasks()).toEqual([taskId]);
    expect(await second.ended(taskId)).toMatchObject({ state: "done" });
    // Requester-executor: R attached itself and ran the binary; nothing of worker-executor mode happened.
    expect(verdictOf(w, 1, home)).toMatchObject({ verified: true });
    expect((verdictOf(w, 1, home) as { attribution?: unknown }).attribution).toBeUndefined();
    expect(w.payerAttaches.filter((entry) => entry.ok)).toHaveLength(1);
    expect(bench.delivery.starts("executor-session")).toHaveLength(1);
    expect(w.registrations).toEqual([]);
    expect(w.worker!.calls).toEqual([]);
    expect(w.worker!.taskStore.all()[0]!.executor).toBeUndefined();
  }, 180_000);
});

// ---------------------------------------------------------------------------------------------------------------
// The listening worker service as its own process; the grantee attach over TLS to the real witness front
// ---------------------------------------------------------------------------------------------------------------

describe("WK3's carry-over: the listening main.ts worker service end to end, attaching over TLS to the real witness front", () => {
  it("a hire in this mode against `main.ts` (WORKER_EXECUTOR=1, the real runner, the stand-in) through a TLS terminator in front of the witness: verified and attributed; nothing left on the worker", async () => {
    const w = await world({ worker: false, witnessTls: true });
    // main.ts runs on the real clock: so does this world (the mandate is rewritten for it).
    useRealClock(w);
    const base = path.join(w.root, "worker-main");
    mkdirSync(base, { mode: 0o700 });
    const binDir = path.join(base, "bin");
    mkdirSync(binDir, { mode: 0o700 });
    const standIn = makeWorkerStandIn(binDir);
    const caFile = path.join(base, "witness-ca.pem");
    writeFileSync(caFile, w.witnessCa!);
    const runDir = path.join(base, "run");
    mkdirSync(runDir, { mode: 0o700 });
    const executionDir = path.join(base, "executions");
    const worker: WorkerProcess = await spawnWorkerMain(REPO, path.join(base, "service"), {
      WORKER_EXECUTOR: "1",
      WORKER_EXECUTION_DIR: executionDir,
      WORKER_RUN_DIR: runDir,
      WORKER_WITNESS_ORIGINS: w.origin,
      SUBETHA_ZKTLS_DELIVERY_BIN: standIn.file,
      SUBETHA_ZKTLS_SRS_DAT: standIn.controlFile,
      WORKER_DELIVERY_SHA256: standIn.sha256,
      WORKER_EXECUTOR_STORAGE: "unbounded-local",
      NODE_EXTRA_CA_CERTS: caFile,
    });
    cleanups.push(() => worker.stop());
    expect(worker.output()).toContain("worker executor: enabled");
    const seam = processWorkerSeam(worker);
    const mode = workerExecutorHireDeps({ witness: w.witnessAccess(), signText: (text) => signPersonalWithKey(w.r.fundingKey, text), payerAddress: w.r.payer, deliveryPins: [standIn.sha256], now: w.r.now, sleep: (ms) => pause(Math.min(ms, 200)) });
    const result = await hireEns(
      { router: w.r.router, lab: w.r.lab, transport: refusingTransport([]), resolve: seam.resolve, connection: seam.connection, ...mode, now: w.r.now, sleep: (ms) => pause(Math.min(ms, 50)) },
      { home: w.home, handoffDir: w.r.handoff, trust: "lab-fixture-ca", requester: w.r.payer, instruction: INSTRUCTION, apis: [API], idleTimeoutMs: 600_000, name: NAME },
    );
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: true, attribution: { attributed: true, grant: true, sessionRecord: true, statement: true } });
    // The attach came over TLS (the terminator in front of the witness), on the grantee path, from the worker's key.
    expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: true }]);
    expect(w.record("pay-1")).toMatchObject({ path: "grantee", attachedBy: worker.address });
    expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(standIn.starts("executor-session")).toHaveLength(1);
    expect(standIn.starts("executor-prove")).toHaveLength(1);
    // The worker process's side: nothing under the run root, no plaintext-named file, no marker in its output.
    await waitFor(() => readdirSync(runDir).length === 0, "the worker's run root emptied", 30_000);
    expect(namedPlaintextFiles([runDir, executionDir, worker.dataDir])).toEqual([]);
    // The complete application-controlled root of this case — the requester, the witness, the worker process's data,
    // execution and run directories, its home and its key file, the stand-in's directory — with only the stand-in's
    // control file excluded (by exact path).
    expect(plaintextViolations(w, { fixtures: [standIn.controlFile], markers: [standIn.marker] })).toEqual([]);
    expect(markerFiles([base], [CREDENTIAL, RESPONSE]).filter((file) => file !== standIn.controlFile)).toEqual([]);
    expect(holdsMarker(worker.output(), [standIn.marker, CREDENTIAL, RESPONSE])).toBe(false);
    expect(w.logs.filter((line) => holdsMarker(line, [standIn.marker, CREDENTIAL, RESPONSE]))).toEqual([]);
  }, 180_000);
});

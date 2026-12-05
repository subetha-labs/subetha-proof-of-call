/**
 * WET-3 and the enforcement part of WET-5 (specs/worker-executor-design.md 13): the grantee's attach,
 * `GET /v1/verifier-grants/{paymentId}/session` — design 5.3 steps G1 to G12.
 *
 * What is counted is counted outside the code under test: the Verifier double's accepts, the dial seam's dials, the
 * Router double's reads, spies on the record stores' reads, the fake lab's spawn counter. Every wait is a barrier on
 * an observed state; the clock is the harness's (`offsetMs`); keys are generated per run.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { GRANT_NOT_REGISTERED_BODY, grantSwitchingProtocolsHead, parseGrantSwitchingProtocols, parseGrantView, type ExecutionGrant, type GrantView } from "../../packages/protocol/src/execution-grant.js";
import { parseVerifierSessionView, SESSION_UPGRADE_TOKEN } from "../../packages/protocol/src/verifier-session.js";
import { finalOrderBytes, sha256Hex, type FinalOrder } from "../../packages/protocol/src/witness.js";
import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { MAX_SESSION_RETAINED_BYTES, VERIFIER_SESSION_LIMITS, type Answer, type AttachSessionResult } from "../../witness/src/gateway.js";
import { parseSessionRecord, SESSION_RECORD_VERSION, sessionViewOf, type SessionRecord } from "../../witness/src/session-store.js";
import { relaySession } from "../../witness/src/verifier-front.js";
import { FrontHarness, gate, grantHarness, HOST, newAccount, rawRequest, readGrantRecord, turns, until, type Account, type RawResponse } from "./front-harness.js";
import { PAYER, type Purchase } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });

const originalFsyncDir = fsHooks.fsyncDir;
const originalWrite = fsHooks.write;
const open: FrontHarness[] = [];
afterEach(async () => {
  fsHooks.fsyncDir = originalFsyncDir;
  fsHooks.write = originalWrite;
  vi.restoreAllMocks();
  for (const h of open.splice(0)) await h.cleanup();
});

async function setup(configure: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  const h = await grantHarness(configure);
  open.push(h);
  return h;
}

function codeOf(result: AttachSessionResult | Answer): { status: number; code: unknown; body: unknown } {
  const answer = "ok" in result ? (result.ok ? { status: 101, body: {} } : result.answer) : result;
  return { status: answer.status, code: (answer.body as Record<string, unknown>)["error"], body: answer.body };
}

function viewOf(answer: Answer): GrantView {
  expect([200, 201]).toContain(answer.status);
  const parsed = parseGrantView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

/** Registers a grant of `p` to `worker` (signed by `payer`), asserting the creation. */
async function registered(h: FrontHarness, p: Purchase, worker: Account, options: { payer?: Account; ip?: string; nonce?: string; expiresAtMs?: number } = {}): Promise<{ grant: ExecutionGrant; digest: string }> {
  const grant = await h.grant(p, worker.address, { ...(options.payer === undefined ? {} : { signer: options.payer }), ...(options.nonce === undefined ? {} : { nonce: options.nonce }), ...(options.expiresAtMs === undefined ? {} : { expiresAtMs: options.expiresAtMs }) });
  const answer = await h.register(p, grant, { ip: options.ip ?? `203.0.113.${100 + (registrations++ % 100)}` });
  expect(answer.status).toBe(201);
  return { grant, digest: h.grantDigest(grant) };
}
let registrations = 0;
let addresses = 0;
/** A client address nobody has used yet (the per-address rate and session unit are not what a test is about). */
const ip = (): string => `198.51.${100 + Math.floor(addresses / 250)}.${1 + (addresses++ % 250)}`;

/** No session, no dial, no accept, nothing held — and S started no executor and no prover. */
async function expectNothingConnected(h: FrontHarness, accepts = 0): Promise<void> {
  await turns();
  expect(h.dials).toHaveLength(accepts);
  expect(h.verifier.accepts).toBe(accepts);
  expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
  expect(h.gateway.grantLoad.granteeSessions).toBe(0);
  await h.scheduler.drain();
  expect(h.runs()).toEqual([]);
}

/** A raw client whose socket the test drives itself (an attach that is still pending has no response yet). */
function rawClient(port: number, request: string): { socket: net.Socket; received(): string; closed: Promise<void>; isClosed(): boolean } {
  const socket = net.connect({ host: "127.0.0.1", port });
  const chunks: Buffer[] = [];
  let isClosed = false;
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.on("error", () => undefined);
  socket.on("close", () => {
    isClosed = true;
    markClosed();
  });
  socket.on("connect", () => {
    socket.setNoDelay(true);
    socket.write(Buffer.from(request, "latin1"));
  });
  return { socket, received: () => Buffer.concat(chunks).toString("latin1"), closed, isClosed: () => isClosed };
}

const V1_VIEW_KEYS = ["version", "paymentId", "nonce", "finalOrderSha256", "state", "createdAtMs", "attachedAtMs", "endedAtMs", "bytes", "end", "witness"];

describe("WET-3: the registered grantee is admitted, on the same front as the payer", () => {
  it("101 with the grant token and the request's nonce; bytes both ways; one accept; the SAME session record with the three grantee members; the v1 view gains no key; no executor or prover [G11, G12, WO-1]", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    expect(h.gateway.grantLoad).toEqual({ credentials: 1, openRegistrations: 1, granteeSessions: 0 });

    const response = (await h.httpGranteeAttach(port, p, await h.granteeHeader(p, digest, worker), { ip: ip() }))!;
    expect(response.status).toBe(101);
    // The exact 101 block of the grant stream: its own token (not the session route's), the grantee request's nonce.
    expect(response.head).toBe(grantSwitchingProtocolsHead("c".repeat(32)));
    expect(response.head).not.toContain(`Upgrade: ${SESSION_UPGRADE_TOKEN}\r\n`);
    const rawHeaders = response.head.split("\r\n").slice(1).filter((line) => line.includes(":")).flatMap((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
    expect(parseGrantSwitchingProtocols(response.status, response.headers, rawHeaders, "c".repeat(32))).toBe(true);

    response.socket.write("hello");
    await until(() => h.verifier.bytes === 5);
    h.verifier.sockets[0]!.write("ok");
    await until(() => response.after().length === 2);
    expect(h.verifier.receivedBytes().toString()).toBe("hello");
    expect(response.after().toString()).toBe("ok");
    // The dial went to the address of the purchase's own facts and nowhere else; one accept.
    expect(h.dials).toEqual([h.verifier.address]);
    expect(h.verifier.accepts).toBe(1);
    expect(h.gateway.sessionLoad.sessions).toBe(1);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 1 });

    // G11: the one session record of the purchase, with exactly the payer record's keys plus the three members —
    // the digest the admitted request named and the key whose signature was verified.
    const record = JSON.parse(readFileSync(h.recordFile(p), "utf8")) as Record<string, unknown>;
    expect(record).toEqual({ version: SESSION_RECORD_VERSION, paymentId: p.paymentId, nonce: "c".repeat(32), finalOrderSha256: p.finalOrderSha256, state: "attached", createdAtMs: expect.any(Number), attachedAtMs: expect.any(Number), path: "grantee", attachedBy: worker.address, grantSha256: digest });
    // The v1 view on the old path: strict for a requester-executor client, and without any new key.
    const old = await h.view(p);
    expect(old.status).toBe(200);
    expect(parseVerifierSessionView(old.body).ok).toBe(true);
    expect(Object.keys(old.body as object).every((key) => V1_VIEW_KEYS.includes(key))).toBe(true);
    expect(JSON.stringify(old.body)).not.toContain(worker.address);

    response.socket.destroy();
    await until(() => h.gateway.sessionLoad.sessions === 0);
    const view = viewOf(await h.grantView(p));
    expect(view).toMatchObject({ status: "claimed", claim: { path: "grantee", grantSha256: digest, attachedBy: worker.address, nonce: "c".repeat(32), state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: 5, fromVerifier: 2 } } });
    expect(view.claim?.attachedAtMs).toBe(record["attachedAtMs"]);
    await until(() => h.verifier.open === 0);
    await expectNothingConnected(h, 1);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    // The facts were read with the owner's credentials of THIS purchase, kept since registration, and re-read at
    // the attach (registration + attach = two reads).
    expect(h.factsCallers.filter((read) => read.paymentId === p.paymentId).map((read) => read.caller)).toEqual([p.owner, p.owner]);
  });

  it("a request with a Router credential header never reaches the gateway; without the token it is 426; a query, a body or a second request header is 400 [G1]", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const header = await h.granteeHeader(p, digest, worker);
    const attach = vi.spyOn(h.gateway, "attachGrantee");
    for (const [name, value] of h.credentialHeaders(p)) {
      const response = (await h.httpGranteeAttach(port, p, header, { ip: ip(), more: [[name, value]] }))!;
      expect([response.status, response.json()]).toEqual([400, { error: "session_request_invalid" }]);
    }
    const all = (await h.httpGranteeAttach(port, p, header, { ip: ip(), more: h.credentialHeaders(p) }))!;
    expect([all.status, all.json()]).toEqual([400, { error: "session_request_invalid" }]);
    expect(attach).not.toHaveBeenCalled();
    // Request-only answers of 3.4.
    const text = h.granteeAttachText(p, header, { ip: ip() });
    const noToken = (await rawRequestOf(port, text.replace("upgrade: subetha-verifier-grant-stream/1", "upgrade: subetha-verifier-stream/1")))!;
    expect([noToken.status, noToken.json(), noToken.headers["upgrade"]]).toEqual([426, { error: "upgrade_required" }, "subetha-verifier-grant-stream/1"]);
    // Not an upgrade at all (an ordinary GET of the attach path): the path has no other use.
    const plain = (await rawRequestOf(port, text.replace("connection: Upgrade\r\n", "connection: close\r\n").replace("upgrade: subetha-verifier-grant-stream/1\r\n", "")))!;
    expect([plain.status, plain.json(), plain.headers["upgrade"]]).toEqual([426, { error: "upgrade_required" }, "subetha-verifier-grant-stream/1"]);
    const wrongHost = (await rawRequestOf(port, text.replace(`host: ${HOST}`, "host: other.test")))!;
    expect([wrongHost.status, wrongHost.json()]).toEqual([421, { error: "host_not_allowed" }]);
    const query = (await rawRequestOf(port, text.replace("/session HTTP/1.1", "/session?x=1 HTTP/1.1")))!;
    expect([query.status, query.json()]).toEqual([400, { error: "session_request_invalid" }]);
    const twice = (await h.httpGranteeAttach(port, p, header, { ip: ip(), more: [["x-subetha-grant-session-request", header]] }))!;
    expect([twice.status, twice.json()]).toEqual([400, { error: "session_request_invalid" }]);
    const otherPath = (await h.httpGranteeAttach(port, h.bought(), header, { ip: ip() }))!;
    expect([otherPath.status, otherPath.json()]).toEqual([400, { error: "session_request_invalid" }]);
    expect(attach).not.toHaveBeenCalled();
    // Nothing of this consumed anything: the grantee attaches now.
    await expectNothingConnected(h);
    expect(viewOf(await h.grantView(p)).status).toBe("registered");
    expect((await h.httpGranteeAttach(port, p, header, { ip: ip() }))!.status).toBe(101);
  });
});

function rawRequestOf(port: number, text: string): Promise<RawResponse | undefined> {
  return rawRequest(port, text);
}

describe("WET-3: who is refused, with zero accepts [WF-1, WF-2, WT-1, WT-2]", () => {
  it("a valid grant presented by another key; the grantee key without a registration; a grantee of another purchase; a request for another witness; another kind of signature: all 404, nothing read, nothing connected", async () => {
    const h = await setup();
    const p = h.bought();
    const other = h.bought({ payer: newAccount().address });
    const worker = newAccount();
    const second = newAccount();
    const stranger = newAccount();
    const { digest } = await registered(h, p, worker);
    const otherPayer = newAccount();
    const q = h.bought({ payer: otherPayer.address });
    const { digest: qDigest } = await registered(h, q, second, { payer: otherPayer });
    const factsBefore = h.factsStarted.length;
    const sessionReads = vi.spyOn(h.sessions, "read");
    const executionReads = vi.spyOn(h.store, "read");

    const refused = async (purchase: Purchase | string, header: string): Promise<void> => {
      const result = await h.attachGrantee(purchase, header, { ip: ip() });
      expect(codeOf(result)).toEqual({ status: 404, code: "grant_not_registered", body: { error: "grant_not_registered" } });
    };
    // Possession of the grant without the grantee key.
    await refused(p, await h.granteeHeader(p, digest, stranger));
    // The payer's own key is not the grantee's.
    await refused(p, await h.granteeHeader(p, digest, PAYER));
    // The grantee key without a registration: a purchase that has none, and a payment id nobody bought.
    await refused(other, await h.granteeHeader(other, digest, worker));
    await refused("pay-nobody-bought-it", await h.granteeHeader("pay-nobody-bought-it", digest, worker));
    // A valid grantee of one purchase at another payer's purchase: with that purchase's digest, and with its own.
    await refused(q, await h.granteeHeader(q, qDigest, worker));
    await refused(q, await h.granteeHeader(q, digest, worker));
    // The right key over the text of another witness, and over another kind of text.
    await refused(p, await h.granteeHeader(p, digest, worker, { origin: "https://other-witness.example.com" }));
    await refused(p, await h.granteeHeader(p, digest, worker, { signedText: "SubEtha witness - verifier session v1" }));
    // Another digest under the right key.
    await refused(p, await h.granteeHeader(p, sha256Hex("another grant"), worker));

    // G4 read the local registration store only.
    expect(h.factsStarted.length).toBe(factsBefore);
    expect(sessionReads).not.toHaveBeenCalled();
    expect(executionReads).not.toHaveBeenCalled();
    expect(existsSync(h.recordFile(p))).toBe(false);
    expect(existsSync(h.recordFile(q))).toBe(false);
    await expectNothingConnected(h);
    // The registrations are untouched: each grantee still attaches, once.
    expect((await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() })).ok).toBe(true);
    expect((await h.attachGrantee(q, await h.granteeHeader(q, qDigest, second), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 2);
  });

  it("an expired grant attaches nothing: a fresh request outlives it (404); a request that ends with it has expired (400); a request more than 120 s ahead is 400 [G3, WG-3]", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { grant, digest } = await registered(h, p, worker);
    // More than 120 s ahead: the request's own expiry, before anything is looked up.
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { expiresAtMs: h.now() + 121_000 }), { ip: ip() }))).toMatchObject({ status: 400, code: "signature_expired" });
    // One ms after the grant's expiry, while the grant is still unexpired: 404, as for a stranger.
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { expiresAtMs: grant.expiresAtMs + 1 }), { ip: ip() }))).toMatchObject({ status: 404, code: "grant_not_registered" });
    h.offsetMs += 61_000;
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toMatchObject({ status: 404, code: "grant_not_registered" });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { expiresAtMs: grant.expiresAtMs }), { ip: ip() }))).toMatchObject({ status: 400, code: "signature_expired" });
    expect(viewOf(await h.grantView(p)).status).toBe("lapsed");
    expect(existsSync(h.recordFile(p))).toBe(false);
    await expectNothingConnected(h);
    // The lapse dropped the owner's credentials and the open registration.
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
  });

  it("a grant that lapses between authentication and the claim: 409 claim_lapsed, no claim, nothing dialed [G6]", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { grant, digest } = await registered(h, p, worker);
    const header = await h.granteeHeader(p, digest, worker, { expiresAtMs: grant.expiresAtMs });
    // The clock passes the grant's expiry right after step G4a (the first thing that happens after authentication).
    const charge = h.grantLimits.chargeAttach.bind(h.grantLimits);
    vi.spyOn(h.grantLimits, "chargeAttach").mockImplementation((key) => {
      const charged = charge(key);
      h.offsetMs += 61_000;
      return charged;
    });
    expect(codeOf(await h.attachGrantee(p, header, { ip: ip() }))).toEqual({ status: 409, code: "claim_lapsed", body: { error: "claim_lapsed" } });
    expect(existsSync(h.recordFile(p))).toBe(false);
    expect(h.gateway.grantLoad.credentials).toBe(0);
    await expectNothingConnected(h);
  });
});

describe("WET-3: at most one accept per purchase, whatever R and W send [WF-3, WM-5, WT-3]", () => {
  it("a second attach by the grantee, while the first is open and after it ended: 409 session_exists as a code only", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const first = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    if (!first.ok) throw new Error("not attached");
    await until(() => h.verifier.accepts === 1);
    const again = async (): Promise<void> => {
      const result = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { nonce: "d".repeat(32) }), { ip: ip() });
      expect(codeOf(result)).toEqual({ status: 409, code: "session_exists", body: { error: "session_exists" } });
    };
    await again();
    first.verifier.destroy();
    first.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    await again();
    // The payer cannot attach or start an execution either: one record, one claim.
    expect(codeOf(await h.attach(p, { ip: ip() }))).toMatchObject({ status: 409, code: "session_exists" });
    expect(codeOf(await h.post(p, await h.request(p)))).toMatchObject({ status: 409, code: "session_exists" });
    await expectNothingConnected(h, 1);
  });

  it("the payer registers two grants: the second is refused with the first's view; only the first grantee can attach", async () => {
    const h = await setup();
    const p = h.bought();
    const first = newAccount();
    const second = newAccount();
    const { digest } = await registered(h, p, first);
    const otherGrant = await h.grant(p, second.address, { nonce: "e".repeat(32) });
    const refusal = await h.register(p, otherGrant, { ip: ip() });
    expect(codeOf(refusal)).toMatchObject({ status: 409, code: "grant_exists" });
    expect((refusal.body as { view: GrantView }).view).toMatchObject({ grantSha256: digest, grantee: first.address, status: "registered" });
    expect(readGrantRecord(h, p).grantee).toBe(first.address);
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest(otherGrant), second), { ip: ip() }))).toMatchObject({ status: 404, code: "grant_not_registered" });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, second), { ip: ip() }))).toMatchObject({ status: 404, code: "grant_not_registered" });
    expect(h.verifier.accepts).toBe(0);
    expect((await h.attachGrantee(p, await h.granteeHeader(p, digest, first), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
    await turns();
    expect(h.dials).toHaveLength(1);
  });

  it("the payer attaches after granting: the payer's attach wins the record, the grantee gets session_exists, the view says path payer", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    expect((await h.attach(p, { ip: ip() })).ok).toBe(true);
    // The claim by the payer path closed the open registration and dropped the credentials kept for the grantee.
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toEqual({ status: 409, code: "session_exists", body: { error: "session_exists" } });
    const view = viewOf(await h.grantView(p));
    expect(view).toMatchObject({ status: "claimed", claim: { path: "payer", state: "attached" } });
    expect(Object.keys(view.claim!).sort()).toEqual(["attachedAtMs", "path", "state"]);
    await until(() => h.verifier.accepts === 1);
    await turns();
    expect(h.dials).toHaveLength(1);
  });

  it("a witness execution after granting: the grantee gets execution_exists, the view says path witness-executor, no accept", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    expect(h.gateway.grantLoad).toMatchObject({ credentials: 0, openRegistrations: 0 });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toEqual({ status: 409, code: "execution_exists", body: { error: "execution_exists" } });
    expect(viewOf(await h.grantView(p))).toMatchObject({ status: "claimed", claim: { path: "witness-executor" } });
    await h.scheduler.drain();
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
    // The execution is the witness's own path: it ran once, for this purchase, and nothing ran for the grantee.
    expect(h.runs("executor-session")).toHaveLength(1);
  });

  it("a payer attach racing a grantee attach, in both orders and with the payer's facts read held: exactly one accept, and the view names the winner", async () => {
    for (const variant of ["grantee first", "payer first", "payer delayed"] as const) {
      const h = await setup();
      const p = h.bought();
      const worker = newAccount();
      const { digest } = await registered(h, p, worker);
      const granteeHeader = await h.granteeHeader(p, digest, worker);
      const payerHeader = await h.sessionHeader(p);
      const held = gate();
      if (variant === "payer delayed") h.factsWait.set(p.paymentId, held.wait);
      let grantee: Promise<AttachSessionResult>;
      let payer: Promise<AttachSessionResult>;
      if (variant === "payer first") {
        payer = h.attach(p, { header: payerHeader, ip: ip() });
        grantee = h.attachGrantee(p, granteeHeader, { ip: ip() });
      } else {
        grantee = h.attachGrantee(p, granteeHeader, { ip: ip() });
        payer = h.attach(p, { header: payerHeader, ip: ip() });
      }
      if (variant === "payer delayed") {
        // Both facts reads are pending (the payer's own, and the grantee attach's under the mutex); released together.
        await until(() => h.factsStarted.filter((id) => id === p.paymentId).length >= 3);
        held.open();
      }
      const [g, r] = await Promise.all([grantee, payer]);
      expect([g.ok, r.ok].filter((ok) => ok)).toHaveLength(1);
      const loser = g.ok ? r : g;
      expect(codeOf(loser)).toMatchObject({ status: 409, code: "session_exists" });
      await until(() => h.verifier.accepts === 1);
      await turns();
      expect(h.dials).toHaveLength(1);
      expect(h.verifier.accepts).toBe(1);
      const view = viewOf(await h.grantView(p));
      expect(view.claim?.path).toBe(g.ok ? "grantee" : "payer");
      expect(view.claim?.attachedBy).toBe(g.ok ? worker.address : undefined);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
    }
  });

  it("an execution racing a grantee attach and a payer attach: one of the three takes the purchase; accepts plus executor starts is exactly one", async () => {
    for (const order of [0, 1, 2]) {
      const h = await setup();
      const p = h.bought();
      const worker = newAccount();
      const { digest } = await registered(h, p, worker);
      const granteeHeader = await h.granteeHeader(p, digest, worker);
      const payerHeader = await h.sessionHeader(p);
      const body = await h.request(p);
      const starts: (() => Promise<AttachSessionResult | Answer>)[] = [() => h.post(p, body), () => h.attachGrantee(p, granteeHeader, { ip: ip() }), () => h.attach(p, { header: payerHeader, ip: ip() })];
      const rotated = [...starts.slice(order), ...starts.slice(0, order)];
      const results = await Promise.all(rotated.map((start) => start()));
      const won = results.filter((result) => ("ok" in result ? result.ok : result.status === 202));
      expect(won).toHaveLength(1);
      await h.scheduler.drain();
      await until(() => h.verifier.accepts === h.dials.length);
      await turns();
      const executions = h.runs("executor-session").length;
      expect(h.verifier.accepts + executions).toBe(1);
      const view = viewOf(await h.grantView(p));
      expect(view.status).toBe("claimed");
      expect(view.claim?.path === "witness-executor").toBe(executions === 1);
      expect(h.gateway.grantLoad).toMatchObject({ credentials: 0, openRegistrations: 0 });
    }
  });
});

describe("WET-3: indistinguishability before authentication [WF-2, WF-4, G4]", () => {
  it("the complete response is byte for byte the same 404 for an unknown purchase, a purchase without registration, another digest, another key and a request outliving the grant — for a fresh purchase, a session in progress, a completed one and after a restart — with zero Router reads and zero record reads; only the grantee gets a state-dependent code, never a view", { timeout: 180_000 }, async () => {
    const h = await setup();
    let port = await h.serve();
    const worker = newAccount();
    const stranger = newAccount();
    const payerX = newAccount();
    const payerY = newAccount();
    const x = h.bought({ payer: payerX.address });
    const y = h.bought({ payer: payerY.address });
    const { grant, digest } = await registered(h, x, worker, { payer: payerX });
    const expected = `HTTP/1.1 404 Not Found\r\ncontent-type: application/json; charset=utf-8\r\ncache-control: no-store\r\ncontent-length: ${Buffer.byteLength(GRANT_NOT_REGISTERED_BODY)}\r\nconnection: close\r\n\r\n${GRANT_NOT_REGISTERED_BODY}`;
    expect(GRANT_NOT_REGISTERED_BODY).toBe('{"error":"grant_not_registered"}');
    const seen: string[] = [];

    /** The five causes, against the registered purchase `reg` (grant `g`, digest `d`) and the unregistered `bare`. */
    const strangers = async (state: string, reg: Purchase, g: ExecutionGrant, d: string, bare: Purchase): Promise<void> => {
      const unknown = `pay-unknown-${state}`;
      const requests: [Purchase | string, string][] = [
        [unknown, await h.granteeHeader(unknown, d, worker)],
        [bare, await h.granteeHeader(bare, d, worker)],
        [reg, await h.granteeHeader(reg, sha256Hex(`other digest ${state}`), worker)],
        [reg, await h.granteeHeader(reg, d, stranger)],
        [reg, await h.granteeHeader(reg, d, worker, { expiresAtMs: g.expiresAtMs + 1 })],
      ];
      const factsBefore = h.factsStarted.length;
      const owns = vi.spyOn(h.facts, "owns");
      const sessionReads = vi.spyOn(h.sessions, "read");
      const executionReads = vi.spyOn(h.store, "read");
      for (const [purchase, header] of requests) {
        const response = (await h.httpGranteeAttach(port, purchase, header, { ip: ip() }))!;
        const complete = `${response.head}${response.after().toString("latin1")}`;
        expect(complete, `${state}: ${typeof purchase === "string" ? "unknown purchase" : "known purchase"}`).toBe(expected);
        await response.closed;
        seen.push(complete);
      }
      expect(h.factsStarted.length).toBe(factsBefore);
      expect(owns).not.toHaveBeenCalled();
      expect(sessionReads).not.toHaveBeenCalled();
      expect(executionReads).not.toHaveBeenCalled();
      owns.mockRestore();
      sessionReads.mockRestore();
      executionReads.mockRestore();
    };
    /** The registered grantee's own answer: a code only. */
    const granteeGets = async (purchase: Purchase, d: string, nonce: string): Promise<RawResponse> => {
      const response = (await h.httpGranteeAttach(port, purchase, await h.granteeHeader(purchase, d, worker, { nonce }), { ip: ip() }))!;
      return response;
    };

    // A fresh purchase.
    await strangers("fresh", x, grant, digest, y);
    // A session in progress: the grantee's on X, the payer's own on Y.
    const live = await granteeGets(x, digest, "1".repeat(32));
    expect(live.status).toBe(101);
    const payerLive = (await h.httpAttach(port, y, { signer: payerY, ip: ip() }))!;
    expect(payerLive.status).toBe(101);
    await until(() => h.verifier.accepts === 2);
    await strangers("in-progress", x, grant, digest, y);
    const second = await granteeGets(x, digest, "2".repeat(32));
    expect([second.status, second.after().toString()]).toEqual([409, '{"error":"session_exists"}']);
    // Completed.
    live.socket.destroy();
    payerLive.socket.destroy();
    await until(() => h.gateway.sessionLoad.sessions === 0);
    await strangers("completed", x, grant, digest, y);
    const third = await granteeGets(x, digest, "3".repeat(32));
    expect([third.status, third.after().toString()]).toEqual([409, '{"error":"session_exists"}']);
    // After a gateway restart: a registration from before it (Z, unclaimed), the completed X, the claimed Y.
    const payerZ = newAccount();
    const z = h.bought({ payer: payerZ.address });
    const { grant: zGrant, digest: zDigest } = await registered(h, z, worker, { payer: payerZ });
    const recovered = await h.build().start();
    if (!recovered.ok) throw new Error(recovered.reason);
    expect(recovered.recovered).toMatchObject({ grantsOpen: 1, grantsKept: 1, grantsUnreadable: 0 });
    port = await h.serve();
    await strangers("restart", z, zGrant, zDigest, y);
    await strangers("restart-completed", x, grant, digest, y);
    const fourth = await granteeGets(z, zDigest, "4".repeat(32));
    expect([fourth.status, fourth.after().toString()]).toEqual([503, '{"error":"final_order_unavailable"}']);

    expect(seen).toHaveLength(25);
    expect(new Set(seen).size).toBe(1);
    // Two accepts in all: the grantee's on X and the payer's on Y. No stranger caused one.
    await turns();
    expect(h.verifier.accepts).toBe(2);
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
  });

  it("a registration store that cannot be read is 503 mode_off for the grantee and for a stranger alike — never 404 — and says nothing once it is readable again [stores fail closed]", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const stranger = newAccount();
    const { digest } = await registered(h, p, worker);
    const dir = h.grants.grantsDir;
    const moved = `${dir}.moved`;
    const both = async (): Promise<unknown[]> => [
      codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() })),
      codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, stranger), { ip: ip() })),
      codeOf(await h.attachGrantee("pay-unknown", await h.granteeHeader("pay-unknown", digest, stranger), { ip: ip() })),
    ];
    const off = { status: 503, code: "mode_off", body: { error: "mode_off" } };
    renameSync(dir, moved);
    try {
      expect(await both()).toEqual([off, off, off]);
      // The owner's read is a fault too, never "no registration".
      expect(codeOf(await h.grantView(p))).toMatchObject({ status: 500, code: "internal" });
    } finally {
      renameSync(moved, dir);
    }
    // One record that does not parse: its own purchase fails closed for everyone; another purchase is unaffected.
    const file = h.grantRecordFile(p);
    const good = readFileSync(file);
    writeFileSync(file, "{}\n");
    const [granteeAnswer, strangerAnswer, unknownAnswer] = await both();
    expect([granteeAnswer, strangerAnswer]).toEqual([off, off]);
    expect(unknownAnswer).toMatchObject({ status: 404, code: "grant_not_registered" });
    expect(codeOf(await h.grantView(p))).toMatchObject({ status: 500, code: "internal" });
    expect(codeOf(await h.register(p, await h.grant(p, worker.address), { ip: ip() }))).toMatchObject({ status: 503, code: "mode_off" });
    writeFileSync(file, good);
    await expectNothingConnected(h);
    expect((await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() })).ok).toBe(true);
  });
});

describe("WET-3: the authenticated grantee gets codes only (design 3.4, second class)", () => {
  async function ready(configure?: (h: FrontHarness) => void): Promise<{ h: FrontHarness; p: Purchase; worker: Account; digest: string; header: () => Promise<string> }> {
    const h = await setup(configure);
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    let nonce = 0;
    return { h, p, worker, digest, header: () => h.granteeHeader(p, digest, worker, { nonce: (nonce++).toString(16).padStart(32, "0") }) };
  }

  it("the pause file: `pause` refuses the grantee 503 mode_off after authentication (a stranger still gets 404); `withdraw` admits it", async () => {
    const { h, p, worker, digest, header } = await ready((harness) => {
      harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile };
    });
    h.writePause("pause");
    expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() }))).toEqual({ status: 503, code: "mode_off", body: { error: "mode_off" } });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, newAccount()), { ip: ip() }))).toMatchObject({ status: 404, code: "grant_not_registered" });
    // Not terminal: the registration and the credentials are kept.
    expect(h.gateway.grantLoad).toMatchObject({ credentials: 1, openRegistrations: 1 });
    expect(existsSync(h.recordFile(p))).toBe(false);
    void worker;
    h.writePause("withdraw");
    const admitted = await h.attachGrantee(p, await header(), { ip: ip() });
    expect(admitted.ok).toBe(true);
    // A grantee session counts in the drain state as any session does.
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "withdraw", admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
    await until(() => h.verifier.accepts === 1);
  });

  it("an attach admitted before `pause` completes, is counted as an admission in progress, and holds the drain open", async () => {
    const { h, p, header } = await ready((harness) => {
      harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile };
    });
    const held = gate();
    h.factsWait.set(p.paymentId, held.wait);
    const attaching = h.attachGrantee(p, await header(), { ip: ip() });
    await until(() => h.factsStarted.filter((id) => id === p.paymentId).length === 2);
    h.writePause("pause");
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 1, activeSessions: 0, drainComplete: false });
    held.open();
    const result = await attaching;
    expect(result.ok).toBe(true);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
    if (result.ok) {
      result.verifier.destroy();
      result.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    }
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
  });

  it("the mode switched off after registration: 503 mode_off for the grantee, 404 for a stranger, the view still served", async () => {
    const { h, p, digest, header } = await ready();
    h.config = { ...h.config, workerExecutor: false };
    const restarted = await h.build().start();
    expect(restarted.ok).toBe(true);
    expect(codeOf(await h.gateway.attachGrantee({ paymentId: p.paymentId, grantRequestHeader: await header(), ip: ip(), clientAlive: () => true, cancelled: () => false }))).toMatchObject({ status: 503, code: "mode_off" });
    expect(codeOf(await h.gateway.attachGrantee({ paymentId: p.paymentId, grantRequestHeader: await h.granteeHeader(p, digest, newAccount()), ip: ip(), clientAlive: () => true, cancelled: () => false }))).toMatchObject({ status: 404, code: "grant_not_registered" });
    expect(viewOf(await h.gateway.readGrant({ paymentId: p.paymentId, headers: h.headers(p), ip: ip() })).status).toBe("registered");
    await expectNothingConnected(h);
  });

  it("the facts changed since registration, each re-read at the attach: not executable, deadline too close, another order, another final order — the stated code, no claim, the credentials dropped", async () => {
    const cases: [string, (h: FrontHarness, p: Purchase) => void, number, string][] = [
      ["status", (h, p) => h.facts.update(p.paymentId, { status: "delivered_private" as never }), 409, "purchase_not_executable"],
      ["tls mode", (h, p) => h.facts.update(p.paymentId, { tlsMode: "mpc" as never }), 409, "purchase_not_executable"],
      ["session deadline", (h, p) => h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 14_000, credentialExpiresAt: h.now() + 600_000 } }), 409, "deadline_too_close"],
      ["credential expiry", (h, p) => h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 600_000, credentialExpiresAt: h.now() + 14_000 } }), 409, "deadline_too_close"],
      ["order id", (h, p) => h.facts.update(p.paymentId, { orderId: `${"0".repeat(32)}${"9".repeat(32)}` }), 409, "order_mismatch"],
      ["intent", (h, p) => h.facts.update(p.paymentId, { intentSha256: sha256Hex("another intent") }), 409, "order_mismatch"],
      ["payer", (h, p) => h.facts.update(p.paymentId, { payer: newAccount().address }), 503, "final_order_unavailable"],
      ["no payer", (h, p) => h.facts.without(p.paymentId, "payer"), 503, "final_order_unavailable"],
      ["final order", (h, p) => h.facts.update(p.paymentId, { finalOrderB64: h.facts.purchases.get(h.bought().paymentId)!.facts.finalOrderB64! }), 503, "final_order_unavailable"],
    ];
    for (const [name, change, status, code] of cases) {
      const { h, p, header } = await ready();
      change(h, p);
      expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() })), name).toEqual({ status, code, body: { error: code } });
      expect(existsSync(h.recordFile(p)), name).toBe(false);
      expect(viewOf(await h.grantView(p)).status).toBe("registered");
      await expectNothingConnected(h);
    }
  });

  it("a restricted profile at the attach: the facts' payer must be on the allow-list, else 503 mode_off — an additional condition, after authentication, not terminal [G8, WF-7]", async () => {
    const profile = "restricted-feed";
    const restricted = (payers: readonly string[]) => (harness: FrontHarness): void => {
      harness.config = { ...harness.config, restrictedProfiles: [profile], requesterExecutorPayers: payers, catalogue: { version: "test-2", profiles: [{ inbound: [{ profileId: profile, restricted: true }] }] } };
    };
    {
      // Registered while the Router named an open profile; by the attach its facts name the restricted one.
      const { h, p, digest, header } = await ready(restricted([]));
      h.facts.update(p.paymentId, { profileId: profile });
      expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() }))).toEqual({ status: 503, code: "mode_off", body: { error: "mode_off" } });
      // The grantee needs no listing of its own, and a stranger learns nothing of the restriction.
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, newAccount()), { ip: ip() }))).toMatchObject({ status: 404, code: "grant_not_registered" });
      expect(existsSync(h.recordFile(p))).toBe(false);
      expect(h.gateway.grantLoad.credentials).toBe(1);
      await expectNothingConnected(h);
    }
    {
      const { h, p, header } = await ready(restricted([PAYER.address]));
      h.facts.update(p.paymentId, { profileId: profile });
      expect((await h.attachGrantee(p, await header(), { ip: ip() })).ok).toBe(true);
      await until(() => h.verifier.accepts === 1);
    }
  });

  it("the final order S derives now differs from the registered digest: 409 final_order_mismatch [G9]; a Verifier address that is not loopback: 503", async () => {
    {
      const h = await setup();
      const p = h.bought();
      const worker = newAccount();
      const { digest } = await registered(h, p, worker);
      // Another complete purchase's order, re-bound to this purchase's order id and target: S's own order is valid,
      // and it is not the one the grant was registered for.
      const donor = h.bought();
      const donorFacts = h.facts.purchases.get(donor.paymentId)!.facts;
      const order = JSON.parse(Buffer.from(donorFacts.finalOrderB64!, "base64").toString("utf8")) as FinalOrder;
      const rebound = finalOrderBytes({ ...order, order_id: p.orderId, payer_pk: { x: "33".repeat(32), y: "44".repeat(32) } });
      h.facts.update(p.paymentId, { finalOrderB64: rebound.toString("base64") });
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toEqual({ status: 409, code: "final_order_mismatch", body: { error: "final_order_mismatch" } });
      expect(h.gateway.grantLoad.credentials).toBe(0);
      await expectNothingConnected(h);
    }
    {
      const h = await setup();
      const p = h.bought();
      const worker = newAccount();
      const { digest } = await registered(h, p, worker);
      h.facts.update(p.paymentId, { verifierAddress: "192.0.2.1:9000" });
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toMatchObject({ status: 503, code: "final_order_unavailable" });
      await expectNothingConnected(h);
    }
  });

  it("the authentication budget: a facts read that outlasts it is answered 503 final_order_unavailable; the late read claims nothing; the admission stays counted until it has settled", async () => {
    const { h, p, header } = await ready((harness) => {
      harness.authBudgetMs = 1_000;
    });
    const held = gate();
    h.factsWait.set(p.paymentId, held.wait);
    expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() }))).toEqual({ status: 503, code: "final_order_unavailable", body: { error: "final_order_unavailable" } });
    // Answered; the pending-authentication unit is back; the read is still in flight and counted as an admission.
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.gateway.sessionDrainStatus().admissionsInProgress).toBe(1);
    held.open();
    await until(() => h.gateway.sessionDrainStatus().admissionsInProgress === 0);
    h.factsWait.clear();
    expect(existsSync(h.recordFile(p))).toBe(false);
    await expectNothingConnected(h);
    // Not terminal: the credentials are kept and the grantee attaches.
    expect(h.gateway.grantLoad.credentials).toBe(1);
    expect((await h.attachGrantee(p, await header(), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
  });

  it("the Router unreachable at the attach: 503 final_order_unavailable, not terminal — the same grantee attaches once the read works", async () => {
    const { h, p, header } = await ready();
    h.facts.unreachable = true;
    expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() }))).toEqual({ status: 503, code: "final_order_unavailable", body: { error: "final_order_unavailable" } });
    expect(h.gateway.grantLoad.credentials).toBe(1);
    h.facts.unreachable = false;
    expect((await h.attachGrantee(p, await header(), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
  });

  it("the Verifier unreachable: the claim is consumed, the answer is 502 verifier_unreachable, the record has no attachedAtMs; a re-check that fails after the claim is 409 claim_lapsed", async () => {
    {
      const { h, p, worker, digest, header } = await ready();
      await h.verifier.stop();
      expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() }))).toEqual({ status: 502, code: "verifier_unreachable", body: { error: "verifier_unreachable" } });
      const view = viewOf(await h.grantView(p));
      expect(view).toMatchObject({ status: "claimed", claim: { path: "grantee", grantSha256: digest, attachedBy: worker.address, state: "failed", end: { reason: "verifier_unreachable" } } });
      expect(view.claim?.attachedAtMs).toBeUndefined();
      expect(view.claim?.bytes).toBeUndefined();
      expect(codeOf(await h.attachGrantee(p, await header(), { ip: ip() }))).toMatchObject({ status: 409, code: "session_exists" });
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      expect(h.gateway.grantLoad.granteeSessions).toBe(0);
    }
    {
      const { h, p, header } = await ready();
      // The client is found gone at the re-check, after the claim is durable and before the dial.
      const result = await h.attachGrantee(p, await header(), { ip: ip(), clientAlive: () => false });
      expect(codeOf(result)).toEqual({ status: 409, code: "claim_lapsed", body: { error: "claim_lapsed" } });
      const view = viewOf(await h.grantView(p));
      expect(view).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "failed", end: { reason: "lapsed_before_dial" } } });
      expect(view.claim?.attachedAtMs).toBeUndefined();
      await expectNothingConnected(h);
    }
  });
});

describe("WET-3: B1's carry-over behaviours on the grant path", () => {
  it("a byte sent with the request cancels the attach: 400 session_request_invalid, nothing claimed, nothing charged to the key", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const response = (await h.httpGranteeAttach(port, p, await h.granteeHeader(p, digest, worker), { ip: ip(), extra: Buffer.from("x") }))!;
    expect([response.status, response.json()]).toEqual([400, { error: "session_request_invalid" }]);
    expect(existsSync(h.recordFile(p))).toBe(false);
    expect(viewOf(await h.grantView(p)).status).toBe("registered");
    await expectNothingConnected(h);
    expect((await h.httpGranteeAttach(port, p, await h.granteeHeader(p, digest, worker), { ip: ip() }))!.status).toBe(101);
  });

  it("a client that closes while its facts read is pending cancels the admission: no claim, no dial; the grantee can still attach", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const held = gate();
    h.factsWait.set(p.paymentId, held.wait);
    const client = rawClient(port, h.granteeAttachText(p, await h.granteeHeader(p, digest, worker), { ip: ip() }));
    await until(() => h.factsStarted.filter((id) => id === p.paymentId).length === 2);
    expect(h.gateway.sessionDrainStatus().admissionsInProgress).toBe(1);
    client.socket.destroy();
    await client.closed;
    await until(() => h.accepted.at(-1)!.destroyed);
    held.open();
    await until(() => h.gateway.sessionDrainStatus().admissionsInProgress === 0);
    h.factsWait.clear();
    expect(client.received()).toBe("");
    expect(existsSync(h.recordFile(p))).toBe(false);
    await expectNothingConnected(h);
    expect((await h.httpGranteeAttach(port, p, await h.granteeHeader(p, digest, worker, { nonce: "d".repeat(32) }), { ip: ip() }))!.status).toBe(101);
    await until(() => h.verifier.accepts === 1);
  });

  for (const how of ["closes its socket", "sends a byte"] as const) {
    it(`a client that ${how} while the Verifier is being dialed: no 101, nothing forwarded; the accept is consumed and the record says so (attachedAtMs, then the end)`, async () => {
      const h = await setup();
      const port = await h.serve();
      const p = h.bought();
      const worker = newAccount();
      const { digest } = await registered(h, p, worker);
      const held = gate();
      h.dialHold = held.wait;
      const client = rawClient(port, h.granteeAttachText(p, await h.granteeHeader(p, digest, worker), { ip: ip() }));
      // The claim is durable and the connection to the Verifier exists; the gateway has not been handed it yet.
      await until(() => h.dialed.length === 1 && h.verifier.accepts === 1);
      if (how === "closes its socket") {
        client.socket.destroy();
        await client.closed;
        await until(() => h.accepted.at(-1)!.destroyed);
      } else {
        client.socket.write("x");
        await until(() => client.received().includes("\r\n\r\n"));
        expect(client.received()).toMatch(/^HTTP\/1\.1 400 /);
        expect(client.received()).toContain('{"error":"session_request_invalid"}');
      }
      held.open();
      await until(() => h.gateway.sessionLoad.sessions === 0 && h.verifier.open === 0);
      await client.closed;
      expect(client.received()).not.toContain("101");
      expect(h.verifier.bytes).toBe(0);
      const view = viewOf(await h.grantView(p));
      expect(view).toMatchObject({ status: "claimed", claim: { path: "grantee", attachedBy: worker.address, grantSha256: digest, state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: 0, fromVerifier: 0 } } });
      expect(view.claim?.attachedAtMs).toBeGreaterThan(0);
      expect(h.verifier.accepts).toBe(1);
      expect(h.gateway.grantLoad.granteeSessions).toBe(0);
    });
  }

  it("a direction found retaining more than 256 KiB ends a grantee's session (the same relay): internal_error in its record, capacity returned", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const session = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    await until(() => h.verifier.accepts === 1);
    const client = new PassThrough({ highWaterMark: 1024 * 1024 });
    client.pause();
    client.write(Buffer.alloc(MAX_SESSION_RETAINED_BYTES + 1, 1));
    relaySession(client, session.verifier, { sessionBy: session.sessionBy, now: () => h.now(), maxLifetimeMs: session.maxLifetimeMs, idleMs: session.idleMs, maxBytesEachWay: session.maxBytesEachWay, onEnd: session.onEnd });
    await until(() => h.gateway.sessionLoad.sessions === 0);
    expect(viewOf(await h.grantView(p))).toMatchObject({ claim: { path: "grantee", state: "failed", end: { reason: "internal_error" }, bytes: { toVerifier: 0, fromVerifier: 0 } } });
    expect(h.verifier.bytes).toBe(0);
    expect(session.verifier.destroyed).toBe(true);
    expect(h.gateway.grantLoad.granteeSessions).toBe(0);
  });

  it("the grantee's session record survives recovery with its three members: failed{interrupted}, still path grantee, still the attaching key", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const session = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    await until(() => h.verifier.accepts === 1);
    const before = JSON.parse(readFileSync(h.recordFile(p), "utf8")) as SessionRecord;
    // The process dies with the session attached: a new gateway on the same directories.
    h.attached.splice(0);
    session.verifier.destroy();
    const restarted = await h.build().start();
    if (!restarted.ok) throw new Error(restarted.reason);
    expect(restarted.recovered).toMatchObject({ sessionsInterrupted: 1, sessionsUnreadable: 0, grantsOpen: 0, grantsKept: 1 });
    const after = JSON.parse(readFileSync(h.recordFile(p), "utf8")) as SessionRecord;
    expect(after).toMatchObject({ state: "failed", end: { reason: "interrupted" }, attachedAtMs: before.attachedAtMs, path: "grantee", attachedBy: worker.address, grantSha256: digest });
    expect(viewOf(await h.grantView(p))).toMatchObject({ status: "claimed", claim: { path: "grantee", attachedBy: worker.address, grantSha256: digest, state: "failed", end: { reason: "interrupted" }, attachedAtMs: before.attachedAtMs } });
    expect(parseVerifierSessionView((await h.view(p)).body).ok).toBe(true);
    expect(h.verifier.accepts).toBe(1);
  });

  it("the record parser: all three grantee members or none; one or two of them, or a malformed one, is unreadable; the v1 view never shows them", () => {
    const base = { version: SESSION_RECORD_VERSION, paymentId: "pay-1", nonce: "b".repeat(32), finalOrderSha256: "c".repeat(64), state: "attaching", createdAtMs: 1_000 } as const;
    const grantee = { path: "grantee", attachedBy: PAYER.address, grantSha256: "d".repeat(64) } as const;
    expect(parseSessionRecord(base)).toEqual(base);
    expect(parseSessionRecord({ ...base, ...grantee })).toEqual({ ...base, ...grantee });
    for (const keep of [["path"], ["attachedBy"], ["grantSha256"], ["path", "attachedBy"], ["path", "grantSha256"], ["attachedBy", "grantSha256"]] as const) {
      const partial = Object.fromEntries(Object.entries(grantee).filter(([key]) => (keep as readonly string[]).includes(key)));
      expect(parseSessionRecord({ ...base, ...partial }), keep.join("+")).toBeUndefined();
    }
    expect(parseSessionRecord({ ...base, ...grantee, path: "payer" })).toBeUndefined();
    expect(parseSessionRecord({ ...base, ...grantee, path: undefined })).toBeUndefined();
    // A spelling that is not EIP-55 is refused. Not `PAYER.address.toLowerCase()`: PAYER is random per run, and about
    // one key in 4,000 has a checksum with no uppercase letter, whose lowercase spelling IS the valid EIP-55 one. The
    // EIP-55 specification's own example address has letters of both cases, so its lowercase spelling is never valid.
    const mixedCase = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    expect(parseSessionRecord({ ...base, ...grantee, attachedBy: mixedCase })).toEqual({ ...base, ...grantee, attachedBy: mixedCase });
    expect(parseSessionRecord({ ...base, ...grantee, attachedBy: mixedCase.toLowerCase() })).toBeUndefined();
    expect(parseSessionRecord({ ...base, ...grantee, grantSha256: "D".repeat(64) })).toBeUndefined();
    expect(parseSessionRecord({ ...base, ...grantee, granteeSignature: "0x00" })).toBeUndefined();
    const view = sessionViewOf({ ...base, ...grantee }, { origin: "https://witness.example.com", routerRecipient: PAYER.address });
    expect(Object.keys(view).sort()).toEqual(["createdAtMs", "finalOrderSha256", "nonce", "paymentId", "state", "version", "witness"]);
    expect(parseVerifierSessionView(view).ok).toBe(true);
  });

  it("a session record with one or two of the members on disk is a claim nobody can read: attaches 503, views 500, kept and counted at a restart", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    writeFileSync(h.recordFile(p), `${JSON.stringify({ version: SESSION_RECORD_VERSION, paymentId: p.paymentId, nonce: "c".repeat(32), finalOrderSha256: p.finalOrderSha256, state: "attaching", createdAtMs: h.now(), path: "grantee", attachedBy: worker.address })}\n`);
    expect(() => h.sessions.read(p.paymentId)).toThrow();
    const check = async (): Promise<void> => {
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toMatchObject({ status: 503, code: "mode_off" });
      expect(codeOf(await h.attach(p, { ip: ip() }))).toMatchObject({ status: 503, code: "mode_off" });
      expect(codeOf(await h.grantView(p))).toMatchObject({ status: 500, code: "internal" });
      expect(codeOf(await h.view(p))).toMatchObject({ status: 500, code: "internal" });
      expect(codeOf(await h.register(p, await h.grant(p, worker.address), { ip: ip() }))).toMatchObject({ status: 500, code: "internal" });
    };
    await check();
    const restarted = await h.build().start();
    if (!restarted.ok) throw new Error(restarted.reason);
    // The unreadable claim is a claim: its registration is not counted as open again.
    expect(restarted.recovered).toMatchObject({ sessionsUnreadable: 1, grantsOpen: 0, grantsKept: 1 });
    await check();
    await expectNothingConnected(h);
  });
});

describe("WET-5: the limits of design 5.4 on grantee attaches, each by its enforced number [WF-5, WT-8]", () => {
  it("the grantee key's attach rate is charged only after authentication: strangers naming the purchase spend nothing of it, and the key's own attempts are refused at the published number", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const perKey = h.gateway.grantLimitValues.attachesPerMinute.perGranteeKey;
    expect(perKey).toBe(6);
    // Unauthenticated: twice the key's budget, from as many addresses. Each is charged to its address only.
    for (let n = 0; n < perKey * 2; n += 1) {
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, newAccount()), { ip: ip() }))).toMatchObject({ status: 404 });
    }
    // The key's own attempts: authenticated, refused by the pause (not terminal), each one charged.
    const pause = vi.spyOn(h.gateway, "beginSessionAdmission").mockImplementation(() => ({ pause: "pause", end: () => undefined }));
    for (let n = 0; n < perKey; n += 1) {
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { nonce: n.toString(16).padStart(32, "0") }), { ip: ip() })), `attempt ${n + 1}`).toMatchObject({ status: 503, code: "mode_off" });
    }
    pause.mockRestore();
    const refused = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    expect(codeOf(refused)).toMatchObject({ status: 429, code: "rate_limited" });
    const retryAfterMs = (refused.ok ? undefined : (refused.answer.body as { retryAfterMs?: number }).retryAfterMs)!;
    expect(retryAfterMs).toBeGreaterThan(0);
    expect(retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(Object.keys(refused.ok ? {} : (refused.answer.body as object)).sort()).toEqual(["error", "retryAfterMs"]);
    // Another key is not affected.
    const otherPayer = newAccount();
    const q = h.bought({ payer: otherPayer.address });
    const second = newAccount();
    const { digest: qDigest } = await registered(h, q, second, { payer: otherPayer });
    expect((await h.attachGrantee(q, await h.granteeHeader(q, qDigest, second), { ip: ip() })).ok).toBe(true);
    expect(existsSync(h.recordFile(p))).toBe(false);
  });

  it("the per-address attach rate is shared with payer attaches and charged before authentication", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const perAddress = VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress;
    const address = "192.0.2.77";
    const half = perAddress / 2;
    for (let n = 0; n < half; n += 1) expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, newAccount()), { ip: address }))).toMatchObject({ status: 404 });
    const unknown = h.bought();
    for (let n = 0; n < half; n += 1) expect(codeOf(await h.attach(unknown, { ip: address, credentials: { ownerKey: "not-the-owner" } }))).toMatchObject({ status: 404, code: "purchase_not_found" });
    // The address is spent, for both paths; the grantee's key is not, from another address.
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: address }))).toMatchObject({ status: 429, code: "rate_limited" });
    expect(codeOf(await h.attach(unknown, { ip: address }))).toMatchObject({ status: 429, code: "rate_limited" });
    expect((await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() })).ok).toBe(true);
  });

  it("concurrent sessions never exceed the pools — per grantee key 1, per payer 1, per address 1, the total — and every unit is back after every exit", async () => {
    const h = await setup((harness) => {
      harness.config = { ...harness.config, verifierSessions: 3 };
    });
    const limits = h.gateway.grantLimitValues;
    expect(limits.concurrent.perGranteeKey).toBe(1);
    const worker = newAccount();
    const payers = [newAccount(), newAccount(), newAccount(), newAccount(), newAccount()];
    const make = async (payer: Account, grantee: Account): Promise<{ p: Purchase; header: (nonce: string) => Promise<string> }> => {
      const p = h.bought({ payer: payer.address });
      const { digest } = await registered(h, p, grantee, { payer });
      return { p, header: (nonce) => h.granteeHeader(p, digest, grantee, { nonce: nonce.repeat(32) }) };
    };
    const noCapacity = { status: 429, code: "no_capacity", body: { error: "no_capacity", retryAfterMs: 10_000 } };

    // The grantee key: one worker with grants from two payers holds one session.
    const a = await make(payers[0]!, worker);
    const b = await make(payers[1]!, worker);
    const first = await h.attachGrantee(a.p, await a.header("1"), { ip: ip() });
    if (!first.ok) throw new Error("not attached");
    expect(codeOf(await h.attachGrantee(b.p, await b.header("2"), { ip: ip() }))).toEqual(noCapacity);
    expect(existsSync(h.recordFile(b.p))).toBe(false);
    // The payer: one payer who hired two workers holds one session — also against its own attach.
    const c = await make(payers[0]!, newAccount());
    expect(codeOf(await h.attachGrantee(c.p, await c.header("3"), { ip: ip() }))).toEqual(noCapacity);
    const own = h.bought({ payer: payers[0]!.address });
    expect(codeOf(await h.attach(own, { signer: payers[0]!, ip: ip() }))).toMatchObject({ status: 429, code: "no_capacity" });
    // The address.
    const d = await make(payers[2]!, newAccount());
    const sharedAddress = "192.0.2.50";
    const second = await h.attachGrantee(d.p, await d.header("4"), { ip: sharedAddress });
    if (!second.ok) throw new Error("not attached");
    const e = await make(payers[3]!, newAccount());
    expect(codeOf(await h.attachGrantee(e.p, await e.header("5"), { ip: sharedAddress }))).toEqual(noCapacity);
    // The total (3): a third session fills it; a fourth, new in every other respect, is refused.
    const third = await h.attachGrantee(e.p, await e.header("6"), { ip: ip() });
    if (!third.ok) throw new Error("not attached");
    const f = await make(payers[4]!, newAccount());
    expect(codeOf(await h.attachGrantee(f.p, await f.header("7"), { ip: ip() }))).toEqual(noCapacity);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 3 });
    expect(h.gateway.grantLoad.granteeSessions).toBe(3);
    await until(() => h.verifier.accepts === 3);
    await turns();
    expect(h.dials).toHaveLength(3);

    // Every exit returns every unit: the key's, the payer's, the address's, the total's.
    for (const session of [first, second, third]) {
      session.verifier.destroy();
      session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      session.releaseCapacity();
    }
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.gateway.grantLoad.granteeSessions).toBe(0);
    expect((await h.attachGrantee(b.p, await b.header("8"), { ip: ip() })).ok).toBe(true);
    expect((await h.attachGrantee(c.p, await c.header("9"), { ip: sharedAddress })).ok).toBe(true);
    expect((await h.attachGrantee(f.p, await f.header("a"), { ip: ip() })).ok).toBe(true);
    expect(h.gateway.sessionLoad.sessions).toBe(3);
    await until(() => h.verifier.accepts === 6);
  });

  it("the pending-authentication pool is shared and returned: grantee attaches held in their facts read fill the per-address places, and leave none behind", async () => {
    const h = await setup();
    const address = "192.0.2.60";
    const perAddress = VERIFIER_SESSION_LIMITS.pendingPerAddress;
    const held = gate();
    const pending: Promise<AttachSessionResult>[] = [];
    const payers: Account[] = [];
    for (let n = 0; n < perAddress + 1; n += 1) payers.push(newAccount());
    const made: { p: Purchase; header: string }[] = [];
    for (const payer of payers) {
      const p = h.bought({ payer: payer.address });
      const grantee = newAccount();
      const { digest } = await registered(h, p, grantee, { payer });
      made.push({ p, header: await h.granteeHeader(p, digest, grantee) });
    }
    for (const { p } of made) h.factsWait.set(p.paymentId, held.wait);
    for (const { p, header } of made.slice(0, perAddress)) pending.push(h.attachGrantee(p, header, { ip: address }));
    await until(() => h.gateway.sessionLoad.pending === perAddress);
    const over = made[perAddress]!;
    expect(codeOf(await h.attachGrantee(over.p, over.header, { ip: address }))).toMatchObject({ status: 429, code: "rate_limited" });
    held.open();
    const results = await Promise.all(pending);
    // One address holds one session: the first is attached, the others find no capacity. Nothing stays pending.
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
  });
});

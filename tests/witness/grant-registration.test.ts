/**
 * WET-2 (registration part) and the registration rows of WET-5 (specs/worker-executor-design.md 13):
 * `POST /v1/verifier-grants` — design 3.3 and 5.1, step by step.
 *
 * Registration is not the claim: every case asserts zero Verifier accepts, zero dials, zero session capacity and no
 * session or execution record, counted outside the code under test. The clock is the harness's; keys are generated
 * per run.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { encodeGranteeRequest, GRANT_UPGRADE_TOKEN, grantBody, grantViewBody, HEADER_GRANT_SESSION_REQUEST, parseGrantError, parseGrantJson, parseGrantView, type ExecutionGrant, type GrantView } from "../../packages/protocol/src/execution-grant.js";
import { sessionRequestText } from "../../packages/protocol/src/verifier-session.js";
import { sha256Hex } from "../../packages/protocol/src/witness.js";
import { VERIFIER_SESSION_LIMITS, type Answer, type AttachSessionResult } from "../../witness/src/gateway.js";
import { GRANT_RECORD_VERSION } from "../../witness/src/grant-store.js";
import { FrontHarness, grantHarness, newAccount, readGrantRecord, turns, until, type Account, type RawResponse } from "./front-harness.js";
import { ORIGIN, OTHER, PAYER, type Purchase } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });

const open: FrontHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const h of open.splice(0)) await h.cleanup();
});

async function setup(configure: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  const h = await grantHarness(configure);
  open.push(h);
  return h;
}

function codeOf(result: AttachSessionResult | Answer): { status: number; code: unknown } {
  const answer = "ok" in result ? (result.ok ? { status: 101, body: {} } : result.answer) : result;
  return { status: answer.status, code: (answer.body as Record<string, unknown>)["error"] };
}

function viewOf(answer: Answer, status?: number): GrantView {
  if (status === undefined) expect([200, 201]).toContain(answer.status);
  else expect(answer.status).toBe(status);
  const parsed = parseGrantView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

let addresses = 0;
/** A client address nobody has used yet. */
const ip = (): string => `198.18.${Math.floor(addresses / 250)}.${1 + (addresses++ % 250)}`;

/** Nothing connected, nothing held, no claim of `p`, and S ran nothing. */
async function expectNoClaim(h: FrontHarness, purchases: readonly Purchase[] = []): Promise<void> {
  await turns();
  expect(h.dials).toEqual([]);
  expect(h.verifier.accepts).toBe(0);
  expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
  for (const p of purchases) {
    expect(existsSync(h.recordFile(p))).toBe(false);
    expect(h.store.read(p.paymentId)).toBeUndefined();
  }
  await h.scheduler.drain();
  expect(h.runs()).toEqual([]);
}

/** A claim of `p` that connects nothing: the grantee's attach, lapsing at the re-check after its claim is durable. */
async function claimWithoutDial(h: FrontHarness, p: Purchase, digest: string, worker: Account): Promise<void> {
  // The request ends well before any grant of these tests does (a request may not outlive its grant).
  const result = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { expiresAtMs: h.now() + 10_000 }), { ip: ip(), clientAlive: () => false });
  expect(codeOf(result)).toEqual({ status: 409, code: "claim_lapsed" });
}

describe("WET-2: creation [WG-4, WG-5, WT-10]", () => {
  it("201 with the view; one record with the grant's bound fields and no signature; no claim, no capacity, no accept; the caller's credentials in memory only", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const before = h.now();
    const answer = await h.register(p, grant, { ip: ip() });
    const view = viewOf(answer, 201);
    const digest = h.grantDigest(grant);
    expect(view).toEqual({ version: "subetha-grant-view-v1", paymentId: p.paymentId, grantSha256: digest, grantee: worker.address, expiresAtMs: grant.expiresAtMs, status: "registered", registeredAtMs: view.registeredAtMs, witness: { origin: ORIGIN, routerRecipient: view.witness.routerRecipient } });
    expect(view.registeredAtMs).toBeGreaterThanOrEqual(before);
    expect(view.registeredAtMs).toBeLessThanOrEqual(h.now());

    // The record: exactly the permitted fields.
    expect(readdirSync(h.grants.grantsDir)).toHaveLength(1);
    const record = readGrantRecord(h, p);
    expect(record).toEqual({ version: GRANT_RECORD_VERSION, paymentId: p.paymentId, orderId: p.orderId, intentSha256: p.intentSha256, finalOrderSha256: p.finalOrderSha256, grantSha256: digest, grantee: worker.address, payer: PAYER.address, nonce: grant.nonce, expiresAtMs: grant.expiresAtMs, registeredAtMs: view.registeredAtMs });
    const onDisk = readFileSync(h.grantRecordFile(p), "utf8");
    expect(onDisk).not.toContain(grant.payerSignature);
    expect(onDisk).not.toContain(grant.payerSignature.slice(2));
    expect(onDisk).not.toContain(p.owner.ownerKey);
    expect(onDisk).not.toContain(p.owner.token);

    // Not the claim: the payer's own paths are exactly as before, and nothing was connected or reserved.
    await expectNoClaim(h, [p]);
    expect(codeOf(await h.view(p))).toEqual({ status: 404, code: "session_not_found" });
    expect(codeOf(await h.get(p))).toEqual({ status: 404, code: "execution_not_found" });
    expect(h.gateway.grantLoad).toEqual({ credentials: 1, openRegistrations: 1, granteeSessions: 0 });
    // The owner's read agrees.
    expect(viewOf(await h.grantView(p), 200)).toEqual(view);
  });

  it("over HTTP: 201 and 200 with the canonical view body; the exact refusals of the request's shape; a grantee's signature is not a credential [WF-4]", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const digest = h.grantDigest(grant);
    const granteeHeader = await h.granteeHeader(p, digest, worker);
    const read = (response: RawResponse | undefined): { status: number; body: string; json: unknown } => {
      if (response === undefined) throw new Error("no response");
      return { status: response.status, body: response.after().toString("utf8"), json: response.json() };
    };
    const refusal = (response: RawResponse | undefined): [number, unknown] => {
      const answer = read(response);
      const json = parseGrantJson(answer.body);
      // The requester's own reader accepts every refusal as an envelope of this path family.
      if (json.ok) expect(parseGrantError(answer.status, json.value)).toBeDefined();
      return [answer.status, answer.json];
    };

    // Without Router credentials: 401, on both owner routes — also with a grantee's request header in their place.
    expect(refusal(await h.httpRegister(port, p, grant, { credentials: null, ip: ip() }))).toEqual([401, { error: "unauthorized" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { credentials: null, ip: ip(), more: [[HEADER_GRANT_SESSION_REQUEST, granteeHeader]] }))).toEqual([401, { error: "unauthorized" }]);
    expect(refusal(await h.httpGrantView(port, p, { credentials: null, ip: ip() }))).toEqual([401, { error: "unauthorized" }]);
    expect(refusal(await h.httpGrantView(port, p, { credentials: null, ip: ip(), more: [[HEADER_GRANT_SESSION_REQUEST, granteeHeader]] }))).toEqual([401, { error: "unauthorized" }]);
    // As an upgrade (what a grantee's client would send): still 401, and with the owner's credentials 400.
    const upgrade: [string, string][] = [["upgrade", GRANT_UPGRADE_TOKEN]];
    const asUpgrade = (await h.httpGrantView(port, p, { credentials: null, ip: ip(), more: [...upgrade, [HEADER_GRANT_SESSION_REQUEST, granteeHeader]] }))!;
    expect([asUpgrade.status, asUpgrade.json()]).toEqual([401, { error: "unauthorized" }]);
    expect(refusal(await h.httpGrantView(port, p, { ip: ip(), more: [[HEADER_GRANT_SESSION_REQUEST, granteeHeader]] }))).toEqual([400, { error: "grant_invalid" }]);
    // The body's shape.
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), contentType: "text/plain" }))).toEqual([400, { error: "grant_invalid" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), contentType: null }))).toEqual([400, { error: "grant_invalid" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), body: ` ${grantBody(grant)}` }))).toEqual([400, { error: "grant_invalid" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), body: JSON.stringify({ ...grant, verifierAddress: "127.0.0.1:1" }) }))).toEqual([400, { error: "grant_invalid" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), body: "x".repeat(2049) }))).toEqual([400, { error: "grant_invalid" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), more: [["x-router-owner-key", p.owner.ownerKey]] }))).toEqual([400, { error: "grant_invalid" }]);
    expect(refusal(await h.httpRegister(port, p, grant, { ip: ip(), credentials: { ownerKey: "not-the-owner" } }))).toEqual([404, { error: "purchase_not_found" }]);
    expect(existsSync(h.grantRecordFile(p))).toBe(false);

    const created = read(await h.httpRegister(port, p, grant, { ip: ip() }));
    expect(created.status).toBe(201);
    const view = viewOf({ status: 201, body: created.json });
    expect(created.body).toBe(grantViewBody(view));
    const replayed = read(await h.httpRegister(port, p, grant, { ip: ip() }));
    expect([replayed.status, replayed.body]).toEqual([200, created.body]);
    const got = read(await h.httpGrantView(port, p, { ip: ip() }));
    expect([got.status, got.body]).toEqual([200, created.body]);
    // Not this path family.
    const other = (await h.httpGrantView(port, "pay-x", { ip: ip(), credentials: null }))!;
    expect(other.status).toBe(401);
    await expectNoClaim(h, [p]);
  });
});

describe("WET-2: every refusal of design 3.3, with zero accepts, zero capacity, no claim and no registration", () => {
  interface Case {
    readonly name: string;
    readonly status: number;
    readonly code: string;
    /** Changes the harness or the purchase before the grant is built. */
    readonly arrange?: (h: FrontHarness, p: Purchase) => void | Promise<void>;
    readonly grant?: (h: FrontHarness, p: Purchase, grantee: string) => Promise<ExecutionGrant>;
    readonly send?: (h: FrontHarness, p: Purchase, grant: ExecutionGrant) => Promise<Answer>;
    /** A record of the purchase's claim exists by design in this case. */
    readonly claimed?: boolean;
  }
  const otherProfile = "restricted-feed";
  const cases: readonly Case[] = [
    { name: "credential headers missing", status: 401, code: "unauthorized", send: (h, _p, grant) => h.gateway.registerGrant({ body: Buffer.from(grantBody(grant)), headers: {}, ip: ip() }) },
    { name: "an authorization that is not a bearer token", status: 401, code: "unauthorized", send: (h, p, grant) => h.gateway.registerGrant({ body: Buffer.from(grantBody(grant)), headers: { ...h.headers(p), authorization: "Basic abc" }, ip: ip() }) },
    { name: "no owner key", status: 401, code: "unauthorized", send: (h, p, grant) => h.gateway.registerGrant({ body: Buffer.from(grantBody(grant)), headers: { ...h.headers(p), ownerKey: undefined }, ip: ip() }) },
    { name: "a body that is not the canonical JSON of a grant", status: 400, code: "grant_invalid", send: (h, p, grant) => h.register(p, grant, { ip: ip(), body: Buffer.from(JSON.stringify(grant, null, 1)) }) },
    { name: "a grant with a key the contract does not have", status: 400, code: "grant_invalid", send: (h, p, grant) => h.register(p, grant, { ip: ip(), body: Buffer.from(JSON.stringify({ ...grant, scope: "all" })) }) },
    { name: "an empty body", status: 400, code: "grant_invalid", send: (h, p, grant) => h.register(p, grant, { ip: ip(), body: new Uint8Array() }) },
    { name: "the grant's expiry passed", status: 400, code: "signature_expired", grant: (h, p, grantee) => h.grant(p, grantee, { expiresAtMs: h.now() - 1 }) },
    { name: "the grant's expiry more than 120 s ahead", status: 400, code: "signature_expired", grant: (h, p, grantee) => h.grant(p, grantee, { expiresAtMs: h.now() + 121_000 }) },
    { name: "an unknown purchase", status: 404, code: "purchase_not_found", grant: (h, p, grantee) => h.grant(p, grantee, { paymentId: "pay-nobody-bought-it" }) },
    { name: "not the caller's purchase (another owner key)", status: 404, code: "purchase_not_found", send: (h, p, grant) => h.register(p, grant, { ip: ip(), credentials: { ownerKey: "another-owner-key" } }) },
    { name: "not the caller's purchase (another principal)", status: 404, code: "purchase_not_found", send: (h, p, grant) => h.register(p, grant, { ip: ip(), credentials: { principalId: "someone-else" } }) },
    { name: "signed by another key", status: 403, code: "payer_mismatch", grant: (h, p, grantee) => h.grant(p, grantee, { signer: OTHER }) },
    { name: "signed by the grantee itself", status: 403, code: "payer_mismatch", grant: async (h, p) => { const self = newAccount(); return h.grant(p, self.address, { signer: self }); } },
    { name: "signed for another witness", status: 403, code: "payer_mismatch", grant: (h, p, grantee) => h.grant(p, grantee, { origin: "https://other-witness.example.com" }) },
    { name: "a payer's session request signature in place of a grant", status: 403, code: "payer_mismatch", grant: (h, p, grantee) => h.grant(p, grantee, { signedText: sessionRequestText({ witnessOrigin: ORIGIN, paymentId: p.paymentId, orderId: p.orderId, intentSha256: p.intentSha256, finalOrderSha256: p.finalOrderSha256, nonce: "a".repeat(32), expiresAtMs: h.now() + 60_000 }) }) },
    { name: "another order id", status: 409, code: "order_mismatch", grant: (h, p, grantee) => h.grant(p, grantee, { orderId: `${"0".repeat(32)}${"7".repeat(32)}` }) },
    { name: "another intent digest", status: 409, code: "order_mismatch", grant: (h, p, grantee) => h.grant(p, grantee, { intentSha256: sha256Hex("another intent") }) },
    { name: "another final-order digest", status: 409, code: "final_order_mismatch", grant: (h, p, grantee) => h.grant(p, grantee, { finalOrderSha256: sha256Hex("another order") }) },
    { name: "a purchase that is not awaiting its session", status: 409, code: "purchase_not_executable", arrange: (h, p) => h.facts.update(p.paymentId, { status: "delivered_private" as never }) },
    { name: "a purchase in another TLS mode", status: 409, code: "purchase_not_executable", arrange: (h, p) => h.facts.update(p.paymentId, { tlsMode: "mpc" as never }) },
    { name: "the session deadline too close", status: 409, code: "deadline_too_close", arrange: (h, p) => h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 14_999, credentialExpiresAt: h.now() + 600_000 } }), grant: (h, p, grantee) => h.grant(p, grantee, { expiresAtMs: h.now() + 10_000 }) },
    { name: "the credential's expiry too close", status: 409, code: "deadline_too_close", arrange: (h, p) => h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 600_000, credentialExpiresAt: h.now() + 14_999 } }), grant: (h, p, grantee) => h.grant(p, grantee, { expiresAtMs: h.now() + 10_000 }) },
    { name: "a grant that outlives the session deadline", status: 409, code: "deadline_too_close", arrange: (h, p) => h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 30_000, credentialExpiresAt: h.now() + 600_000 } }) },
    { name: "a grant that outlives the credential", status: 409, code: "deadline_too_close", arrange: (h, p) => h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 600_000, credentialExpiresAt: h.now() + 30_000 } }) },
    { name: "the purchase already has a session (the payer attached) and no registration", status: 409, code: "session_exists", claimed: true, arrange: async (h, p) => { expect((await h.attach(p, { ip: ip(), clientAlive: () => false })).ok).toBe(false); } },
    { name: "the purchase already has an execution and no registration", status: 409, code: "execution_exists", claimed: true, arrange: async (h, p) => { h.facts.update(p.paymentId, { deadlines: { sessionBy: h.now() + 600_000, credentialExpiresAt: h.now() + 600_000 } }); expect((await h.post(p, await h.request(p))).status).toBe(202); await h.scheduler.drain(); } },
    { name: "the Router unreachable", status: 503, code: "final_order_unavailable", arrange: (h) => { h.facts.unreachable = true; } },
    { name: "a purchase without a recorded payer", status: 503, code: "final_order_unavailable", arrange: (h, p) => h.facts.without(p.paymentId, "payer") },
    { name: "a purchase whose final order S cannot derive", status: 503, code: "final_order_unavailable", arrange: (h, p) => h.facts.without(p.paymentId, "finalOrderB64") },
    { name: "the Router refuses the facts of an owned purchase", status: 503, code: "final_order_unavailable", arrange: (h, p) => { h.facts.refusals.set(p.paymentId, "facts_not_available"); } },
    { name: "the pause file says pause", status: 503, code: "mode_off", arrange: (h) => h.writePause("pause") },
    { name: "a restricted profile and a payer that is not listed", status: 503, code: "mode_off", arrange: (h, p) => h.facts.update(p.paymentId, { profileId: otherProfile }) },
  ];

  for (const c of cases) {
    it(`${c.status} ${c.code}: ${c.name}`, async () => {
      const h = await setup((harness) => {
        harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile, restrictedProfiles: [otherProfile], catalogue: { version: "test-2", profiles: [{ inbound: [{ profileId: otherProfile, restricted: true }] }] } };
      });
      const p = h.bought();
      const worker = newAccount();
      await c.arrange?.(h, p);
      const runsBefore = h.runs().length;
      const acceptsBefore = h.verifier.accepts;
      const grant = await (c.grant ?? ((harness, purchase, grantee) => harness.grant(purchase, grantee)))(h, p, worker.address);
      const answer = await (c.send ?? ((harness, purchase, g) => harness.register(purchase, g, { ip: ip() })))(h, p, grant);
      expect(answer.body).toEqual({ error: c.code });
      expect(answer.status).toBe(c.status);

      // No registration, and nothing held for one.
      expect(readdirSync(h.grants.grantsDir)).toEqual([]);
      expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
      await turns();
      expect(h.verifier.accepts).toBe(acceptsBefore);
      expect(h.dials).toEqual([]);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      await h.scheduler.drain();
      expect(h.runs().length).toBe(runsBefore);
      if (c.claimed !== true) {
        expect(existsSync(h.recordFile(p))).toBe(false);
        expect(h.store.read(p.paymentId)).toBeUndefined();
      }
      // The owner's read: no registration, authoritatively — when it can be said at all.
      h.removePause();
      h.facts.unreachable = false;
      if (c.status !== 404 && c.status !== 401) expect(codeOf(await h.grantView(p))).toEqual({ status: 404, code: "grant_not_found" });
      // Nobody can attach under a grant that was refused.
      const attach = await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest({ ...grant, paymentId: p.paymentId }), worker), { ip: ip() });
      expect(codeOf(attach)).toEqual({ status: 404, code: "grant_not_registered" });
      expect(h.verifier.accepts).toBe(acceptsBefore);
    });
  }

  it("the mode off, a gateway that is not ready, and a fatal one: 503 mode_off, nothing registered", async () => {
    const off = await setup((harness) => {
      harness.config = { ...harness.config, workerExecutor: false };
    });
    const p = off.bought();
    expect(codeOf(await off.gateway.registerGrant({ body: Buffer.from(grantBody(await off.grant(p, newAccount().address))), headers: off.headers(p), ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await off.gateway.readGrant({ paymentId: p.paymentId, headers: off.headers(p), ip: ip() }))).toEqual({ status: 404, code: "grant_not_found" });

    const h = await setup();
    const q = h.bought();
    const grant = await h.grant(q, newAccount().address);
    const unstarted = h.build();
    expect(codeOf(await unstarted.registerGrant({ body: Buffer.from(grantBody(grant)), headers: h.headers(q), ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await unstarted.readGrant({ paymentId: q.paymentId, headers: h.headers(q), ip: ip() }))).toEqual({ status: 500, code: "internal" });
    expect((await unstarted.start()).ok).toBe(true);
    unstarted.cleanupFailed();
    expect(unstarted.fatal).toBe("executor_cleanup_failed");
    expect(codeOf(await h.register(q, grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.grantView(q))).toEqual({ status: 500, code: "internal" });
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
  });
});

describe("WET-2: the authentication budget of a registration (design 5.1 step 2)", () => {
  it("a facts read that outlasts the budget is answered 503 final_order_unavailable; the late read registers nothing and charges nothing; the pending unit is back", async () => {
    const h = await setup((harness) => {
      harness.authBudgetMs = 1_000;
    });
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    let release!: () => void;
    h.factsWait.set(p.paymentId, new Promise<void>((resolve) => (release = resolve)));
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 503, code: "final_order_unavailable" });
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    release();
    await until(() => h.factsDone.includes(p.paymentId));
    await turns(20);
    // The caller was told it failed: nothing may exist that it does not know of.
    expect(charge).not.toHaveBeenCalled();
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    h.factsWait.clear();
    expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
    await expectNoClaim(h, [p]);
  });
});

describe("WET-2: the step order of design 5.1 — the earliest failing step answers", () => {
  it("ownership before everything about the grant; an existing claim before the expiry; the expiry before the pause; the pause before the purchase's state; then order, signer, final order; the limits last", async () => {
    const h = await setup((harness) => {
      harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile };
    });
    const worker = newAccount();
    const send = async (p: Purchase, grant: ExecutionGrant, credentials: Record<string, string> = {}): Promise<unknown> => codeOf(await h.register(p, grant, { ip: ip(), credentials })).code;
    const expired = { expiresAtMs: h.now() - 1 };

    // 3 before 5: an expired grant, wrong in every later way, for a purchase the caller does not own.
    const p = h.bought();
    expect(await send(p, await h.grant(p, worker.address, { ...expired, signer: OTHER, orderId: `${"0".repeat(32)}${"7".repeat(32)}` }), { ownerKey: "another" })).toBe("purchase_not_found");
    // 4 before 5: the purchase is claimed.
    const claimedPurchase = h.bought();
    expect((await h.attach(claimedPurchase, { ip: ip(), clientAlive: () => false })).ok).toBe(false);
    expect(await send(claimedPurchase, await h.grant(claimedPurchase, worker.address, expired))).toBe("session_exists");
    // 5 before 6.
    h.writePause("pause");
    expect(await send(p, await h.grant(p, worker.address, expired))).toBe("signature_expired");
    // 6 before 7.
    h.facts.update(p.paymentId, { status: "delivered_private" as never });
    expect(await send(p, await h.grant(p, worker.address))).toBe("mode_off");
    h.removePause();
    // 7 before 8.
    expect(await send(p, await h.grant(p, worker.address, { intentSha256: sha256Hex("x") }))).toBe("purchase_not_executable");
    h.facts.update(p.paymentId, { status: "awaiting_session" });
    // 8 before 9.
    expect(await send(p, await h.grant(p, worker.address, { intentSha256: sha256Hex("x"), signer: OTHER }))).toBe("order_mismatch");
    // 9 before 10.
    expect(await send(p, await h.grant(p, worker.address, { signer: OTHER, finalOrderSha256: sha256Hex("y") }))).toBe("payer_mismatch");
    // 10 before 4a: with the payer's two open registrations taken, a wrong final order is still the answer.
    for (const taken of [h.bought(), h.bought()]) expect((await h.register(taken, await h.grant(taken, newAccount().address), { ip: ip() })).status).toBe(201);
    expect(await send(p, await h.grant(p, worker.address, { finalOrderSha256: sha256Hex("y") }))).toBe("final_order_mismatch");
    expect(await send(p, await h.grant(p, worker.address))).toBe("rate_limited");
    expect(existsSync(h.grantRecordFile(p))).toBe(false);
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });
});

describe("WET-2: creation versus retrieval [WG-6]", () => {
  it("the identical grant replayed before the attach, while attached, after the end and after the expiry: the same registration with its current status; nothing renewed, charged, stored or re-armed", async () => {
    const h = await setup((harness) => {
      harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile };
    });
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const digest = h.grantDigest(grant);
    const created = viewOf(await h.register(p, grant, { ip: ip() }), 201);
    const bytes = readFileSync(h.grantRecordFile(p));
    const identity = { paymentId: p.paymentId, grantSha256: digest, grantee: worker.address, expiresAtMs: grant.expiresAtMs, registeredAtMs: created.registeredAtMs };
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    const publish = vi.spyOn(h.grants, "register");
    const factsBefore = (): number => h.factsStarted.length;

    const replay = async (): Promise<GrantView> => {
      const reads = factsBefore();
      // From another address, by another route to the same owner, some time later: still a retrieval.
      h.offsetMs += 1_000;
      const view = viewOf(await h.register(p, grant, { ip: ip() }), 200);
      expect(view).toMatchObject(identity);
      // The one facts read is the ownership check of this request; the record is byte for byte what it was.
      expect(factsBefore() - reads).toBe(1);
      expect(readFileSync(h.grantRecordFile(p)).equals(bytes)).toBe(true);
      expect(readdirSync(h.grants.grantsDir)).toHaveLength(1);
      expect(viewOf(await h.grantView(p), 200)).toEqual(view);
      return view;
    };

    // Before any attach — also while paused: a retrieval is never refused.
    expect((await replay()).status).toBe("registered");
    h.writePause("pause");
    expect((await replay()).status).toBe("registered");
    h.removePause();
    expect(h.gateway.grantLoad).toEqual({ credentials: 1, openRegistrations: 1, granteeSessions: 0 });
    // While attached.
    const session = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    expect(await replay()).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "attached" } });
    // After the end.
    session.verifier.destroy();
    session.onEnd("verifier_closed", { toVerifier: 3, fromVerifier: 4 });
    expect(await replay()).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "closed", end: { reason: "verifier_closed" }, bytes: { toVerifier: 3, fromVerifier: 4 } } });
    // After the grant's expiry: a claim stays a claim.
    h.offsetMs += 120_000;
    expect(await replay()).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "closed" } });
    // A retrieval charged nothing, published nothing and re-supplied no credential.
    expect(charge).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    await turns();
    expect(h.verifier.accepts).toBe(1);
  });

  it("a registration that was never attached under lapses with the grant: replayed, it is `lapsed`, unusable, and not renewed", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address, { expiresAtMs: h.now() + 20_000 });
    const created = viewOf(await h.register(p, grant, { ip: ip() }), 201);
    h.offsetMs += 20_000;
    const replayed = viewOf(await h.register(p, grant, { ip: ip() }), 200);
    expect(replayed).toEqual({ ...created, status: "lapsed" });
    expect(viewOf(await h.grantView(p), 200)).toEqual(replayed);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    // Never turned back into a usable one: the grantee is a stranger to it now, and a new grant is refused.
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest(grant), worker), { ip: ip() }))).toEqual({ status: 404, code: "grant_not_registered" });
    const renewed = await h.grant(p, worker.address, { nonce: "f".repeat(32) });
    const refusal = await h.register(p, renewed, { ip: ip() });
    expect(codeOf(refusal)).toEqual({ status: 409, code: "grant_exists" });
    expect((refusal.body as { view: GrantView }).view).toEqual(replayed);
    await expectNoClaim(h, [p]);
  });

  it("a different grant for a purchase that has one — another grantee, another nonce, another expiry — is 409 grant_exists with the view of the one on record; the record is not touched", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const created = viewOf(await h.register(p, grant, { ip: ip() }), 201);
    const bytes = readFileSync(h.grantRecordFile(p));
    const others = [await h.grant(p, newAccount().address), await h.grant(p, worker.address, { nonce: "9".repeat(32) }), await h.grant(p, worker.address, { expiresAtMs: grant.expiresAtMs + 1 })];
    for (const other of others) {
      const refusal = await h.register(p, other, { ip: ip() });
      expect(refusal.status).toBe(409);
      expect(refusal.body).toEqual({ error: "grant_exists", view: created });
      expect(parseGrantError(409, refusal.body)).toMatchObject({ code: "grant_exists" });
    }
    // Also when the different grant is not even validly signed: the answer says what is on record, nothing more.
    expect(codeOf(await h.register(p, await h.grant(p, newAccount().address, { signer: OTHER }), { ip: ip() }))).toEqual({ status: 409, code: "grant_exists" });
    expect(readFileSync(h.grantRecordFile(p)).equals(bytes)).toBe(true);
    expect(h.gateway.grantLoad).toEqual({ credentials: 1, openRegistrations: 1, granteeSessions: 0 });
    await expectNoClaim(h, [p]);
  });
});

describe("WET-2: no signature, token or owner key in any record, error body or log [WT-10]", () => {
  it("across registration, retrieval, every kind of refusal, the attach, the view and a restart", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    // An owner whose credential values are recognisable.
    const owner = { principalId: "principal-MARKER-p1", token: "TOKEN-MARKER-7c1e55aa", ownerKey: "OWNERKEY-MARKER-93bd02f1" };
    h.facts.purchases.get(p.paymentId)!.owner = owner;
    const purchase: Purchase = { ...p, owner };
    const worker = newAccount();
    const grant = await h.grant(purchase, worker.address);
    const digest = h.grantDigest(grant);
    const bodies: string[] = [];
    const keep = (answer: Answer | AttachSessionResult): void => {
      bodies.push(JSON.stringify("ok" in answer ? (answer.ok ? {} : answer.answer.body) : answer.body));
    };
    const keepRaw = (response: RawResponse | undefined): void => {
      if (response !== undefined) bodies.push(`${response.head}${response.after().toString("latin1")}`);
    };

    // Refusals first (each carries the credentials or a signature in its request).
    keep(await h.register(purchase, await h.grant(purchase, worker.address, { signer: OTHER }), { ip: ip() }));
    keep(await h.register(purchase, await h.grant(purchase, worker.address, { expiresAtMs: h.now() - 1 }), { ip: ip() }));
    keep(await h.register(purchase, grant, { ip: ip(), credentials: { ownerKey: "OWNERKEY-MARKER-wrong" } }));
    keepRaw(await h.httpRegister(port, purchase, grant, { ip: ip(), body: `${grantBody(grant)} ` }));
    // Creation, retrieval, a different grant, the view.
    keepRaw(await h.httpRegister(port, purchase, grant, { ip: ip() }));
    keep(await h.register(purchase, grant, { ip: ip() }));
    keep(await h.register(purchase, await h.grant(purchase, newAccount().address), { ip: ip() }));
    keepRaw(await h.httpGrantView(port, purchase, { ip: ip() }));
    // Grantee attaches: a stranger's, a malformed one, the grantee's own, a second one.
    const strangerRequest = await h.granteeRequest(purchase, digest, newAccount());
    keepRaw(await h.httpGranteeAttach(port, purchase, await h.granteeHeader(purchase, digest, newAccount()), { ip: ip() }));
    keepRaw(await h.httpGranteeAttach(port, purchase, "not-a-request", { ip: ip() }));
    const request = await h.granteeRequest(purchase, digest, worker);
    const attached = (await h.httpGranteeAttach(port, purchase, encodeGranteeRequest(request), { ip: ip() }))!;
    expect(attached.status).toBe(101);
    keepRaw(attached);
    keepRaw(await h.httpGranteeAttach(port, purchase, await h.granteeHeader(purchase, digest, worker, { nonce: "d".repeat(32) }), { ip: ip() }));
    keep(await h.grantView(purchase));
    attached.socket.destroy();
    await until(() => h.gateway.sessionLoad.sessions === 0);
    // A restart, and the reads after it.
    expect((await h.build().start()).ok).toBe(true);
    keep(await h.grantView(purchase));
    keep(await h.register(purchase, grant, { ip: ip() }));

    const markers = [owner.token, owner.ownerKey, "OWNERKEY-MARKER", "TOKEN-MARKER", grant.payerSignature, grant.payerSignature.slice(2), request.granteeSignature, request.granteeSignature.slice(2), strangerRequest.granteeSignature.slice(2)];
    const files = h.files(h.dataDir);
    expect(files.length).toBeGreaterThanOrEqual(2);
    const haystacks: [string, string][] = [...files.map((file): [string, string] => [file, readFileSync(file, "latin1")]), ["logs", h.logs.join("\n")], ["bodies", bodies.join("\n")]];
    // The search itself works: what must be there is found.
    expect(h.logs.join("\n")).toContain("grant_registered");
    expect(bodies.join("\n")).toContain(digest);
    expect(haystacks.some(([, text]) => text.includes(worker.address))).toBe(true);
    for (const [name, text] of haystacks) {
      for (const marker of markers) expect(text.includes(marker), `${marker.slice(0, 16)}… in ${name}`).toBe(false);
    }
  });
});

describe("WET-5: the limits of design 5.4 on registrations, each by its enforced number [WF-5, WT-8]", () => {
  it("registrations per minute per payer: refused at the published number, with a wait, nothing published; other payers unaffected; the window releases it", async () => {
    const h = await setup();
    const perPayer = h.gateway.grantLimitValues.registrationsPerMinute.perPayer;
    expect(perPayer).toBe(6);
    for (let n = 0; n < perPayer; n += 1) {
      const p = h.bought();
      const worker = newAccount();
      const grant = await h.grant(p, worker.address, { expiresAtMs: h.now() + 20_000 });
      expect((await h.register(p, grant, { ip: ip() })).status, `registration ${n + 1}`).toBe(201);
      // Claimed at once, so the open-registration count never is what refuses.
      await claimWithoutDial(h, p, h.grantDigest(grant), worker);
    }
    expect(h.gateway.grantLoad.openRegistrations).toBe(0);
    const p = h.bought();
    const refused = await h.register(p, await h.grant(p, newAccount().address), { ip: ip() });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ error: "rate_limited", retryAfterMs: expect.any(Number) });
    expect(Object.keys(refused.body as object).sort()).toEqual(["error", "retryAfterMs"]);
    expect(existsSync(h.grantRecordFile(p))).toBe(false);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    // Another payer is not affected.
    const otherPayer = newAccount();
    const q = h.bought({ payer: otherPayer.address });
    expect((await h.register(q, await h.grant(q, newAccount().address, { signer: otherPayer }), { ip: ip() })).status).toBe(201);
    // After the window.
    h.offsetMs += 60_000;
    expect((await h.register(p, await h.grant(p, newAccount().address), { ip: ip() })).status).toBe(201);
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });

  it("registrations per minute per grantee key: several payers, principals and addresses registering for one key hit that key's limit; the payer refused there has spent nothing of its own", async () => {
    const h = await setup();
    const perKey = h.gateway.grantLimitValues.registrationsPerMinute.perGranteeKey;
    const worker = newAccount();
    for (let n = 0; n < perKey; n += 1) {
      const payer = newAccount();
      const p = h.ownedBy(h.bought({ payer: payer.address }), `principal-${n}`);
      const grant = await h.grant(p, worker.address, { signer: payer });
      expect((await h.register(p, grant, { ip: ip() })).status, `registration ${n + 1}`).toBe(201);
      await claimWithoutDial(h, p, h.grantDigest(grant), worker);
    }
    const payer = newAccount();
    const p = h.ownedBy(h.bought({ payer: payer.address }), "principal-last");
    expect(codeOf(await h.register(p, await h.grant(p, worker.address, { signer: payer }), { ip: ip() }))).toEqual({ status: 429, code: "rate_limited" });
    // All or nothing: that payer registers its full number for other keys.
    for (let n = 0; n < h.gateway.grantLimitValues.registrationsPerMinute.perPayer; n += 1) {
      const q = h.bought({ payer: payer.address });
      const other = newAccount();
      const grant = await h.grant(q, other.address, { signer: payer });
      expect((await h.register(q, grant, { ip: ip() })).status, `other key ${n + 1}`).toBe(201);
      await claimWithoutDial(h, q, h.grantDigest(grant), other);
    }
  });

  it("open registrations per payer and per grantee key: refused at the published number; released at the claim — by any path — and at the grant's expiry", async () => {
    const h = await setup();
    const limits = h.gateway.grantLimitValues.openRegistrations;
    expect(limits).toEqual({ perPayer: 2, perGranteeKey: 2 });
    const payer = newAccount();
    const register = async (signer: Account, worker: Account, expiresInMs = 60_000): Promise<{ p: Purchase; answer: Answer; digest: string; worker: Account }> => {
      const p = h.bought({ payer: signer.address });
      const grant = await h.grant(p, worker.address, { signer, expiresAtMs: h.now() + expiresInMs });
      return { p, answer: await h.register(p, grant, { ip: ip() }), digest: h.grantDigest(grant), worker };
    };
    // Per payer: two open, to two keys; a third is refused.
    const first = await register(payer, newAccount());
    const second = await register(payer, newAccount(), 30_000);
    expect([first.answer.status, second.answer.status]).toEqual([201, 201]);
    const third = await register(payer, newAccount());
    expect(third.answer.status).toBe(429);
    expect((third.answer.body as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
    expect(existsSync(h.grantRecordFile(third.p))).toBe(false);
    expect(h.gateway.grantLoad.openRegistrations).toBe(2);
    // Released at the claim, by each path: the grantee's attach, the payer's own attach, a witness execution.
    await claimWithoutDial(h, first.p, first.digest, first.worker);
    const fourth = await register(payer, newAccount());
    expect(fourth.answer.status).toBe(201);
    expect((await register(payer, newAccount())).answer.status).toBe(429);
    expect((await h.attach(fourth.p, { signer: payer, ip: ip(), clientAlive: () => false })).ok).toBe(false);
    const fifth = await register(payer, newAccount());
    expect(fifth.answer.status).toBe(201);
    expect((await register(payer, newAccount())).answer.status).toBe(429);
    expect((await h.post(fifth.p, await h.request(fifth.p, { signer: payer }))).status).toBe(202);
    await h.scheduler.drain();
    // Released at the grant's expiry (the second one's, 30 s after it was made), without any call.
    const sixth = await register(payer, newAccount(), 20_000);
    expect(sixth.answer.status).toBe(201);
    expect((await register(payer, newAccount(), 20_000)).answer.status).toBe(429);
    h.offsetMs += 30_000;
    expect(h.gateway.grantLoad.openRegistrations).toBe(0);

    // Per grantee key: two open from two payers; a third payer's is refused, and frees at a claim.
    const worker = newAccount();
    const a = await register(newAccount(), worker);
    const b = await register(newAccount(), worker);
    expect([a.answer.status, b.answer.status]).toEqual([201, 201]);
    const refusedPayer = newAccount();
    expect((await register(refusedPayer, worker)).answer.status).toBe(429);
    await claimWithoutDial(h, a.p, a.digest, worker);
    expect((await register(refusedPayer, worker)).answer.status).toBe(201);
    expect(h.gateway.grantLoad.openRegistrations).toBe(2);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });

  it("unauthenticated requests naming a payer or a grantee key charge their address only: the key's and the payer's budgets are untouched", async () => {
    const h = await setup();
    const limits = h.gateway.grantLimitValues;
    const worker = newAccount();
    const p = h.bought();
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    // Not the owner; not the payer's signature; an expired grant; another order: each names the payer's purchase
    // and the grantee key, twice as often as either budget allows.
    for (let n = 0; n < limits.registrationsPerMinute.perGranteeKey * 2; n += 1) {
      const attempts = [
        h.register(p, await h.grant(p, worker.address), { ip: ip(), credentials: { ownerKey: `guess-${n}` } }),
        h.register(p, await h.grant(p, worker.address, { signer: OTHER }), { ip: ip() }),
        h.register(p, await h.grant(p, worker.address, { expiresAtMs: h.now() - 1 }), { ip: ip() }),
        h.register(p, await h.grant(p, worker.address, { finalOrderSha256: sha256Hex(`o-${n}`) }), { ip: ip() }),
      ];
      for (const answer of await Promise.all(attempts)) expect([400, 403, 404, 409]).toContain(answer.status);
    }
    expect(charge).not.toHaveBeenCalled();
    expect(h.gateway.grantLoad.openRegistrations).toBe(0);
    // The real payer and the key still have everything: the full number of registrations for this key.
    for (let n = 0; n < limits.registrationsPerMinute.perGranteeKey; n += 1) {
      const q = n === 0 ? p : h.bought();
      const grant = await h.grant(q, worker.address);
      expect((await h.register(q, grant, { ip: ip() })).status, `registration ${n + 1}`).toBe(201);
      await claimWithoutDial(h, q, h.grantDigest(grant), worker);
    }
  });

  it("the pre-authentication rate per address is the session attaches' own pool: registrations and payer attaches from one address spend it together; a refused request is charged to nothing else", async () => {
    const h = await setup();
    const perAddress = VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress;
    const address = "192.0.2.201";
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    for (let n = 0; n < perAddress - 1; n += 1) expect(codeOf(await h.register(p, grant, { ip: address, credentials: { ownerKey: `guess-${n}` } }))).toEqual({ status: 404, code: "purchase_not_found" });
    expect(codeOf(await h.attach(h.bought(), { ip: address, credentials: { ownerKey: "guess" } }))).toMatchObject({ status: 404 });
    // Spent: for a registration, for a payer attach and for a grantee attach from this address.
    const refused = await h.register(p, grant, { ip: address });
    expect(refused.status).toBe(429);
    expect(refused.body).toMatchObject({ error: "rate_limited", retryAfterMs: expect.any(Number) });
    expect(codeOf(await h.attach(p, { ip: address }))).toMatchObject({ status: 429, code: "rate_limited" });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest(grant), worker), { ip: address }))).toMatchObject({ status: 429, code: "rate_limited" });
    expect(existsSync(h.grantRecordFile(p))).toBe(false);
    // From another address the same owner registers: neither its payer's nor the key's budget was touched.
    expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
  });

  it("the pre-authentication rate per claimed principal is the session attaches' own value: refused at its number from any address; another principal is not affected", async () => {
    const h = await setup();
    const perPrincipal = VERIFIER_SESSION_LIMITS.attachesPerMinutePerPrincipal;
    const p = h.ownedBy(h.bought(), "busy-principal");
    const grant = await h.grant(p, newAccount().address);
    for (let n = 0; n < perPrincipal; n += 1) expect(codeOf(await h.register(p, grant, { ip: ip(), credentials: { ownerKey: `guess-${n}` } })).status, `request ${n + 1}`).toBe(404);
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 429, code: "rate_limited" });
    expect(existsSync(h.grantRecordFile(p))).toBe(false);
    const q = h.ownedBy(h.bought(), "quiet-principal");
    expect((await h.register(q, await h.grant(q, newAccount().address), { ip: ip() })).status).toBe(201);
    // After the window the busy principal's own purchase registers.
    h.offsetMs += 60_000;
    expect((await h.register(p, await h.grant(p, newAccount().address), { ip: ip() })).status).toBe(201);
  });
});

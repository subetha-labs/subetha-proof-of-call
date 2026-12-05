/**
 * WET-2 (the view part; specs/worker-executor-design.md 3.3, 8.3): `GET /v1/verifier-grants/{paymentId}` and the view
 * a registration replay returns — what the purchase's owner can conclude about its one claim, whoever took it.
 *
 * The five rows of 3.3's table, each read three ways (the `GET`, the identical `POST`, and — unchanged — the v1
 * session view on the old path); the post-dial / pre-`101` boundary for a payer winner (the grantee winner's is in
 * `grant-admission.test.ts`, the killed gateway's in `grant-failures.test.ts`); stores that cannot be read; and who
 * may read at all.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import net from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { grantBody, parseGrantView, type ExecutionGrant, type GrantView } from "../../packages/protocol/src/execution-grant.js";
import { parseVerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { sha256Hex } from "../../packages/protocol/src/witness.js";
import type { Answer, AttachSessionResult } from "../../witness/src/gateway.js";
import { SESSION_RECORD_VERSION, sessionViewOf, type SessionRecord } from "../../witness/src/session-store.js";
import { FrontHarness, gate, grantHarness, newAccount, turns, until, type Account } from "./front-harness.js";
import { ORIGIN, ROUTER_RECIPIENT, type Purchase } from "./harness.js";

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

let addresses = 0;
const ip = (): string => `198.19.${Math.floor(addresses / 250)}.${1 + (addresses++ % 250)}`;

interface Registered {
  readonly h: FrontHarness;
  readonly p: Purchase;
  readonly worker: Account;
  readonly grant: ExecutionGrant;
  readonly digest: string;
  readonly created: GrantView;
}

/** A fresh throwaway account whose EIP-55 spelling has an uppercase letter (so its lowercase spelling is invalid). */
function mixedCaseAccount(): Account {
  for (let i = 0; i < 64; i++) {
    const account = newAccount();
    if (account.address !== account.address.toLowerCase()) return account;
  }
  throw new Error("no key with a mixed-case checksum address in 64 tries");
}

async function registered(h: FrontHarness, options: { expiresInMs?: number; worker?: Account } = {}): Promise<Registered> {
  const p = h.bought();
  const worker = options.worker ?? newAccount();
  const grant = await h.grant(p, worker.address, { expiresAtMs: h.now() + (options.expiresInMs ?? 60_000) });
  const answer = await h.register(p, grant, { ip: ip() });
  expect(answer.status).toBe(201);
  const parsed = parseGrantView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return { h, p, worker, grant, digest: h.grantDigest(grant), created: parsed.value };
}

/**
 * The view as the owner gets it — by `GET` and by replaying the identical registration, which must agree — after the
 * requester's own strict parser; and the old path beside it: the unchanged v1 session view, or its 404.
 */
async function read(r: Registered): Promise<GrantView> {
  const { h, p } = r;
  const got = await h.grantView(p, {}, ip());
  expect(got.status).toBe(200);
  const parsed = parseGrantView(got.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  const replayed = await h.register(p, r.grant, { ip: ip() });
  expect(replayed.status).toBe(200);
  expect(replayed.body).toEqual(got.body);
  // The registration's part never changes.
  expect(parsed.value).toMatchObject({ version: "subetha-grant-view-v1", paymentId: p.paymentId, grantSha256: r.digest, grantee: r.worker.address, expiresAtMs: r.grant.expiresAtMs, registeredAtMs: r.created.registeredAtMs, witness: { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT } });
  expect((parsed.value.status === "claimed") === (parsed.value.claim !== undefined)).toBe(true);

  // The old path: exactly the v1 contract, whoever attached.
  const old = await h.view(p, {}, ip());
  if (existsSync(h.recordFile(p))) {
    expect(old.status).toBe(200);
    expect(parseVerifierSessionView(old.body).ok).toBe(true);
    const record = JSON.parse(readFileSync(h.recordFile(p), "utf8")) as SessionRecord;
    expect(old.body).toEqual(sessionViewOf(record, { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT }));
    for (const key of ["path", "attachedBy", "grantSha256"]) expect(Object.hasOwn(old.body as object, key)).toBe(false);
  } else {
    expect(codeOf(old)).toEqual({ status: 404, code: "session_not_found" });
  }
  return parsed.value;
}

describe("WET-2: the view for every winner (design 3.3's table) [WG-6, WF-3, WF-4]", () => {
  it("rows 1 and 2 — the registration only: `registered` until the grant's expiry, `lapsed` from it; no claim member either way", async () => {
    const h = await setup();
    const r = await registered(h, { expiresInMs: 30_000 });
    const before = await read(r);
    expect(before).toEqual(r.created);
    expect(Object.keys(before).sort()).toEqual(["expiresAtMs", "grantSha256", "grantee", "paymentId", "registeredAtMs", "status", "version", "witness"]);
    expect(before.status).toBe("registered");
    h.offsetMs += 29_000;
    expect((await read(r)).status).toBe("registered");
    h.offsetMs += 1_000;
    const after = await read(r);
    expect(after).toEqual({ ...r.created, status: "lapsed" });
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });

  it("row 3 — a grantee attach: `claimed`, path grantee, with the session record's own digest, key and nonce and its state from `attached` to the end; it stays `claimed` after the grant's expiry", async () => {
    const h = await setup();
    const r = await registered(h);
    const session = await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker, { nonce: "7".repeat(32) }), { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    const attached = await read(r);
    expect(attached.status).toBe("claimed");
    expect(Object.keys(attached.claim!).sort()).toEqual(["attachedAtMs", "attachedBy", "grantSha256", "nonce", "path", "state"]);
    expect(attached.claim).toMatchObject({ path: "grantee", grantSha256: r.digest, attachedBy: r.worker.address, nonce: "7".repeat(32), state: "attached" });
    // B1's field: written with the state `attached`, after the dial succeeded.
    await until(() => h.verifier.accepts === 1);
    expect(attached.claim!.attachedAtMs).toBeGreaterThanOrEqual(r.created.registeredAtMs);

    session.verifier.destroy();
    session.onEnd("deadline", { toVerifier: 11, fromVerifier: 22 });
    const ended = await read(r);
    expect(ended.claim).toEqual({ path: "grantee", grantSha256: r.digest, attachedBy: r.worker.address, nonce: "7".repeat(32), state: "closed", attachedAtMs: attached.claim!.attachedAtMs, endedAtMs: ended.claim!.endedAtMs, bytes: { toVerifier: 11, fromVerifier: 22 }, end: { reason: "deadline" } });
    h.offsetMs += 600_000;
    expect(await read(r)).toEqual(ended);
  });

  it("the grantee claim's digest and key are read from the SESSION record, never copied from the registration", async () => {
    const h = await setup();
    const r = await registered(h);
    const session = await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker), { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    session.verifier.destroy();
    session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    // A session record that names another grant and another key (what the requester's attribution must be able to
    // see, design 8.3 (b)): the view reports the record, not the registration.
    const record = JSON.parse(readFileSync(h.recordFile(r.p), "utf8")) as SessionRecord;
    const otherKey = newAccount().address;
    const otherDigest = sha256Hex("the grant the session record names");
    writeFileSync(h.recordFile(r.p), `${JSON.stringify({ ...record, attachedBy: otherKey, grantSha256: otherDigest })}\n`);
    const view = await read(r);
    expect(view.grantSha256).toBe(r.digest);
    expect(view.grantee).toBe(r.worker.address);
    expect(view.claim).toMatchObject({ path: "grantee", grantSha256: otherDigest, attachedBy: otherKey });
  });

  it("row 4 — the payer's own attach after registering: `claimed`, path payer, the state members only — no grant digest, no attaching key, no nonce", async () => {
    const h = await setup();
    const r = await registered(h);
    const session = await h.attach(r.p, { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    const attached = await read(r);
    expect(attached.status).toBe("claimed");
    expect(Object.keys(attached.claim!).sort()).toEqual(["attachedAtMs", "path", "state"]);
    expect(attached.claim).toMatchObject({ path: "payer", state: "attached" });
    session.verifier.destroy();
    session.onEnd("verifier_closed", { toVerifier: 1, fromVerifier: 2 });
    const ended = await read(r);
    expect(Object.keys(ended.claim!).sort()).toEqual(["attachedAtMs", "bytes", "end", "endedAtMs", "path", "state"]);
    expect(ended.claim).toMatchObject({ path: "payer", state: "closed", end: { reason: "verifier_closed" }, bytes: { toVerifier: 1, fromVerifier: 2 } });
    // The record on disk is a payer record: none of the grantee members.
    const record = JSON.parse(readFileSync(h.recordFile(r.p), "utf8")) as Record<string, unknown>;
    for (const key of ["path", "attachedBy", "grantSha256"]) expect(Object.hasOwn(record, key)).toBe(false);
    // The grantee was never connected to anything.
    expect(codeOf(await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker), { ip: ip() }))).toEqual({ status: 409, code: "session_exists" });
    await until(() => h.verifier.accepts === 1);
    await turns();
    expect(h.dials).toHaveLength(1);
  });

  it("row 5 — a witness execution after registering: `claimed`, path witness-executor and nothing else, in every state of the execution", async () => {
    const h = await setup();
    const r = await registered(h);
    h.control({ sessionSleepMs: 300 });
    expect((await h.post(r.p, await h.request(r.p))).status).toBe(202);
    const during = await read(r);
    expect(during.status).toBe("claimed");
    expect(during.claim).toEqual({ path: "witness-executor" });
    await h.scheduler.drain();
    expect((await h.get(r.p)).body).toMatchObject({ state: "bundle_ready" });
    expect((await read(r)).claim).toEqual({ path: "witness-executor" });
    expect(codeOf(await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker), { ip: ip() }))).toEqual({ status: 409, code: "execution_exists" });
    expect(h.verifier.accepts).toBe(0);
  });

  it("a grantee claim that failed before the dial has no attachedAtMs: it does not show a connection that never was", async () => {
    const h = await setup();
    const r = await registered(h);
    expect(codeOf(await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker), { ip: ip(), clientAlive: () => false }))).toEqual({ status: 409, code: "claim_lapsed" });
    const view = await read(r);
    expect(Object.keys(view.claim!).sort()).toEqual(["attachedBy", "end", "endedAtMs", "grantSha256", "nonce", "path", "state"]);
    expect(view.claim).toMatchObject({ path: "grantee", state: "failed", end: { reason: "lapsed_before_dial" } });
    await turns();
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
  });
});

/** A raw client whose socket the test drives itself. */
function rawClient(port: number, request: string): { socket: net.Socket; received(): string; closed: Promise<void> } {
  const socket = net.connect({ host: "127.0.0.1", port });
  const chunks: Buffer[] = [];
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  socket.on("data", (chunk: Buffer) => chunks.push(chunk));
  socket.on("error", () => undefined);
  socket.on("close", () => markClosed());
  socket.on("connect", () => {
    socket.setNoDelay(true);
    socket.write(Buffer.from(request, "latin1"));
  });
  return { socket, received: () => Buffer.concat(chunks).toString("latin1"), closed };
}

describe("WET-2: the boundary after the dial and before the 101, for a PAYER winner of a registered purchase", () => {
  for (const how of ["closes its socket", "sends a byte"] as const) {
    it(`the payer's client ${how} while the dial is in progress: \`claimed\` on path payer, attachedAtMs present (the dial completed), an end, and no 101 was ever written`, async () => {
      const h = await setup();
      const port = await h.serve();
      const r = await registered(h);
      const held = gate();
      h.dialHold = held.wait;
      const client = rawClient(port, await h.attachText(r.p, { ip: ip() }));
      await until(() => h.dialed.length === 1 && h.verifier.accepts === 1);
      if (how === "closes its socket") {
        client.socket.destroy();
        await client.closed;
        await until(() => h.accepted.at(-1)!.destroyed);
      } else {
        client.socket.write("x");
        await until(() => client.received().includes("\r\n\r\n"));
        expect(client.received()).toMatch(/^HTTP\/1\.1 400 /);
      }
      held.open();
      await until(() => h.gateway.sessionLoad.sessions === 0 && h.verifier.open === 0);
      await client.closed;
      expect(client.received()).not.toContain("101");
      const view = await read(r);
      expect(view.status).toBe("claimed");
      expect(view.claim).toMatchObject({ path: "payer", state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: 0, fromVerifier: 0 } });
      expect(view.claim!.attachedAtMs).toBeGreaterThan(0);
      expect(view.claim!.attachedBy).toBeUndefined();
      expect(h.verifier.bytes).toBe(0);
      expect(h.verifier.accepts).toBe(1);
    });
  }
});

describe("WET-2: stores that cannot be read are a fault, never `grant_not_found` and never `no claim`", () => {
  it("an unreadable session or execution store: the view and the replay answer 500; a creation is refused 503; readable again, the truth is served", async () => {
    const h = await setup();
    const r = await registered(h);
    const bare = h.bought({ payer: newAccount().address });
    for (const dir of [h.sessions.sessionsDir, h.store.executionsDir]) {
      const moved = `${dir}.moved`;
      renameSync(dir, moved);
      try {
        expect(codeOf(await h.grantView(r.p, {}, ip()))).toEqual({ status: 500, code: "internal" });
        expect(codeOf(await h.register(r.p, r.grant, { ip: ip() }))).toEqual({ status: 500, code: "internal" });
        // No registration and the claim cannot be looked up: not admitted.
        expect(codeOf(await h.register(bare, await h.grant(bare, newAccount().address, { signer: newAccount() }), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
        // The authenticated grantee: a claim that cannot be read is a claim.
        expect(codeOf(await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      } finally {
        renameSync(moved, dir);
      }
    }
    expect((await read(r)).status).toBe("registered");
    await turns();
    expect(h.verifier.accepts).toBe(0);
    expect(h.fatals).toEqual([]);
  });

  it("an unreadable registration store or record: 500 for the owner's read, never `grant_not_found`", async () => {
    const h = await setup();
    // A worker whose lowercase spelling is not EIP-55: with a random one, about one key in 4,000 has a checksum with
    // no uppercase letter, and the "lowercased" record below would be the good record unchanged.
    const r = await registered(h, { worker: mixedCaseAccount() });
    const dir = h.grants.grantsDir;
    renameSync(dir, `${dir}.moved`);
    try {
      expect(codeOf(await h.grantView(r.p, {}, ip()))).toEqual({ status: 500, code: "internal" });
      // Also for a purchase that has no registration: the lookup itself failed.
      expect(codeOf(await h.grantView(h.bought(), {}, ip()))).toEqual({ status: 500, code: "internal" });
    } finally {
      renameSync(`${dir}.moved`, dir);
    }
    const file = h.grantRecordFile(r.p);
    const good = readFileSync(file);
    const lowered = good.toString("utf8").replace(r.worker.address, r.worker.address.toLowerCase());
    expect(lowered).not.toBe(good.toString("utf8"));
    for (const bad of ["", "{}\n", lowered,`${good.toString("utf8").trimEnd()} \n`]) {
      writeFileSync(file, bad);
      expect(codeOf(await h.grantView(r.p, {}, ip())), JSON.stringify(bad.slice(0, 12))).toEqual({ status: 500, code: "internal" });
    }
    writeFileSync(file, good);
    expect((await read(r)).status).toBe("registered");
  });

  it("a claim record older than the registration (a clock that went back) makes the view unusable: 500, never `registered`", async () => {
    const h = await setup();
    const r = await registered(h);
    const early = r.created.registeredAtMs - 5_000;
    const record = { version: SESSION_RECORD_VERSION, paymentId: r.p.paymentId, nonce: "b".repeat(32), finalOrderSha256: r.p.finalOrderSha256, state: "attached", createdAtMs: early, attachedAtMs: early + 1 };
    writeFileSync(h.recordFile(r.p), `${JSON.stringify(record)}\n`);
    expect(codeOf(await h.grantView(r.p, {}, ip()))).toEqual({ status: 500, code: "internal" });
    expect(codeOf(await h.register(r.p, r.grant, { ip: ip() }))).toEqual({ status: 500, code: "internal" });
    // The old path still serves its own record.
    expect((await h.view(r.p, {}, ip())).status).toBe(200);
  });
});

describe("WET-2: who may read [WF-4]", () => {
  it("only the purchase's owner: anyone else gets 404 purchase_not_found also when a registration exists; the owner without one gets 404 grant_not_found; a malformed credential 401", async () => {
    const h = await setup();
    const r = await registered(h);
    expect(codeOf(await h.grantView(r.p, { ownerKey: "not-the-owner" }, ip()))).toEqual({ status: 404, code: "purchase_not_found" });
    expect(codeOf(await h.grantView(r.p, { principalId: "someone-else" }, ip()))).toEqual({ status: 404, code: "purchase_not_found" });
    expect(codeOf(await h.grantView(r.p, { token: "another-token" }, ip()))).toEqual({ status: 404, code: "purchase_not_found" });
    // Another owner's credentials, valid for its own purchase, read nothing of this one.
    const other = h.ownedBy(h.bought(), "another-principal");
    expect(codeOf(await h.gateway.readGrant({ paymentId: r.p.paymentId, headers: h.headers(other), ip: ip() }))).toEqual({ status: 404, code: "purchase_not_found" });
    expect(codeOf(await h.grantView(other, {}, ip()))).toEqual({ status: 404, code: "grant_not_found" });
    expect(codeOf(await h.gateway.readGrant({ paymentId: r.p.paymentId, headers: {}, ip: ip() }))).toEqual({ status: 401, code: "unauthorized" });
    expect(codeOf(await h.gateway.readGrant({ paymentId: r.p.paymentId, headers: { ...h.headers(r.p), authorization: "Bearer" }, ip: ip() }))).toEqual({ status: 401, code: "unauthorized" });
    h.facts.unreachable = true;
    expect(codeOf(await h.grantView(r.p, {}, ip()))).toEqual({ status: 503, code: "final_order_unavailable" });
  });

  it("the read is served at every stage and pause state, stores nothing and re-arms nothing", async () => {
    const h = await setup((harness) => {
      harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile };
    });
    const r = await registered(h);
    const bytes = readFileSync(h.grantRecordFile(r.p));
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    const publish = vi.spyOn(h.grants, "register");
    h.writePause("pause");
    expect((await read(r)).status).toBe("registered");
    // Switched off, on the same directories: the registration is still read (the credentials did not survive).
    h.config = { ...h.config, workerExecutor: false };
    expect((await h.build().start()).ok).toBe(true);
    expect(h.gateway.workerExecutorOn).toBe(false);
    const got = await h.gateway.readGrant({ paymentId: r.p.paymentId, headers: h.headers(r.p), ip: ip() });
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ status: "registered", grantSha256: r.digest });
    const replayed = await h.gateway.registerGrant({ body: Buffer.from(grantBody(r.grant)), headers: h.headers(r.p), ip: ip() });
    expect(replayed.status).toBe(200);
    expect(h.gateway.grantLoad.credentials).toBe(0);
    expect(charge).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(readFileSync(h.grantRecordFile(r.p)).equals(bytes)).toBe(true);
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });
});

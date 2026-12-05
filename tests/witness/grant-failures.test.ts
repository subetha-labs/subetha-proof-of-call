/**
 * WET-4, and the killed-gateway cases of WET-2 (specs/worker-executor-design.md 5.1 step 11, 5.2, 13):
 *
 *  - a gateway restart between registration and attach;
 *  - the owner's credentials, kept in memory only: used for their own purchase only, and gone after every terminal
 *    path of 5.1 step 12 — counted in-process, and shown on the HEAP of a real gateway process whose Router double
 *    knows the owners by hash only (a marker search of heap snapshots, with a positive control);
 *  - storage failures of the registration record, row by row as RT-29 does for the session record: injected write
 *    failures here, and REAL KILLS (SIGKILL) of a gateway process stopped dead at a named step of a publication —
 *    the registration's, and the grantee's session record's (the durable `attached` record before the `101`
 *    included, for a grantee winner and for a payer winner).
 *
 * Every wait is a barrier on an observed state. Keys and credential values are generated per run.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { grantBody, parseGrantView, type ExecutionGrant, type GrantView } from "../../packages/protocol/src/execution-grant.js";
import { parseVerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { sha256Hex } from "../../packages/protocol/src/witness.js";
import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import type { Answer, AttachSessionResult } from "../../witness/src/gateway.js";
import { GrantStore } from "../../witness/src/grant-store.js";
import { startShared, witnessFromEnv } from "../../witness/src/main.js";
import type { Caller } from "../../witness/src/router-facts.js";
import { SessionStore } from "../../witness/src/session-store.js";
import { recordKey } from "../../witness/src/store.js";
import { daemonControl, FrontHarness, grantHarness, newAccount, rawRequest, requestText, startDaemon, turns, until, type Account, type Daemon, type DaemonConfig, type OwnerSha256, type PausePoint, type RawResponse } from "./front-harness.js";
import { ORIGIN, ROUTER_RECIPIENT, type Purchase } from "./harness.js";

// Generous outer limits: every wait below is a barrier on an observed state, never a guess at a duration.
vi.setConfig({ testTimeout: 180_000 });

const originalFsyncDir = fsHooks.fsyncDir;
const originalWrite = fsHooks.write;
const open: FrontHarness[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  fsHooks.fsyncDir = originalFsyncDir;
  fsHooks.write = originalWrite;
  vi.restoreAllMocks();
  for (const daemon of daemons.splice(0)) await daemon.kill();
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

function viewOf(answer: Answer): GrantView {
  expect([200, 201]).toContain(answer.status);
  const parsed = parseGrantView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

let addresses = 0;
const ip = (): string => `198.20.${Math.floor(addresses / 250)}.${1 + (addresses++ % 250)}`;

async function registered(h: FrontHarness, p: Purchase, worker: Account, options: { payer?: Account; expiresInMs?: number } = {}): Promise<{ grant: ExecutionGrant; digest: string }> {
  const grant = await h.grant(p, worker.address, { ...(options.payer === undefined ? {} : { signer: options.payer }), expiresAtMs: h.now() + (options.expiresInMs ?? 60_000) });
  expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
  return { grant, digest: h.grantDigest(grant) };
}

/** The service exits and the unit restarts into recovery: a new gateway on the same directories. */
async function restart(h: FrontHarness): Promise<Readonly<Record<string, number>>> {
  fsHooks.fsyncDir = originalFsyncDir;
  fsHooks.write = originalWrite;
  for (const session of h.attached.splice(0)) session.verifier.destroy();
  h.fatals.length = 0;
  const result = await h.build().start();
  if (!result.ok) throw new Error(result.reason);
  return result.recovered;
}

describe("WET-4: a gateway restart between registration and attach (design 5.2)", () => {
  it("the registration survives as `registered`; the authenticated grantee gets 503 final_order_unavailable, no Router read, no claim; a replayed registration re-arms nothing; the open registrations are counted again", async () => {
    const h = await setup();
    const worker = newAccount();
    const p = h.bought();
    const q = h.bought();
    const { grant, digest } = await registered(h, p, worker);
    await registered(h, q, newAccount());
    expect(h.gateway.grantLoad).toEqual({ credentials: 2, openRegistrations: 2, granteeSessions: 0 });

    expect(await restart(h)).toMatchObject({ grantTemps: 0, grantsOpen: 2, grantsKept: 0, grantsUnreadable: 0 });
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 2, granteeSessions: 0 });
    expect(viewOf(await h.grantView(p, {}, ip())).status).toBe("registered");

    const factsBefore = h.factsStarted.length;
    const attach = async (nonce: string): Promise<void> => {
      const result = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { nonce: nonce.repeat(32) }), { ip: ip() });
      expect(result.ok ? undefined : result.answer).toEqual({ status: 503, body: { error: "final_order_unavailable" } });
    };
    await attach("1");
    // Still a stranger's answer for anyone else: the restart changed nothing about who is authenticated.
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, newAccount()), { ip: ip() }))).toEqual({ status: 404, code: "grant_not_registered" });
    // No credentials: no facts read was even attempted.
    expect(h.factsStarted.length).toBe(factsBefore);
    // R's identical registration, sent again, is a retrieval: it does not re-supply the credentials (S1).
    expect(viewOf(await h.register(p, grant, { ip: ip() })).status).toBe("registered");
    expect(h.gateway.grantLoad.credentials).toBe(0);
    await attach("2");
    // Neither a claim nor a connection came of it.
    expect(existsSync(h.recordFile(p))).toBe(false);
    await turns();
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    // The payer's two open registrations are counted after the restart: a third is refused.
    const third = h.bought();
    expect(codeOf(await h.register(third, await h.grant(third, newAccount().address), { ip: ip() }))).toEqual({ status: 429, code: "rate_limited" });
    // The purchase is not lost to its payer: its own attach still takes the claim, once.
    expect((await h.attach(p, { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
    expect(viewOf(await h.grantView(p, {}, ip()))).toMatchObject({ status: "claimed", claim: { path: "payer" } });
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
  });

  it("a restart after the grant lapsed or the purchase was claimed restores nothing as open; a clock behind the registrations switches the mode off rather than admit", async () => {
    const h = await setup();
    const lapsed = h.bought();
    const claimed = h.bought();
    const open1 = h.bought({ payer: newAccount().address });
    const worker = newAccount();
    await registered(h, lapsed, newAccount(), { expiresInMs: 20_000 });
    const { digest } = await registered(h, claimed, worker);
    expect(codeOf(await h.attachGrantee(claimed, await h.granteeHeader(claimed, digest, worker), { ip: ip(), clientAlive: () => false }))).toEqual({ status: 409, code: "claim_lapsed" });
    h.offsetMs += 20_000;
    expect(await restart(h)).toMatchObject({ grantsOpen: 0, grantsKept: 2, sessionsKept: 1 });
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    expect(viewOf(await h.grantView(lapsed, {}, ip())).status).toBe("lapsed");
    expect(viewOf(await h.grantView(claimed, {}, ip())).status).toBe("claimed");
    // A clock that went back far enough for a registration to look more than 120 s ahead: fail closed.
    h.offsetMs -= 400_000;
    const recovered = await restart(h);
    expect(recovered).toMatchObject({ grantsOpen: 0 });
    expect(h.gateway.workerExecutorOn).toBe(false);
    expect(h.logs.some((line) => line.includes("grant_recovery_failed"))).toBe(true);
    expect(codeOf(await h.register(open1, await h.grant(open1, worker.address, { signer: newAccount() }), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    // The payer path does not depend on any of it.
    expect(h.gateway.requesterExecutorOn).toBe(true);
  });
});

describe("WET-4: the owner's credentials — in memory only, for their own purchase only, gone after every terminal path [WM-2, 5.1 step 12]", () => {
  it("each grantee attach reads the facts with the credentials of THAT purchase's owner, and with nobody else's", async () => {
    const h = await setup();
    const made: { p: Purchase; digest: string; worker: Account }[] = [];
    for (let n = 0; n < 3; n += 1) {
      const payer = newAccount();
      const worker = newAccount();
      const p = h.ownedBy(h.bought({ payer: payer.address }), `owner-principal-${n}`);
      made.push({ p, worker, digest: (await registered(h, p, worker, { payer })).digest });
    }
    expect(new Set(made.map(({ p }) => p.owner.ownerKey)).size).toBe(3);
    const before = h.factsCallers.length;
    for (const { p, digest, worker } of made) {
      // The session lapses at the re-check: the facts were read, nothing is dialed.
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip(), clientAlive: () => false }))).toEqual({ status: 409, code: "claim_lapsed" });
    }
    const reads = h.factsCallers.slice(before);
    expect(reads.map((read) => read.paymentId)).toEqual(made.map(({ p }) => p.paymentId));
    for (const [index, read] of reads.entries()) expect(read.caller).toEqual(made[index]!.p.owner);
    expect(h.gateway.grantLoad.credentials).toBe(0);
  });

  it("the count of credentials held: one per open registration, none after the expiry, a claim by each path, a terminal refusal, a fatal stop and a shutdown; kept after a refusal that is not terminal", async () => {
    const h = await setup((harness) => {
      harness.config = { ...harness.config, sessionPauseFile: harness.pauseFile, verifierSessions: 4 };
    });
    const held = (): number => h.gateway.grantLoad.credentials;
    const fresh = async (expiresInMs?: number): Promise<{ p: Purchase; worker: Account; digest: string; payer: Account }> => {
      const payer = newAccount();
      const worker = newAccount();
      const p = h.bought({ payer: payer.address });
      return { p, worker, payer, digest: (await registered(h, p, worker, { payer, ...(expiresInMs === undefined ? {} : { expiresInMs }) })).digest };
    };
    const attach = async (r: { p: Purchase; worker: Account; digest: string }, options: { clientAlive?: () => boolean } = {}): Promise<{ status: number; code: unknown }> => codeOf(await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, r.worker, { expiresAtMs: h.now() + 5_000 }), { ip: ip(), ...options }));

    // Not terminal: the pause, the Router unreachable, no capacity. The credentials stay.
    const kept = await fresh();
    expect(held()).toBe(1);
    h.writePause("pause");
    expect(await attach(kept)).toEqual({ status: 503, code: "mode_off" });
    h.removePause();
    h.facts.unreachable = true;
    expect(await attach(kept)).toEqual({ status: 503, code: "final_order_unavailable" });
    h.facts.unreachable = false;
    expect(held()).toBe(1);
    // Terminal: a claim by the grantee (also one that fails before the dial).
    expect(await attach(kept, { clientAlive: () => false })).toEqual({ status: 409, code: "claim_lapsed" });
    expect(held()).toBe(0);
    // Terminal: a claim by the payer's own attach; by a witness execution.
    const byPayer = await fresh();
    expect((await h.attach(byPayer.p, { signer: byPayer.payer, ip: ip() })).ok).toBe(true);
    expect(held()).toBe(0);
    const byExecution = await fresh();
    expect((await h.post(byExecution.p, await h.request(byExecution.p, { signer: byExecution.payer }))).status).toBe(202);
    expect(held()).toBe(0);
    await h.scheduler.drain();
    // Terminal: a refused attach after which nothing can be attached (the purchase is no longer executable).
    const refused = await fresh();
    expect(held()).toBe(1);
    h.facts.update(refused.p.paymentId, { status: "delivered_private" as never });
    expect(await attach(refused)).toEqual({ status: 409, code: "purchase_not_executable" });
    expect(held()).toBe(0);
    // Terminal: the credentials no longer read the purchase at the Router.
    const revoked = await fresh();
    h.facts.purchases.get(revoked.p.paymentId)!.owner = { ...revoked.p.owner, ownerKey: "rotated" };
    expect(await attach(revoked)).toEqual({ status: 503, code: "final_order_unavailable" });
    expect(held()).toBe(0);
    // Terminal: the grant's expiry.
    const expiring = await fresh(20_000);
    const longer = await fresh(60_000);
    expect(held()).toBe(2);
    h.offsetMs += 20_000;
    expect(held()).toBe(1);
    // Terminal: shutdown.
    await h.gateway.stop();
    expect(held()).toBe(0);
    void expiring;
    void longer;

    // Terminal: a fatal stop.
    const g = await setup();
    const p = g.bought();
    await registered(g, p, newAccount());
    expect(g.gateway.grantLoad.credentials).toBe(1);
    g.gateway.cleanupFailed();
    expect(g.gateway.grantLoad.credentials).toBe(0);
  });
});

describe("WET-4: storage failures of the registration record (RT-29's rows on this store)", () => {
  it("before the rename (the temp write fails; the rename fails): 500, not fatal, nothing published, the charge undone exactly — as many times as it happens", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const perPayer = h.gateway.grantLimitValues.registrationsPerMinute.perPayer;
    let failing = true;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (failing) throw new Error("EIO");
      return originalWrite(fd, bytes, offset, length);
    };
    // More often than the payer's rate allows: a charge that was not undone would refuse one of these with 429.
    for (let n = 0; n < perPayer + 2; n += 1) expect(codeOf(await h.register(p, await h.grant(p, worker.address), { ip: ip() })), `attempt ${n + 1}`).toEqual({ status: 500, code: "internal" });
    failing = false;
    h.grants.crashAt = (point) => {
      if (point === "record_tmp_written") throw new Error("EIO");
    };
    for (let n = 0; n < perPayer + 2; n += 1) expect(codeOf(await h.register(p, await h.grant(p, worker.address), { ip: ip() })), `rename ${n + 1}`).toEqual({ status: 500, code: "internal" });
    h.grants.crashAt = undefined;

    expect(h.fatals).toEqual([]);
    expect(h.gateway.fatal).toBeUndefined();
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    expect(codeOf(await h.grantView(p, {}, ip()))).toEqual({ status: 404, code: "grant_not_found" });
    // Nothing was registered, truthfully: the same payer creates the registration now, at its full rate.
    for (let n = 0; n < perPayer; n += 1) {
      const q = n === 0 ? p : h.bought();
      const grantee = n === 0 ? worker : newAccount();
      const grant = await h.grant(q, grantee.address, { expiresAtMs: h.now() + 20_000 });
      expect((await h.register(q, grant, { ip: ip() })).status, `creation ${n + 1}`).toBe(201);
      expect(codeOf(await h.attachGrantee(q, await h.granteeHeader(q, h.grantDigest(grant), grantee, { expiresAtMs: h.now() + 5_000 }), { ip: ip(), clientAlive: () => false }))).toEqual({ status: 409, code: "claim_lapsed" });
    }
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });

  for (const survives of [true, false]) {
    it(`after the rename (the directory fsync fails): FATAL, 503, admission off for everyone, the owner's read 500 — never "not found"; after the restart the record ${survives ? "survived: `registered`, without credentials" : "did not survive: no registration, and a creation is possible"}`, async () => {
      const h = await setup();
      const p = h.bought();
      const worker = newAccount();
      const grant = await h.grant(p, worker.address);
      fsHooks.fsyncDir = (dir: string) => {
        if (dir === h.grants.grantsDir) throw new Error("EIO");
        originalFsyncDir(dir);
      };
      expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      expect(h.fatals).toEqual(["store_durability_unknown"]);
      expect(h.gateway.fatal).toBe("store_durability_unknown");
      expect(h.scheduler.fenced).toBe(true);
      // The record is visible, its durability unknown: not served, not denied.
      expect(existsSync(h.grantRecordFile(p))).toBe(true);
      expect(codeOf(await h.grantView(p, {}, ip()))).toEqual({ status: 500, code: "internal" });
      expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      expect(h.gateway.grantLoad.credentials).toBe(0);
      // Nothing is admitted on any path while fatal.
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest(grant), worker), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      expect(codeOf(await h.attach(p, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      expect((await h.post(p, await h.request(p))).status).toBe(503);
      const other = h.bought({ payer: newAccount().address });
      expect(codeOf(await h.register(other, await h.grant(other, worker.address), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });

      if (!survives) rmSync(h.grantRecordFile(p));
      const recovered = await restart(h);
      if (survives) {
        expect(recovered).toMatchObject({ grantsOpen: 1, grantsUnreadable: 0 });
        expect(viewOf(await h.grantView(p, {}, ip())).status).toBe("registered");
        expect(viewOf(await h.register(p, grant, { ip: ip() })).status).toBe("registered");
        expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest(grant), worker), { ip: ip() }))).toEqual({ status: 503, code: "final_order_unavailable" });
      } else {
        expect(recovered).toMatchObject({ grantsOpen: 0, grantsKept: 0 });
        expect(codeOf(await h.grantView(p, {}, ip()))).toEqual({ status: 404, code: "grant_not_found" });
        expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
        expect((await h.attachGrantee(p, await h.granteeHeader(p, h.grantDigest(grant), worker), { ip: ip() })).ok).toBe(true);
      }
      await turns();
      expect(h.verifier.accepts).toBe(survives ? 0 : 1);
      await h.scheduler.drain();
      expect(h.runs()).toEqual([]);
    });
  }
});

describe("WET-4: the service's own wiring (`witness/src/main.ts`)", () => {
  const envOf = (h: FrontHarness, dataDir: string): Record<string, string> => ({
    WITNESS_ORIGIN: ORIGIN,
    WITNESS_ROUTER_RECIPIENT: ROUTER_RECIPIENT,
    WITNESS_DATA_DIR: dataDir,
    WITNESS_TMP_DIR: path.join(h.root, "env-run"),
    SUBETHA_ZKTLS_DELIVERY_BIN: process.execPath,
    SUBETHA_ZKTLS_SRS_DAT: h.controlFile,
  });

  it("the grant store is opened after the execution store on a data directory that does not exist yet; registrations on record are restored and served; new work is off until the stage is wired (WS2)", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { grant, digest } = await registered(h, p, worker);
    const seams = { facts: h.facts, containment: () => ({ ok: true }) as const, onFatal: () => undefined };

    // A fresh data directory: created by the execution store, then `grants/` in it.
    const freshDir = path.join(h.root, "env-data-fresh");
    const fresh = witnessFromEnv(envOf(h, freshDir), seams);
    expect(readdirSync(freshDir).sort()).toContain("grants");
    expect((await fresh.gateway.start()).ok).toBe(true);
    expect(fresh.gateway.workerExecutorOn).toBe(false);
    await fresh.gateway.stop();

    // The service restarted on the data directory that holds a registration.
    const built = witnessFromEnv(envOf(h, h.dataDir), seams);
    const started = await built.gateway.start();
    if (!started.ok) throw new Error(started.reason);
    expect(started.recovered).toMatchObject({ grantsOpen: 1, grantsKept: 0, grantsUnreadable: 0 });
    expect(viewOf(await built.gateway.readGrant({ paymentId: p.paymentId, headers: h.headers(p), ip: ip() }))).toMatchObject({ status: "registered", grantSha256: digest });
    expect(viewOf(await built.gateway.registerGrant({ body: Buffer.from(grantBody(grant)), headers: h.headers(p), ip: ip() })).status).toBe("registered");
    // No stage variable is read by this task: creations and grantee attaches are off.
    const q = h.bought({ payer: newAccount().address });
    expect(codeOf(await built.gateway.registerGrant({ body: Buffer.from(grantBody(await h.grant(q, worker.address))), headers: h.headers(q), ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await built.gateway.attachGrantee({ paymentId: p.paymentId, grantRequestHeader: await h.granteeHeader(p, digest, worker), ip: ip(), clientAlive: () => true, cancelled: () => false }))).toEqual({ status: 503, code: "mode_off" });
    await built.gateway.stop();
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });

  const faults: readonly (readonly [string, (dataDir: string) => void])[] = [
    ["a file where `grants` should be", (dataDir) => writeFileSync(path.join(dataDir, "grants"), "")],
    [
      "`grants` not a real directory (a link to one)",
      (dataDir) => {
        mkdirSync(`${dataDir}-elsewhere`, { recursive: true });
        symlinkSync(`${dataDir}-elsewhere`, path.join(dataDir, "grants"));
      },
    ],
    [
      "the grant directory's sync fails",
      () => {
        fsHooks.fsyncDir = (dir: string) => {
          if (path.basename(dir) === "grants") throw new Error("EIO");
          originalFsyncDir(dir);
        };
      },
    ],
  ];
  for (const [name, arrange] of faults) {
    it(`the grant store cannot be opened (${name}), the mode not even enabled: the service STARTS through the production wiring, a payer attach and a witness execution are admitted, the grant routes refuse, the reason is in the start log`, async () => {
      const h = await setup();
      const dataDir = path.join(h.root, "env-data-fault");
      mkdirSync(dataDir, { recursive: true });
      arrange(dataDir);
      const lines: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
        lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write);
      let built: ReturnType<typeof witnessFromEnv>;
      let started: Awaited<ReturnType<typeof startShared>>;
      try {
        built = witnessFromEnv({ ...envOf(h, dataDir), WITNESS_ENABLED: "1", WITNESS_REQUESTER_EXECUTOR: "1" }, { facts: h.facts, containment: () => ({ ok: true }) as const, onFatal: () => undefined });
        started = await startShared(built);
      } finally {
        stdout.mockRestore();
        fsHooks.fsyncDir = originalFsyncDir;
      }
      expect(started.ok).toBe(true);
      const gateway = built.gateway;
      expect(gateway.grantTrouble).toBe("grant_store_unavailable");
      expect(gateway.workerExecutorOn).toBe(false);
      expect(lines.some((line) => line.includes('"witness":"grant_mode_off"') && line.includes('"reason":"grant_store_unavailable"'))).toBe(true);
      expect(lines.join("").includes(h.root)).toBe(false);
      expect(gateway.requesterExecutorOn).toBe(true);
      expect(gateway.admissionOn).toBe(true);

      // The payer's attach: admitted, connected, recorded, ended, its capacity back.
      const p = h.bought();
      const session = await gateway.attachSession({ paymentId: p.paymentId, sessionRequestHeader: await h.sessionHeader(p), headers: h.headers(p), ip: ip(), clientAlive: () => true, cancelled: () => false });
      if (!session.ok) throw new Error(`payer attach refused: ${JSON.stringify(session.answer.body)}`);
      await until(() => h.verifier.accepts === 1);
      expect((await gateway.getSession(p.paymentId, h.headers(p), ip())).body).toMatchObject({ state: "attached" });
      session.verifier.destroy();
      session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      expect(gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      // A witness execution: admitted.
      const q = h.bought();
      expect((await gateway.postExecution(await h.request(q), h.headers(q), ip())).status).toBe(202);

      // The grant routes: refused, as faults — never "not found", never "not registered".
      const worker = newAccount();
      const r = h.bought();
      const grant = await h.grant(r, worker.address);
      expect(codeOf(await gateway.registerGrant({ body: Buffer.from(grantBody(grant)), headers: h.headers(r), ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      expect(codeOf(await gateway.readGrant({ paymentId: r.paymentId, headers: h.headers(r), ip: ip() }))).toEqual({ status: 500, code: "internal" });
      expect(codeOf(await gateway.attachGrantee({ paymentId: r.paymentId, grantRequestHeader: await h.granteeHeader(r, h.grantDigest(grant), worker), ip: ip(), clientAlive: () => true, cancelled: () => false }))).toEqual({ status: 503, code: "mode_off" });
      await gateway.stop();
      expect(h.verifier.accepts).toBe(1);
    });
  }
});

describe("WET-4: shutdown fences grant admission (the credentials are disposed of and nothing is published after `stop()` began)", () => {
  it("a registration held in its facts read across `stop()`: 503, nothing published, no credential kept, nothing charged", async () => {
    const h = await setup();
    const p = h.bought();
    const grant = await h.grant(p, newAccount().address);
    let release!: () => void;
    h.factsWait.set(p.paymentId, new Promise<void>((resolve) => (release = resolve)));
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    const publish = vi.spyOn(h.grants, "register");
    const registering = h.register(p, grant, { ip: ip() });
    await until(() => h.factsStarted.includes(p.paymentId));
    await h.gateway.stop();
    release();
    expect(codeOf(await registering)).toEqual({ status: 503, code: "mode_off" });
    expect(charge).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
  });

  it("a registration past its mode check when `stop()` begins (during the signature recovery): 503, nothing published, no credential kept, nothing charged", async () => {
    const h = await setup();
    const p = h.bought();
    const grant = await h.grant(p, newAccount().address);
    const entry = h.facts.purchases.get(p.paymentId)!;
    const payer = entry.facts.payer!;
    let stopping: Promise<void> | undefined;
    // The payer is read at step 9, after the mode was checked at step 6: the shutdown begins exactly there.
    Object.defineProperty(entry.facts, "payer", {
      enumerable: true,
      configurable: true,
      get: () => {
        stopping ??= h.gateway.stop();
        return payer;
      },
    });
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    const publish = vi.spyOn(h.grants, "register");
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(stopping).toBeDefined();
    await stopping;
    expect(charge).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
  });

  it("requests arriving during the shutdown: a creation and a grantee attach are refused 503 mode_off; the view and the identical replay are still served; no credential comes back", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { grant, digest } = await registered(h, p, worker);
    expect(h.gateway.grantLoad.credentials).toBe(1);
    await h.gateway.stop();
    expect(h.gateway.workerExecutorOn).toBe(false);
    expect(h.gateway.grantLoad.credentials).toBe(0);
    const q = h.bought({ payer: newAccount().address });
    expect(codeOf(await h.register(q, await h.grant(q, worker.address), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, newAccount()), { ip: ip() }))).toEqual({ status: 404, code: "grant_not_registered" });
    expect(viewOf(await h.grantView(p, {}, ip())).status).toBe("registered");
    expect(viewOf(await h.register(p, grant, { ip: ip() })).status).toBe("registered");
    expect(h.gateway.grantLoad.credentials).toBe(0);
    expect(readdirSync(h.grants.grantsDir)).toHaveLength(1);
    expect(existsSync(h.recordFile(p))).toBe(false);
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });

  it("a grantee attach held in its facts read across `stop()`: 503 mode_off, no claim, nothing dialed, every unit back", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    let release!: () => void;
    h.factsWait.set(p.paymentId, new Promise<void>((resolve) => (release = resolve)));
    const attaching = h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    await until(() => h.factsStarted.filter((id) => id === p.paymentId).length === 2);
    await h.gateway.stop();
    release();
    expect(codeOf(await attaching)).toEqual({ status: 503, code: "mode_off" });
    expect(existsSync(h.recordFile(p))).toBe(false);
    await turns();
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.gateway.grantLoad).toMatchObject({ credentials: 0, granteeSessions: 0 });
    expect(h.gateway.sessionDrainStatus().admissionsInProgress).toBe(0);
  });
});

describe("WET-5 / WET-4: the remaining boundaries — the credential bound, the budget before authentication, limits that throw", () => {
  it("the bound on credentials kept in memory: a creation beyond it is refused 429 before anything is charged or published; it frees with a claim", async () => {
    const h = await setup((harness) => {
      harness.grantCredentialsMax = 2;
    });
    const made: { p: Purchase; worker: Account; digest: string }[] = [];
    for (let n = 0; n < 2; n += 1) {
      const payer = newAccount();
      const worker = newAccount();
      const p = h.bought({ payer: payer.address });
      made.push({ p, worker, digest: (await registered(h, p, worker, { payer })).digest });
    }
    expect(h.gateway.grantLoad.credentials).toBe(2);
    const payer = newAccount();
    const p = h.bought({ payer: payer.address });
    const grant = await h.grant(p, newAccount().address, { signer: payer });
    const charge = vi.spyOn(h.grantLimits, "chargeRegistration");
    const refused = await h.register(p, grant, { ip: ip() });
    expect(refused).toEqual({ status: 429, body: { error: "rate_limited", retryAfterMs: 1_000 } });
    expect(charge).not.toHaveBeenCalled();
    expect(existsSync(h.grantRecordFile(p))).toBe(false);
    expect(h.gateway.grantLoad).toEqual({ credentials: 2, openRegistrations: 2, granteeSessions: 0 });
    // One purchase is claimed: its credentials go, and the creation is admitted.
    const first = made[0]!;
    expect(codeOf(await h.attachGrantee(first.p, await h.granteeHeader(first.p, first.digest, first.worker), { ip: ip(), clientAlive: () => false }))).toEqual({ status: 409, code: "claim_lapsed" });
    expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
    expect(h.gateway.grantLoad.credentials).toBe(2);
  });

  it("the authentication budget exhausted BEFORE authentication: the same 429 for the grantee, a stranger and an unknown purchase — nothing read, nothing charged to the key, nothing claimed", async () => {
    const h = await setup();
    const p = h.bought();
    const worker = newAccount();
    const { digest } = await registered(h, p, worker);
    const chargeAttach = vi.spyOn(h.grantLimits, "chargeAttach");
    const sessionReads = vi.spyOn(h.sessions, "read");
    const factsBefore = h.factsStarted.length;
    // The header block ended longer ago than the budget allows (a stalled process): the budget is spent on arrival.
    const late = async (paymentId: string, header: string): Promise<AttachSessionResult> => h.gateway.attachGrantee({ paymentId, grantRequestHeader: header, ip: ip(), clientAlive: () => true, cancelled: () => false, receivedAt: performance.now() - 60_000 });
    const answers = [
      await late(p.paymentId, await h.granteeHeader(p, digest, worker)),
      await late(p.paymentId, await h.granteeHeader(p, digest, newAccount())),
      await late("pay-unknown", await h.granteeHeader("pay-unknown", digest, worker)),
    ];
    for (const answer of answers) expect(answer.ok ? undefined : answer.answer).toEqual({ status: 429, body: { error: "rate_limited", retryAfterMs: 1_000 } });
    await until(() => h.gateway.sessionDrainStatus().admissionsInProgress === 0);
    expect(chargeAttach).not.toHaveBeenCalled();
    expect(sessionReads).not.toHaveBeenCalled();
    expect(h.factsStarted.length).toBe(factsBefore);
    expect(existsSync(h.recordFile(p))).toBe(false);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.gateway.grantLoad).toEqual({ credentials: 1, openRegistrations: 1, granteeSessions: 0 });
    // In time, the grantee is admitted.
    expect((await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
  });

  it("`closeRegistration` throwing does not touch the two existing payer paths: the payer's attach still succeeds and a witness execution is still admitted, each claim published, the capacity accounted, the credentials dropped", async () => {
    const h = await setup();
    const worker = newAccount();
    const attached = h.bought();
    const payerB = newAccount();
    const executed = h.bought({ payer: payerB.address });
    await registered(h, attached, worker);
    await registered(h, executed, newAccount(), { payer: payerB });
    const close = vi.spyOn(h.grantLimits, "closeRegistration").mockImplementation(() => {
      throw new Error("limits broken");
    });
    const session = await h.attach(attached, { ip: ip() });
    expect(session.ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
    expect((await h.view(attached)).body).toMatchObject({ state: "attached" });
    const posted = await h.post(executed, await h.request(executed, { signer: payerB }));
    expect(posted.status).toBe(202);
    await h.scheduler.drain();
    expect((await h.get(executed)).body).toMatchObject({ state: "bundle_ready" });
    expect(h.runs("executor-session")).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(2);
    close.mockRestore();
    expect(h.fatals).toEqual([]);
    expect(h.gateway.grantLoad.credentials).toBe(0);
    expect(viewOf(await h.grantView(attached, {}, ip()))).toMatchObject({ status: "claimed", claim: { path: "payer" } });
    expect(viewOf(await h.grantView(executed, {}, ip()))).toMatchObject({ status: "claimed", claim: { path: "witness-executor" } });
    if (session.ok) {
      session.verifier.destroy();
      session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    }
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
  });

  it("the grant limits throwing on the grant paths: a creation is 500 with nothing published or kept; an attach is 500 with no claim and no unit held; a release that throws still ends the session and returns the shared units", async () => {
    const h = await setup();
    const boom = (): never => {
      throw new Error("limits broken");
    };
    // chargeRegistration.
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const chargeRegistration = vi.spyOn(h.grantLimits, "chargeRegistration").mockImplementation(boom);
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 500, code: "internal" });
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
    expect(h.gateway.grantLoad.credentials).toBe(0);
    chargeRegistration.mockRestore();
    expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
    const digest = h.grantDigest(grant);
    // chargeAttach; takeGranteeSession.
    for (const method of ["chargeAttach", "takeGranteeSession"] as const) {
      const spy = vi.spyOn(h.grantLimits, method).mockImplementation(boom);
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() })), method).toEqual({ status: 500, code: "internal" });
      spy.mockRestore();
      expect(existsSync(h.recordFile(p))).toBe(false);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      expect(h.gateway.grantLoad).toEqual({ credentials: 1, openRegistrations: 1, granteeSessions: 0 });
    }
    await turns();
    expect(h.verifier.accepts).toBe(0);
    // releaseGranteeSession.
    const session = await h.attachGrantee(p, await h.granteeHeader(p, digest, worker), { ip: ip() });
    if (!session.ok) throw new Error("not attached");
    const release = vi.spyOn(h.grantLimits, "releaseGranteeSession").mockImplementation(boom);
    session.verifier.destroy();
    expect(() => session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 })).not.toThrow();
    expect(release).toHaveBeenCalledTimes(1);
    release.mockRestore();
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(viewOf(await h.grantView(p, {}, ip()))).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "closed", end: { reason: "peer_closed" } } });
    expect(h.fatals).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A real gateway process
// ---------------------------------------------------------------------------------------------------------------

/** A harness that only holds directories, the Verifier double and the Router double's purchases: the gateway is a daemon. */
async function daemonHarness(): Promise<FrontHarness> {
  const h = new FrontHarness();
  open.push(h);
  await h.verifier.start();
  h.sessions = new SessionStore(h.dataDir);
  h.grants = new GrantStore(h.dataDir);
  return h;
}

function grantAnswer(response: RawResponse | undefined): { status: number; body: unknown } {
  if (response === undefined) throw new Error("no response");
  return { status: response.status, body: response.json() };
}

function daemonConfig(h: FrontHarness, purchases: readonly Purchase[]): DaemonConfig {
  return {
    dataDir: h.dataDir,
    runDir: h.runDir,
    controlFile: h.controlFile,
    stateDir: path.join(h.root, "daemon"),
    purchases: purchases.map((p) => {
      const entry = h.facts.purchases.get(p.paymentId)!;
      return { facts: entry.facts, owner: entry.owner };
    }),
    workerExecutor: true,
  };
}

describe("WET-4: the registration record's publication, the gateway process killed at each step", () => {
  it("SIGKILL before the rename: no answer, no registration after the restart (the temp file removed), `grant_not_found` truthfully, and the creation is possible", { timeout: 120_000 }, async () => {
    const h = await daemonHarness();
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const config = daemonConfig(h, [p]);
    const first = await startDaemon({ ...config, grantPause: { point: "record_tmp_written" } });
    daemons.push(first);
    const registering = h.httpRegister(first.port, p, grant);
    await first.paused();
    expect(readdirSync(h.grants.grantsDir).some((name) => name.endsWith(".tmp"))).toBe(true);
    expect(existsSync(h.grantRecordFile(p))).toBe(false);
    await first.kill();
    expect(await registering).toBeUndefined();

    const second = await startDaemon(config);
    daemons.push(second);
    expect(second.pid).not.toBe(first.pid);
    expect(second.recovered).toMatchObject({ grantTemps: 1, grantsOpen: 0, grantsKept: 0, grantsUnreadable: 0 });
    expect(readdirSync(h.grants.grantsDir)).toEqual([]);
    expect(grantAnswer(await h.httpGrantView(second.port, p))).toEqual({ status: 404, body: { error: "grant_not_found" } });
    expect(grantAnswer(await h.httpGranteeAttach(second.port, p, await h.granteeHeader(p, h.grantDigest(grant), worker)))).toEqual({ status: 404, body: { error: "grant_not_registered" } });
    expect(grantAnswer(await h.httpRegister(second.port, p, grant)).status).toBe(201);
    const attached = (await h.httpGranteeAttach(second.port, p, await h.granteeHeader(p, h.grantDigest(grant), worker)))!;
    expect(attached.status).toBe(101);
    await until(() => h.verifier.accepts === 1);
  });

  it("SIGKILL between the rename and the directory fsync: no answer; after the restart the record that survived is `registered`, counted as open, and without credentials — the grantee gets final_order_unavailable, R's replay re-arms nothing", { timeout: 120_000 }, async () => {
    const h = await daemonHarness();
    const p = h.bought();
    const worker = newAccount();
    const grant = await h.grant(p, worker.address);
    const digest = h.grantDigest(grant);
    const config = daemonConfig(h, [p]);
    const first = await startDaemon({ ...config, grantPause: { point: "record_renamed" } });
    daemons.push(first);
    const registering = h.httpRegister(first.port, p, grant);
    await first.paused();
    expect(existsSync(h.grantRecordFile(p))).toBe(true);
    await first.kill();
    expect(await registering).toBeUndefined();
    // The record holds the permitted fields only, whatever state the process died in.
    const onDisk = readFileSync(h.grantRecordFile(p), "utf8");
    for (const secret of [grant.payerSignature.slice(2), p.owner.ownerKey, p.owner.token]) expect(onDisk.includes(secret)).toBe(false);

    const second = await startDaemon(config);
    daemons.push(second);
    expect(second.recovered).toMatchObject({ grantTemps: 0, grantsOpen: 1, grantsKept: 0, grantsUnreadable: 0 });
    const view = grantAnswer(await h.httpGrantView(second.port, p));
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ status: "registered", grantSha256: digest, grantee: worker.address });
    expect(grantAnswer(await h.httpGranteeAttach(second.port, p, await h.granteeHeader(p, digest, worker)))).toEqual({ status: 503, body: { error: "final_order_unavailable" } });
    expect(grantAnswer(await h.httpRegister(second.port, p, grant)).status).toBe(200);
    expect(grantAnswer(await h.httpGranteeAttach(second.port, p, await h.granteeHeader(p, digest, worker, { nonce: "d".repeat(32) })))).toEqual({ status: 503, body: { error: "final_order_unavailable" } });
    expect(existsSync(h.recordFile(p))).toBe(false);
    await second.kill();
    await turns();
    expect(h.verifier.accepts).toBe(0);
  });
});

interface SessionKill {
  readonly name: string;
  readonly winner: "grantee" | "payer";
  readonly point: PausePoint;
  /** Which publication of the session's record: 1 `attaching` (the claim), 2 `attached`. */
  readonly write: 1 | 2;
  readonly accepts: 0 | 1;
  readonly attachedAtMs: boolean;
}

const SESSION_KILLS: readonly SessionKill[] = [
  { name: "the grantee's claim renamed, its directory not synced", winner: "grantee", point: "record_renamed", write: 1, accepts: 0, attachedAtMs: false },
  { name: "the grantee's claim durable, before the dial", winner: "grantee", point: "record_synced", write: 1, accepts: 0, attachedAtMs: false },
  { name: "after the dial, before the grantee's `attached` record is renamed into place", winner: "grantee", point: "record_tmp_written", write: 2, accepts: 1, attachedAtMs: false },
  { name: "the grantee's `attached` record DURABLE, before the 101 is written", winner: "grantee", point: "record_synced", write: 2, accepts: 1, attachedAtMs: true },
  { name: "the payer's `attached` record DURABLE, before the 101 is written (a registered purchase)", winner: "payer", point: "record_synced", write: 2, accepts: 1, attachedAtMs: true },
];

describe("WET-2 / WET-3: the session record of a registered purchase, the gateway process killed at each step [G11, G12]", () => {
  for (const kill of SESSION_KILLS) {
    it(`SIGKILL ${kill.name}: no 101; ${kill.accepts} accept(s); after the restart \`claimed\` on path ${kill.winner}, failed{interrupted}, attachedAtMs ${kill.attachedAtMs ? "present" : "absent"}`, { timeout: 120_000 }, async () => {
      const h = await daemonHarness();
      const p = h.bought();
      const worker = newAccount();
      const grant = await h.grant(p, worker.address);
      const digest = h.grantDigest(grant);
      const config = daemonConfig(h, [p]);
      const first = await startDaemon({ ...config, pause: { point: kill.point, write: kill.write } });
      daemons.push(first);
      expect(grantAnswer(await h.httpRegister(first.port, p, grant)).status).toBe(201);
      const attaching = kill.winner === "grantee" ? h.httpGranteeAttach(first.port, p, await h.granteeHeader(p, digest, worker, { nonce: "7".repeat(32) })) : h.httpAttach(first.port, p);
      await first.paused();
      // The gateway is stopped dead. An accept it caused is awaited; that it wrote no 101 is certain once it is gone:
      // bytes it had written before stopping would arrive before the connection's end.
      await until(() => h.verifier.accepts >= kill.accepts);
      // The record being published when the process stopped: still the temp file before the rename, the record after.
      const paused = JSON.parse(readFileSync(kill.point === "record_tmp_written" ? `${h.recordFile(p)}.tmp` : h.recordFile(p), "utf8")) as Record<string, unknown>;
      await first.kill();
      await turns();
      expect(await attaching).toBeUndefined();
      expect(h.verifier.accepts).toBe(kill.accepts);
      if (kill.accepts === 1) await until(() => h.verifier.closed === 1);
      if (kill.winner === "grantee") expect(paused).toMatchObject({ path: "grantee", attachedBy: worker.address, grantSha256: digest });
      if (kill.point === "record_synced" && kill.write === 2) expect(paused).toMatchObject({ state: "attached", attachedAtMs: expect.any(Number) });

      const second = await startDaemon(config);
      daemons.push(second);
      expect(second.pid).not.toBe(first.pid);
      expect(second.recovered).toMatchObject({ sessionsInterrupted: 1, sessionsKept: 0, sessionsUnreadable: 0, grantsOpen: 0, grantsKept: 1 });
      const answer = grantAnswer(await h.httpGrantView(second.port, p));
      expect(answer.status).toBe(200);
      const parsed = parseGrantView(answer.body);
      if (!parsed.ok) throw new Error(parsed.reason);
      const view = parsed.value;
      expect(view).toMatchObject({ status: "claimed", grantSha256: digest, grantee: worker.address, claim: { path: kill.winner, state: "failed", end: { reason: "interrupted" } } });
      expect(view.claim!.attachedAtMs !== undefined).toBe(kill.attachedAtMs);
      if (kill.attachedAtMs) expect(view.claim!.attachedAtMs).toBe(paused["attachedAtMs"]);
      // Live byte counts died with the process and are not invented.
      expect(view.claim!.bytes).toBeUndefined();
      if (kill.winner === "grantee") expect(view.claim).toMatchObject({ grantSha256: digest, attachedBy: worker.address, nonce: "7".repeat(32) });
      else expect(["grantSha256", "attachedBy", "nonce"].some((key) => Object.hasOwn(view.claim!, key))).toBe(false);
      // The v1 view on the old path: unchanged in shape, for either winner.
      const old = (await h.httpView(second.port, p))!;
      expect(old.status).toBe(200);
      expect(parseVerifierSessionView(old.json()).ok).toBe(true);
      // The claim is kept: nobody attaches again, by either path, and nothing more is connected.
      expect(grantAnswer(await h.httpGranteeAttach(second.port, p, await h.granteeHeader(p, digest, worker, { nonce: "8".repeat(32) })))).toEqual({ status: 409, body: { error: "session_exists" } });
      expect((await h.httpAttach(second.port, p, { nonce: "c".repeat(32) }))!.status).toBe(409);
      await second.kill();
      await turns();
      expect(h.verifier.accepts).toBe(kill.accepts);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The heap of a real gateway process
// ---------------------------------------------------------------------------------------------------------------

interface HeapCase {
  readonly name: string;
  readonly p: Purchase;
  readonly owner: Caller;
  readonly payer: Account;
  readonly worker: Account;
  readonly grant: ExecutionGrant;
  readonly digest: string;
}

describe("WET-4: the owners' credentials on the heap of a real gateway process", () => {
  it("present while the registration is open; gone after a grantee claim, a payer claim, a witness execution, a terminal refusal and the expiry; never presented for another purchase", { timeout: 300_000 }, async () => {
    const h = await daemonHarness();
    const names = ["grantee-claim", "payer-claim", "execution", "terminal-refusal", "expiry", "still-open"] as const;
    // The gateway's clock is FROZEN at `startedAt` once the daemon is up, and later set to `startedAt + 100 s`:
    // nothing below depends on how long the machine takes.
    const startedAt = Date.now();
    const cases: HeapCase[] = [];
    const hashed: { facts: DaemonConfig["purchases"][number]["facts"]; ownerSha256: OwnerSha256 }[] = [];
    for (const name of names) {
      const payer = newAccount();
      // The values the search looks for: they exist in THIS process and in the requests it sends. The daemon's
      // Router double is given their hashes only.
      const owner: Caller = { principalId: `heap-principal-${name}`, token: `HEAPTOKEN${randomBytes(12).toString("hex")}`, ownerKey: `HEAPOWNER${randomBytes(12).toString("hex")}` };
      // The purchase whose attach is refused terminally: its session deadline is close enough to pass the margin
      // when the clock is moved, while its grant (which ends with it) is still unexpired.
      const deadlines = name === "terminal-refusal" ? { sessionBy: startedAt + 110_000, credentialExpiresAt: startedAt + 600_000 } : { sessionBy: startedAt + 600_000, credentialExpiresAt: startedAt + 600_000 };
      const p: Purchase = { ...h.bought({ payer: payer.address, deadlines }), owner };
      const worker = newAccount();
      const expiresAtMs = name === "terminal-refusal" ? startedAt + 110_000 : name === "expiry" ? startedAt + 40_000 : startedAt + 119_000;
      const grant = await h.grant(p, worker.address, { signer: payer, expiresAtMs });
      cases.push({ name, p, owner, payer, worker, grant, digest: h.grantDigest(grant) });
      hashed.push({ facts: h.facts.purchases.get(p.paymentId)!.facts, ownerSha256: { principalId: sha256Hex(owner.principalId), token: sha256Hex(owner.token), ownerKey: sha256Hex(owner.ownerKey) } });
    }
    const byName = (name: (typeof names)[number]): HeapCase => cases.find((c) => c.name === name)!;
    const daemon = await startDaemon({ dataDir: h.dataDir, runDir: h.runDir, controlFile: h.controlFile, stateDir: path.join(h.root, "daemon"), purchases: [], hashedPurchases: hashed, workerExecutor: true, control: true });
    daemons.push(daemon);
    // The daemon's configuration on disk names no credential value.
    const configText = readFileSync(path.join(h.root, "daemon", "config.json"), "utf8");
    for (const c of cases) for (const value of [c.owner.token, c.owner.ownerKey]) expect(configText.includes(value)).toBe(false);

    const state = async (): Promise<{ grantLoad: { credentials: number; openRegistrations: number; granteeSessions: number }; sessionLoad: { pending: number; sessions: number }; factsReads: { paymentId: string; ownerKeySha256: string }[] }> =>
      (await daemonControl(daemon, "GET", "/state")) as never;
    const snapshot = async (name: string): Promise<Buffer> => {
      await daemonControl(daemon, "POST", `/heap?name=${name}`);
      const file = path.join(h.root, "daemon", `${name}.heapsnapshot`);
      const bytes = readFileSync(file);
      rmSync(file);
      return bytes;
    };
    const settled = async (check: (s: Awaited<ReturnType<typeof state>>) => boolean, what: string): Promise<void> => {
      let last = await state();
      const started = Date.now();
      while (!check(last)) {
        if (Date.now() - started > 60_000) throw new Error(`timed out waiting for ${what}`);
        await turns(20);
        last = await state();
      }
    };

    await daemonControl(daemon, "POST", `/clock?nowMs=${startedAt}`);
    for (const c of cases) expect(grantAnswer(await h.httpRegister(daemon.port, c.p, c.grant)).status, c.name).toBe(201);
    expect((await state()).grantLoad).toEqual({ credentials: 6, openRegistrations: 6, granteeSessions: 0 });
    // The positive control: every owner's token and owner key is on the heap while its registration is open.
    const before = await snapshot("before");
    for (const c of cases) {
      expect(before.includes(c.owner.ownerKey), `${c.name}: owner key while registered`).toBe(true);
      expect(before.includes(c.owner.token), `${c.name}: token while registered`).toBe(true);
    }

    // A claim by the grantee, run to its end.
    const grantee = byName("grantee-claim");
    const stream = (await h.httpGranteeAttach(daemon.port, grantee.p, await h.granteeHeader(grantee.p, grantee.digest, grantee.worker, { expiresAtMs: startedAt + 20_000 })))!;
    expect(stream.status).toBe(101);
    await until(() => h.verifier.accepts === 1);
    stream.socket.destroy();
    await settled((s) => s.sessionLoad.sessions === 0, "the grantee's session to end");
    // A claim by the payer's own attach (which presents the same credentials itself), run to its end.
    const byPayer = byName("payer-claim");
    const own = (await h.httpAttach(daemon.port, byPayer.p, { signer: byPayer.payer, expiresAtMs: startedAt + 20_000 }))!;
    expect(own.status).toBe(101);
    await until(() => h.verifier.accepts === 2);
    own.socket.destroy();
    await settled((s) => s.sessionLoad.sessions === 0, "the payer's session to end");
    // A witness execution, run to a terminal state (the gateway holds the caller for its own facts read until then).
    const execution = byName("execution");
    const body = await h.request(execution.p, { signer: execution.payer, expiresAtMs: startedAt + 100_000 });
    const posted = (await rawRequest(daemon.port, requestText(execution.p.paymentId, [...h.credentialHeaders(execution.p), ["content-type", "application/json"], ["content-length", String(body.length)], ["connection", "close"]], { method: "POST", target: "/v1/executions" }), { extra: body }))!;
    expect(posted.status).toBe(202);
    // Its end is read from the execution record on disk (the read route is rate-limited; the record is the truth).
    const executionRecord = path.join(h.dataDir, "executions", `${recordKey(execution.p.paymentId)}.json`);
    const executionState = (): string => {
      try {
        return String((JSON.parse(readFileSync(executionRecord, "utf8")) as { state?: unknown }).state);
      } catch {
        return "unreadable";
      }
    };
    await until(() => ["bundle_ready", "failed", "expired"].includes(executionState()), 120_000, "the execution's terminal state");

    // The clock: 10 s before the terminal-refusal purchase's session deadline. Its grant (ending with that
    // deadline) is unexpired; the `expiry` grant (40 s) has lapsed; the `still-open` one (119 s) has not.
    const refusal = byName("terminal-refusal");
    await daemonControl(daemon, "POST", `/clock?nowMs=${startedAt + 100_000}`);
    const refused = grantAnswer(await h.httpGranteeAttach(daemon.port, refusal.p, await h.granteeHeader(refusal.p, refusal.digest, refusal.worker, { expiresAtMs: startedAt + 105_000 })));
    expect(refused).toEqual({ status: 409, body: { error: "deadline_too_close" } });
    const expired = byName("expiry");
    expect(grantAnswer(await h.httpGrantView(daemon.port, expired.p)).body).toMatchObject({ status: "lapsed" });
    const remaining = byName("still-open");
    expect(grantAnswer(await h.httpGrantView(daemon.port, remaining.p)).body).toMatchObject({ status: "registered" });

    const after = await state();
    // One owner's credentials are left. Two registrations still count as open: the untouched one, and the one whose
    // attach was refused — a refusal is not a claim, so its place is released by the grant's expiry.
    expect(after.grantLoad).toEqual({ credentials: 1, openRegistrations: 2, granteeSessions: 0 });
    // Every facts read presented the owner key of the purchase it read — never another purchase's.
    const ownerOf = new Map(cases.map((c) => [c.p.paymentId, sha256Hex(c.owner.ownerKey)]));
    expect(after.factsReads.length).toBeGreaterThanOrEqual(cases.length + 4);
    for (const readOf of after.factsReads) expect(readOf.ownerKeySha256, readOf.paymentId).toBe(ownerOf.get(readOf.paymentId));
    // The grantee attaches read the facts with the kept credentials: the grantee sent none.
    expect(after.factsReads.filter((readOf) => readOf.paymentId === grantee.p.paymentId)).toHaveLength(2);
    expect(after.factsReads.filter((readOf) => readOf.paymentId === refusal.p.paymentId)).toHaveLength(2);

    const afterwards = await snapshot("after");
    for (const c of cases) {
      const expected = c.name === "still-open";
      expect(afterwards.includes(c.owner.ownerKey), `${c.name}: owner key after its terminal path`).toBe(expected);
      expect(afterwards.includes(c.owner.token), `${c.name}: token after its terminal path`).toBe(expected);
    }
    await daemon.kill();
    await turns();
    expect(h.verifier.accepts).toBe(2);
  });
});

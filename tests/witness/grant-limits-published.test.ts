/**
 * WET-5, the "published = enforced" part (specs/worker-executor-design.md 5.4, 13; task WS2): every row of design
 * 5.4 read from `GET /v1/witness`'s `verifierGrants`, and driven to exactly that number — the request after it is
 * refused. Run with design 5.4's values AND with other values given to the gateway, so the published object is shown
 * to be the one the checks read (one source), not a second copy of the same numbers.
 *
 * Accepts and dials are counted outside the code under test; the clock is the harness's; every wait is a barrier on
 * an observed state. Keys are generated per run.
 */
import { existsSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { type ExecutionGrant } from "../../packages/protocol/src/execution-grant.js";
import { VERIFIER_SESSION_LIMITS, type Answer, type AttachSessionResult } from "../../witness/src/gateway.js";
import { GRANT_LIMITS_V1, type GrantLimitValues } from "../../witness/src/grant-limits.js";
import { frontHarness, newAccount, turns, until, type Account, type FrontHarness } from "./front-harness.js";
import { type Purchase } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });

const open: FrontHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) {
    h.removePause();
    await h.cleanup();
  }
});

interface PublishedGrants {
  readonly registerPath: string;
  readonly sessionPath: string;
  readonly upgrade: string;
  readonly grantMaxAheadMs: number;
  readonly registrationsPerMinute: { readonly perAddress: number; readonly perPrincipal: number; readonly perPayer: number; readonly perGranteeKey: number };
  readonly openRegistrations: { readonly perPayer: number; readonly perGranteeKey: number };
  readonly attachesPerMinute: { readonly perAddress: number; readonly perGranteeKey: number };
  readonly concurrent: { readonly perGranteeKey: number; readonly perPayer: number; readonly perAddress: number; readonly total: number };
}

/** Values other than design 5.4's, given to the gateway: what it publishes must follow. */
const OTHER_VALUES: GrantLimitValues = {
  registrationsPerMinute: { perPayer: 3, perGranteeKey: 4 },
  openRegistrations: { perPayer: 1, perGranteeKey: 3 },
  attachesPerMinute: { perGranteeKey: 3 },
  concurrent: { perGranteeKey: 2 },
};

const VARIANTS: readonly { readonly name: string; readonly values: GrantLimitValues; readonly verifierSessions?: number }[] = [
  { name: "design 5.4's values", values: GRANT_LIMITS_V1 },
  { name: "other values given to the gateway", values: OTHER_VALUES, verifierSessions: 4 },
];

async function setup(variant: (typeof VARIANTS)[number]): Promise<FrontHarness> {
  const h = await frontHarness((harness) => {
    harness.config = { requesterExecutor: "on", workerExecutor: "on", sessionPauseFile: harness.pauseFile, ...(variant.verifierSessions === undefined ? {} : { verifierSessions: variant.verifierSessions }) };
    harness.grantLimitValues = variant.values;
  });
  open.push(h);
  return h;
}

/** What GET /v1/witness states right now. */
function published(h: FrontHarness): PublishedGrants {
  const answer = h.gateway.describe();
  expect(answer.status).toBe(200);
  // The description goes on the wire as JSON: read it as a client would.
  return (JSON.parse(JSON.stringify(answer.body)) as { verifierGrants: PublishedGrants }).verifierGrants;
}

function codeOf(result: AttachSessionResult | Answer): { status: number; code: unknown } {
  const answer = "ok" in result ? (result.ok ? { status: 101, body: {} } : result.answer) : result;
  return { status: answer.status, code: (answer.body as Record<string, unknown>)["error"] };
}

let addresses = 0;
/** A client address nobody has used yet. */
const ip = (): string => `198.20.${Math.floor(addresses / 250)}.${1 + (addresses++ % 250)}`;

/** Registers a grant of a new purchase of `payer` to `worker`; returns the answer and what an attach needs. */
async function register(h: FrontHarness, payer: Account, worker: Account, options: { expiresAtMs?: number; address?: string } = {}): Promise<{ p: Purchase; grant: ExecutionGrant; digest: string; answer: Answer }> {
  const p = h.bought({ payer: payer.address });
  const grant = await h.grant(p, worker.address, { signer: payer, ...(options.expiresAtMs === undefined ? {} : { expiresAtMs: options.expiresAtMs }) });
  return { p, grant, digest: h.grantDigest(grant), answer: await h.register(p, grant, { ip: options.address ?? ip() }) };
}

/** The purchase's claim taken by its PAYER's own attach (which then lapses): releases the open registration, spends nothing of the grantee key. */
async function claimByPayer(h: FrontHarness, p: Purchase, payer: Account): Promise<void> {
  expect((await h.attach(p, { signer: payer, ip: ip(), clientAlive: () => false })).ok).toBe(false);
  expect(existsSync(h.recordFile(p))).toBe(true);
}

for (const variant of VARIANTS) {
  describe(`WET-5 published = enforced, with ${variant.name} [WF-5, WT-8]`, () => {
    it("the published object is design 5.4's schema and is built from the values the gateway enforces", async () => {
      const h = await setup(variant);
      const pub = published(h);
      const values = h.gateway.grantLimitValues;
      expect(values).toEqual(variant.values);
      const total = variant.verifierSessions ?? VERIFIER_SESSION_LIMITS.sessionsDefault;
      expect(pub).toEqual({
        registerPath: "/v1/verifier-grants",
        sessionPath: "/v1/verifier-grants/{paymentId}/session",
        upgrade: "subetha-verifier-grant-stream/1",
        grantMaxAheadMs: 120_000,
        registrationsPerMinute: { perAddress: VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress, perPrincipal: VERIFIER_SESSION_LIMITS.attachesPerMinutePerPrincipal, perPayer: values.registrationsPerMinute.perPayer, perGranteeKey: values.registrationsPerMinute.perGranteeKey },
        openRegistrations: { perPayer: values.openRegistrations.perPayer, perGranteeKey: values.openRegistrations.perGranteeKey },
        attachesPerMinute: { perAddress: VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress, perGranteeKey: values.attachesPerMinute.perGranteeKey },
        concurrent: { perGranteeKey: values.concurrent.perGranteeKey, perPayer: VERIFIER_SESSION_LIMITS.sessionsPerPayer, perAddress: VERIFIER_SESSION_LIMITS.sessionsPerAddress, total },
      });
      // The shared pools are the same numbers `verifierSessions` publishes for payer attaches.
      const sessions = (JSON.parse(JSON.stringify(h.gateway.describe().body)) as { verifierSessions: { concurrent: Record<string, number>; attachesPerMinute: Record<string, number> } }).verifierSessions;
      expect(pub.concurrent.total).toBe(sessions.concurrent["total"]);
      expect(pub.concurrent.perPayer).toBe(sessions.concurrent["perPayer"]);
      expect(pub.concurrent.perAddress).toBe(sessions.concurrent["perAddress"]);
      expect(pub.attachesPerMinute.perAddress).toBe(sessions.attachesPerMinute["perAddress"]);
      expect(pub.registrationsPerMinute.perPrincipal).toBe(sessions.attachesPerMinute["perPrincipal"]);
    });

    it("registrationsPerMinute.perPayer: the payer's next registration after the published number is refused 429; another payer is not", async () => {
      const h = await setup(variant);
      const n = published(h).registrationsPerMinute.perPayer;
      const payer = newAccount();
      for (let i = 0; i < n; i += 1) {
        const made = await register(h, payer, newAccount());
        expect(made.answer.status, `registration ${i + 1}`).toBe(201);
        // Claimed at once: the open-registration count is not what refuses.
        await claimByPayer(h, made.p, payer);
      }
      const over = await register(h, payer, newAccount());
      expect(codeOf(over.answer)).toEqual({ status: 429, code: "rate_limited" });
      expect(existsSync(h.grantRecordFile(over.p))).toBe(false);
      expect((await register(h, newAccount(), newAccount())).answer.status).toBe(201);
    });

    it("registrationsPerMinute.perGranteeKey: registrations from several payers for one key are refused after the published number", async () => {
      const h = await setup(variant);
      const n = published(h).registrationsPerMinute.perGranteeKey;
      const worker = newAccount();
      for (let i = 0; i < n; i += 1) {
        const payer = newAccount();
        const made = await register(h, payer, worker);
        expect(made.answer.status, `registration ${i + 1}`).toBe(201);
        await claimByPayer(h, made.p, payer);
      }
      expect(codeOf((await register(h, newAccount(), worker)).answer)).toEqual({ status: 429, code: "rate_limited" });
      expect((await register(h, newAccount(), newAccount())).answer.status).toBe(201);
    });

    it("openRegistrations.perPayer and .perGranteeKey: refused after the published number of open registrations; a claim frees one", async () => {
      const h = await setup(variant);
      const pub = published(h);
      // Per payer.
      const payer = newAccount();
      const made = [];
      for (let i = 0; i < pub.openRegistrations.perPayer; i += 1) {
        const r = await register(h, payer, newAccount());
        expect(r.answer.status, `open ${i + 1}`).toBe(201);
        made.push(r);
      }
      expect(codeOf((await register(h, payer, newAccount())).answer)).toEqual({ status: 429, code: "rate_limited" });
      await claimByPayer(h, made[0]!.p, payer);
      expect((await register(h, payer, newAccount())).answer.status).toBe(201);
      // Per grantee key.
      const worker = newAccount();
      const byKey = [];
      for (let i = 0; i < pub.openRegistrations.perGranteeKey; i += 1) {
        const owner = newAccount();
        const r = await register(h, owner, worker);
        expect(r.answer.status, `open for the key ${i + 1}`).toBe(201);
        byKey.push({ ...r, owner });
      }
      expect(codeOf((await register(h, newAccount(), worker)).answer)).toEqual({ status: 429, code: "rate_limited" });
      await claimByPayer(h, byKey[0]!.p, byKey[0]!.owner);
      expect((await register(h, newAccount(), worker)).answer.status).toBe(201);
      await turns();
      expect(h.verifier.accepts).toBe(0);
    });

    it("attachesPerMinute.perGranteeKey: the key's authenticated attach after the published number is refused 429", async () => {
      const h = await setup(variant);
      const n = published(h).attachesPerMinute.perGranteeKey;
      const worker = newAccount();
      const { p, digest } = await register(h, newAccount(), worker).then((r) => {
        expect(r.answer.status).toBe(201);
        return r;
      });
      // Authenticated and refused by the pause (not terminal): each one is charged to the key.
      h.writePause("pause");
      for (let i = 0; i < n; i += 1) {
        expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { nonce: i.toString(16).padStart(32, "0") }), { ip: ip() })), `attempt ${i + 1}`).toEqual({ status: 503, code: "mode_off" });
      }
      h.removePause();
      expect(codeOf(await h.attachGrantee(p, await h.granteeHeader(p, digest, worker, { nonce: "e".repeat(32) }), { ip: ip() }))).toEqual({ status: 429, code: "rate_limited" });
      expect(existsSync(h.recordFile(p))).toBe(false);
    });

    it("concurrent.perGranteeKey, .perPayer, .perAddress and .total: the session after each published number is refused 429 no_capacity, and nothing more is connected", async () => {
      const h = await setup(variant);
      const pub = published(h);
      const noCapacity = { status: 429, code: "no_capacity" };
      const sessions: Extract<AttachSessionResult, { ok: true }>[] = [];
      const attach = async (r: { p: Purchase; digest: string }, worker: Account, address = ip()): Promise<AttachSessionResult> => {
        const result = await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, worker), { ip: address });
        if (result.ok) sessions.push(result);
        return result;
      };
      const endAll = (): void => {
        for (const session of sessions.splice(0)) {
          session.verifier.destroy();
          session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
        }
      };
      let accepts = 0;

      // Per grantee key: grants from different payers, attached from different addresses.
      const worker = newAccount();
      const forKey = [];
      for (let i = 0; i <= pub.concurrent.perGranteeKey; i += 1) forKey.push(await register(h, newAccount(), worker));
      for (const r of forKey.slice(0, pub.concurrent.perGranteeKey)) expect((await attach(r, worker)).ok).toBe(true);
      expect(codeOf(await attach(forKey.at(-1)!, worker))).toEqual(noCapacity);
      accepts += pub.concurrent.perGranteeKey;
      await until(() => h.verifier.accepts === accepts);
      endAll();

      // Per payer: one payer, two grants to two keys (the second registered once the first is claimed, so that the
      // open-registration count is not what is tested).
      const payer = newAccount();
      const keys = [newAccount(), newAccount()];
      expect(pub.concurrent.perPayer).toBe(1);
      const firstOfPayer = await register(h, payer, keys[0]!);
      expect((await attach(firstOfPayer, keys[0]!)).ok).toBe(true);
      const secondOfPayer = await register(h, payer, keys[1]!);
      expect(secondOfPayer.answer.status).toBe(201);
      expect(codeOf(await attach(secondOfPayer, keys[1]!))).toEqual(noCapacity);
      accepts += 1;
      await until(() => h.verifier.accepts === accepts);
      endAll();

      // Per address.
      expect(pub.concurrent.perAddress).toBe(1);
      const address = ip();
      const [k1, k2] = [newAccount(), newAccount()];
      const a = await register(h, newAccount(), k1);
      const b = await register(h, newAccount(), k2);
      expect((await attach(a, k1, address)).ok).toBe(true);
      expect(codeOf(await attach(b, k2, address))).toEqual(noCapacity);
      accepts += 1;
      await until(() => h.verifier.accepts === accepts);
      endAll();

      // The total: distinct in every other respect.
      const forTotal = [];
      for (let i = 0; i <= pub.concurrent.total; i += 1) {
        const key = newAccount();
        forTotal.push({ r: await register(h, newAccount(), key), key });
      }
      for (const { r, key } of forTotal.slice(0, pub.concurrent.total)) expect((await attach(r, key)).ok).toBe(true);
      expect(codeOf(await attach(forTotal.at(-1)!.r, forTotal.at(-1)!.key))).toEqual(noCapacity);
      accepts += pub.concurrent.total;
      await until(() => h.verifier.accepts === accepts);
      expect(h.gateway.sessionLoad.sessions).toBe(pub.concurrent.total);
      endAll();
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      await turns();
      expect(h.dials).toHaveLength(accepts);
      expect(h.verifier.accepts).toBe(accepts);
    });
  });
}

describe("WET-5 published = enforced: the pools shared with payer attaches, and the grant horizon", () => {
  it("registrationsPerMinute.perAddress = attachesPerMinute.perAddress: one pool; after the published number from one address both a registration and a grantee attach are refused 429", async () => {
    const h = await setup(VARIANTS[0]!);
    const pub = published(h);
    expect(pub.registrationsPerMinute.perAddress).toBe(pub.attachesPerMinute.perAddress);
    const address = "192.0.2.123";
    const worker = newAccount();
    const known = await register(h, newAccount(), worker);
    expect(known.answer.status).toBe(201);
    const p = h.bought();
    const grant = await h.grant(p, newAccount().address);
    // Half registrations, half grantee attaches, all refused before authentication: each is charged to the address.
    for (let i = 0; i < pub.registrationsPerMinute.perAddress; i += 1) {
      const answer = i % 2 === 0 ? await h.register(p, grant, { ip: address, credentials: { ownerKey: `guess-${i}` } }) : await h.attachGrantee(known.p, await h.granteeHeader(known.p, known.digest, newAccount()), { ip: address });
      expect(codeOf(answer).status, `request ${i + 1}`).toBe(404);
    }
    expect(codeOf(await h.register(p, grant, { ip: address }))).toEqual({ status: 429, code: "rate_limited" });
    expect(codeOf(await h.attachGrantee(known.p, await h.granteeHeader(known.p, known.digest, worker), { ip: address }))).toEqual({ status: 429, code: "rate_limited" });
    // From another address both go through.
    expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
    expect((await h.attachGrantee(known.p, await h.granteeHeader(known.p, known.digest, worker), { ip: ip() })).ok).toBe(true);
  });

  it("registrationsPerMinute.perPrincipal: the principal's registration after the published number is refused 429, from any address", async () => {
    const h = await setup(VARIANTS[0]!);
    const n = published(h).registrationsPerMinute.perPrincipal;
    const p = h.ownedBy(h.bought(), "busy-principal");
    const grant = await h.grant(p, newAccount().address);
    for (let i = 0; i < n; i += 1) expect(codeOf(await h.register(p, grant, { ip: ip(), credentials: { ownerKey: `guess-${i}` } })).status, `request ${i + 1}`).toBe(404);
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 429, code: "rate_limited" });
    const q = h.ownedBy(h.bought(), "quiet-principal");
    expect((await h.register(q, await h.grant(q, newAccount().address), { ip: ip() })).status).toBe(201);
  });

  it("grantMaxAheadMs: a grant expiring within the published horizon registers; one beyond it is 400 signature_expired; so is a grantee request beyond it", async () => {
    const h = await setup(VARIANTS[0]!);
    const ahead = published(h).grantMaxAheadMs;
    const payer = newAccount();
    const within = await register(h, payer, newAccount(), { expiresAtMs: h.now() + ahead - 2_000 });
    expect(within.answer.status).toBe(201);
    const beyond = await register(h, newAccount(), newAccount(), { expiresAtMs: h.now() + ahead + 2_000 });
    expect(codeOf(beyond.answer)).toEqual({ status: 400, code: "signature_expired" });
    expect(existsSync(h.grantRecordFile(beyond.p))).toBe(false);
    const worker = newAccount();
    const r = await register(h, newAccount(), worker);
    expect(codeOf(await h.attachGrantee(r.p, await h.granteeHeader(r.p, r.digest, worker, { expiresAtMs: h.now() + ahead + 2_000 }), { ip: ip() }))).toEqual({ status: 400, code: "signature_expired" });
  });
});

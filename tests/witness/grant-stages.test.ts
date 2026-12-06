/**
 * The worker-executor mode's rollout machinery on the witness (specs/worker-executor-design.md 5.5, 11.3, 12;
 * task WS2): the stage `WITNESS_WORKER_EXECUTOR` (`0` / `restricted` / `1`), restricted membership by the purchase's
 * payer on the one allow-list, the shared pause file's two steps for registrations and grantee attaches, the drain
 * count, restarts, and what GET /v1/witness publishes at each stage. Test ids of design 13: WET-6 (witness side) and
 * WET-14 (the witness's strings, in the three body-privacy states).
 *
 * The server's answers are generated from ONE table copied from the design's matrix (design 5.5 = requester-executor
 * design 7's session column, for this mode by name). Accepts, dials and the Router's reads are counted outside the code
 * under test. Every wait is a barrier on an observed state (a gate the test opens, a count the harness records),
 * never a delay. Keys are generated per run.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BODY_PRIVACY_STATE,
  bodyPrivacySentence,
  grantBody,
  GRANT_PATH,
  GRANT_UPGRADE_TOKEN,
  MAX_GRANT_AHEAD_MS,
  parseGrantView,
  witnessDisclosureWorkerExecutor,
  WORKER_EXECUTOR_FORBIDDEN_PHRASES,
  type BodyPrivacyState,
  type ExecutionGrant,
  type GrantView,
} from "../../packages/protocol/src/execution-grant.js";
import { parseVerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { parseWitnessDescription, providersOfCatalogue } from "../../packages/toolkit/src/witness-client.js";
import {
  DISCLOSURES,
  requesterExecutorWitnessDisclosure,
  restrictedCatalogueProfiles,
  SESSION_DISCLOSURES,
  VERIFIER_SESSION_LIMITS,
  type Answer,
  type AttachSessionResult,
  type GatewayConfig,
  type WorkerExecutorStage,
} from "../../witness/src/gateway.js";
import { GRANT_LIMITS_V1 } from "../../witness/src/grant-limits.js";
import { witnessFromEnv } from "../../witness/src/main.js";
import { frontHarness, gate, newAccount, turns, until, type Account, type FrontHarness } from "./front-harness.js";
import { ORIGIN, OTHER, PAYER, type Purchase } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });

const open: FrontHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) {
    h.removePause();
    await h.cleanup();
  }
});

const ORDINARY = "price-feed";
const RESTRICTED = "price-feed-zusdc";

/** A catalogue whose `inbound` entries mark exactly `restricted` (the gateway refuses a catalogue that disagrees). */
function catalogueMarking(restricted: readonly string[]): unknown {
  return {
    version: "test-1",
    profiles: [{ id: "price", profileId: ORDINARY, inbound: [{ asset: "usdc", profileId: ORDINARY }, ...restricted.map((profileId) => ({ asset: "zusdc", profileId, restricted: true }))] }],
  };
}

function consistent(config: Partial<GatewayConfig>): Partial<GatewayConfig> {
  return Object.hasOwn(config, "restrictedProfiles") && !Object.hasOwn(config, "catalogue") ? { ...config, catalogue: catalogueMarking(config.restrictedProfiles ?? []) } : config;
}

/** Both modes on, the pause file configured; `config` on top. */
async function setup(config: Partial<GatewayConfig> = {}, configure: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  const h = await frontHarness((harness) => {
    harness.config = { requesterExecutor: "on", workerExecutor: "on", sessionPauseFile: harness.pauseFile, ...consistent(config) };
    configure(harness);
  });
  open.push(h);
  return h;
}

/** The process exits and the unit restarts: a new gateway on the same directories, with (possibly) other settings. */
async function restart(h: FrontHarness, config: Partial<GatewayConfig> = {}): Promise<void> {
  for (const session of h.attached.splice(0)) session.verifier.destroy();
  h.config = { ...h.config, ...consistent(config) };
  const result = await h.build().start();
  if (!result.ok) throw new Error(result.reason);
}

function codeOf(result: AttachSessionResult | Answer): { status: number; code: unknown } {
  const answer = "ok" in result ? (result.ok ? { status: 101, body: {} } : result.answer) : result;
  return { status: answer.status, code: (answer.body as Record<string, unknown>)["error"] };
}

function grantViewOf(answer: Answer): GrantView {
  expect([200, 201]).toContain(answer.status);
  const parsed = parseGrantView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

function described(h: FrontHarness): Record<string, unknown> {
  const answer = h.gateway.describe();
  expect(answer.status).toBe(200);
  return answer.body as Record<string, unknown>;
}

let addresses = 0;
/** A client address not used before in this file (the per-address rate and session pool never interfere). */
const ip = (): string => `198.19.${Math.floor(addresses / 250)}.${(addresses++ % 250) + 1}`;

/** A grant of `p` to `worker`, signed by `payer`. */
async function grantOf(h: FrontHarness, p: Purchase, worker: Account, payer: Account = PAYER, options: { expiresAtMs?: number; nonce?: string } = {}): Promise<{ grant: ExecutionGrant; digest: string }> {
  const grant = await h.grant(p, worker.address, { signer: payer, ...options });
  return { grant, digest: h.grantDigest(grant) };
}

/** A purchase of `payer` registered (asserting 201) for a fresh worker key. */
async function registeredFor(h: FrontHarness, payer: Account, overrides: { profileId?: string } = {}): Promise<{ p: Purchase; payer: Account; worker: Account; grant: ExecutionGrant; digest: string; header: (nonce?: string) => Promise<string> }> {
  const p = h.bought({ payer: payer.address, ...overrides });
  const worker = newAccount();
  const { grant, digest } = await grantOf(h, p, worker, payer);
  const answer = await h.register(p, grant, { ip: ip() });
  expect(answer.status, JSON.stringify(answer.body)).toBe(201);
  let nonces = 0;
  return { p, payer, worker, grant, digest, header: (nonce) => h.granteeHeader(p, digest, worker, { nonce: nonce ?? (nonces++).toString(16).padStart(32, "0") }) };
}

// ---------------------------------------------------------------------------------------------------------------
// WET-6: the server's answers, every cell of design 5.5's matrix
// ---------------------------------------------------------------------------------------------------------------

/**
 * Design 5.5 (requester-executor design 7's "new session" column, applied to this mode by name; WF-7: the payer of
 * the purchase decides, the grantee needs no listing). `admitted` = for every payer that owns the purchase; `listed` =
 * the payer on the list, else `503 mode_off`; `mode_off` = `503 mode_off` for everyone. Copied row by row:
 *
 *   | Stage        | Profile    | New registration                        | New grantee attach                      |
 *   | `0`          | ordinary   | `503 mode_off`                          | `503 mode_off`                          |
 *   | `0`          | restricted | `503 mode_off`                          | `503 mode_off`                          |
 *   | `restricted` | ordinary   | payer on the list, else `503 mode_off`  | payer on the list, else `503 mode_off`  |
 *   | `restricted` | restricted | payer on the list, else `503 mode_off`  | payer on the list, else `503 mode_off`  |
 *   | `1`          | ordinary   | admitted                                | admitted                                |
 *   | `1`          | restricted | payer on the list, else `503 mode_off`  | payer on the list, else `503 mode_off`  |
 */
const MATRIX: readonly { readonly stage: WorkerExecutorStage; readonly profile: "ordinary" | "restricted"; readonly registration: "mode_off" | "listed" | "admitted"; readonly attach: "mode_off" | "listed" | "admitted" }[] = [
  { stage: "off", profile: "ordinary", registration: "mode_off", attach: "mode_off" },
  { stage: "off", profile: "restricted", registration: "mode_off", attach: "mode_off" },
  { stage: "restricted", profile: "ordinary", registration: "listed", attach: "listed" },
  { stage: "restricted", profile: "restricted", registration: "listed", attach: "listed" },
  { stage: "on", profile: "ordinary", registration: "admitted", attach: "admitted" },
  { stage: "on", profile: "restricted", registration: "listed", attach: "listed" },
];

const admittedBy = (cell: "mode_off" | "listed" | "admitted", listed: boolean): boolean => cell === "admitted" || (cell === "listed" && listed);

describe("WET-6: stages and restricted membership, every cell of design 5.5's matrix [WO-2, WF-7]", () => {
  for (const row of MATRIX) {
    for (const listed of [true, false]) {
      it(`stage ${row.stage} × ${row.profile} profile × ${listed ? "listed" : "unlisted"} payer: new registration ${row.registration}, new grantee attach ${row.attach}`, async () => {
        const member = newAccount();
        const stranger = newAccount();
        const h = await setup({ workerExecutor: "on", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
        const payer = listed ? member : stranger;
        const profileId = row.profile === "restricted" ? RESTRICTED : ORDINARY;

        // For the attach: a registration made while it was admitted for every payer (stage 1, an ordinary profile),
        // whose facts name the row's profile by the time of the attach, at the row's stage.
        const forAttach = await registeredFor(h, payer);
        h.facts.update(forAttach.p.paymentId, { profileId });
        h.gateway.setWorkerExecutor(row.stage);
        expect(h.gateway.workerExecutorStage).toBe(row.stage);

        // A new registration.
        const forRegistration = h.bought({ payer: payer.address, profileId });
        const { grant } = await grantOf(h, forRegistration, newAccount(), payer);
        const registration = await h.register(forRegistration, grant, { ip: ip() });
        if (admittedBy(row.registration, listed)) {
          expect(grantViewOf(registration).status).toBe("registered");
          expect(registration.status).toBe(201);
        } else {
          // Refused as when the mode is off: the same answer, nothing recorded, nothing charged.
          expect(codeOf(registration)).toEqual({ status: 503, code: "mode_off" });
          expect(codeOf(await h.grantView(forRegistration))).toEqual({ status: 404, code: "grant_not_found" });
        }

        // A new grantee attach.
        const attached = await h.attachGrantee(forAttach.p, await forAttach.header(), { ip: ip() });
        const attachAdmitted = admittedBy(row.attach, listed);
        if (attachAdmitted) {
          expect(attached.ok).toBe(true);
          await until(() => h.verifier.accepts === 1);
          expect(grantViewOf(await h.grantView(forAttach.p)).claim).toMatchObject({ path: "grantee", attachedBy: forAttach.worker.address, state: "attached" });
        } else {
          expect(codeOf(attached)).toEqual({ status: 503, code: "mode_off" });
          // Not terminal: no claim, the registration and the owner's credentials are kept.
          expect(grantViewOf(await h.grantView(forAttach.p)).status).toBe("registered");
          expect(codeOf(await h.view(forAttach.p))).toEqual({ status: 404, code: "session_not_found" });
        }
        await turns();
        expect(h.dials).toHaveLength(attachAdmitted ? 1 : 0);
        expect(h.verifier.accepts).toBe(attachAdmitted ? 1 : 0);
        // S starts no executor and no prover for this mode, whatever the cell [WO-1].
        await h.scheduler.drain();
        expect(h.runs()).toEqual([]);
      });
    }
  }

  it("the named cells: at stage 1 a restricted profile stays closed to an unlisted payer on both paths; at stage restricted a listed payer is admitted on an ordinary profile; the grantee is never listed", async () => {
    const member = newAccount();
    const stranger = newAccount();
    const h = await setup({ workerExecutor: "on", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
    const p = h.bought({ payer: stranger.address, profileId: RESTRICTED });
    expect(codeOf(await h.register(p, (await grantOf(h, p, newAccount(), stranger)).grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    // The same stranger on an ordinary profile is served at stage 1.
    const ordinary = await registeredFor(h, stranger);
    expect((await h.attachGrantee(ordinary.p, await ordinary.header(), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);

    h.gateway.setWorkerExecutor("restricted");
    // The member's worker is a key nobody listed: it is admitted for the member's purchase.
    const listed = await registeredFor(h, member);
    expect(h.gateway.describe().body).toMatchObject({ restricted: { payers: [member.address] } });
    expect((described(h)["restricted"] as { payers: string[] }).payers).not.toContain(listed.worker.address);
    expect((await h.attachGrantee(listed.p, await listed.header(), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 2);
  });

  it("the list is an additional condition, after authentication, on the trusted payer: it reveals nothing and replaces nothing", async () => {
    const member = newAccount();
    const stranger = newAccount();
    const h = await setup({ workerExecutor: "on", requesterExecutorPayers: [member.address] });
    // Registrations made at stage 1, then the stage goes to `restricted`.
    const listed = await registeredFor(h, member);
    const unlisted = await registeredFor(h, stranger);
    h.gateway.setWorkerExecutor("restricted");
    for (const [p, signer] of [[h.bought({ payer: member.address }), member], [h.bought({ payer: stranger.address }), stranger]] as const) {
      const { grant } = await grantOf(h, p, newAccount(), signer);
      // Without ownership: 404 for both alike (never `mode_off`).
      expect(codeOf(await h.register(p, grant, { ip: ip(), credentials: { ownerKey: "not-the-owner" } }))).toEqual({ status: 404, code: "purchase_not_found" });
      // With ownership but another key's signature: the payer check answers, for both alike.
      expect(codeOf(await h.register(p, (await grantOf(h, p, newAccount(), OTHER)).grant, { ip: ip() }))).toEqual({ status: 403, code: "payer_mismatch" });
      // An expired grant is still `signature_expired` before any membership question.
      expect(codeOf(await h.register(p, (await grantOf(h, p, newAccount(), signer, { expiresAtMs: h.now() - 1 })).grant, { ip: ip() }))).toEqual({ status: 400, code: "signature_expired" });
    }
    // Being listed grants nothing on somebody else's purchase: the member signs a grant for the stranger's purchase.
    const foreign = h.bought({ payer: stranger.address });
    expect(codeOf(await h.register(foreign, (await grantOf(h, foreign, newAccount(), member)).grant, { ip: ip() }))).toEqual({ status: 403, code: "payer_mismatch" });
    // Before authentication a grantee attach learns nothing: the complete answer of a stranger's key is the same for
    // the listed and the unlisted payer's purchase.
    const strangerKey = newAccount();
    const forListed = await h.attachGrantee(listed.p, await h.granteeHeader(listed.p, listed.digest, strangerKey), { ip: ip() });
    const forUnlisted = await h.attachGrantee(unlisted.p, await h.granteeHeader(unlisted.p, unlisted.digest, strangerKey), { ip: ip() });
    expect(forListed.ok || forUnlisted.ok).toBe(false);
    expect(forListed.ok ? undefined : forListed.answer).toEqual(forUnlisted.ok ? undefined : forUnlisted.answer);
    expect(codeOf(forUnlisted)).toEqual({ status: 404, code: "grant_not_registered" });
    // The authenticated grantee of the unlisted payer: 503 mode_off, not terminal — at stage 1 again it attaches.
    expect(codeOf(await h.attachGrantee(unlisted.p, await unlisted.header(), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(h.gateway.grantLoad.credentials).toBe(2);
    h.gateway.setWorkerExecutor("on");
    expect((await h.attachGrantee(unlisted.p, await unlisted.header(), { ip: ip() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
  });

  it("a payer removed from the list keeps its retrievals: the grant view, an identical registration (200), a different one (409 with the view); a claimed purchase still answers session_exists; new work is refused; the published list is the enforced one", async () => {
    const member = newAccount();
    const h = await setup({ workerExecutor: "restricted", requesterExecutorPayers: [member.address] });
    expect((described(h)["restricted"] as { payers: string[]; modes: string[] })).toEqual({ modes: ["worker-executor"], profiles: [], payers: [member.address] });
    // A purchase claimed by its grantee (the session ended), and one only registered.
    const claimed = await registeredFor(h, member);
    const session = await h.attachGrantee(claimed.p, await claimed.header(), { ip: ip() });
    if (!session.ok) throw new Error("attach refused");
    session.onEnd("verifier_closed", { toVerifier: 11, fromVerifier: 22 });
    const waiting = await registeredFor(h, member);

    // The operator takes the address off the list (a restart: the list is read at start).
    await restart(h, { requesterExecutorPayers: [] });
    expect(described(h)["restricted"]).toEqual({ modes: ["worker-executor"], profiles: [], payers: [] });
    // Retrieval never consults the list.
    expect(grantViewOf(await h.grantView(claimed.p))).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "closed", bytes: { toVerifier: 11, fromVerifier: 22 } } });
    expect(grantViewOf(await h.grantView(waiting.p)).status).toBe("registered");
    for (const r of [claimed, waiting]) {
      const replay = await h.register(r.p, r.grant, { ip: ip() });
      expect(replay.status).toBe(200);
      const different = await h.register(r.p, (await grantOf(h, r.p, newAccount(), member, { nonce: "f".repeat(32) })).grant, { ip: ip() });
      expect(codeOf(different)).toEqual({ status: 409, code: "grant_exists" });
      expect((different.body as { view: unknown }).view).toEqual(replay.body);
    }
    // The existing claim answers before the list (G5 before G8).
    expect(codeOf(await h.attachGrantee(claimed.p, await claimed.header(), { ip: ip() }))).toEqual({ status: 409, code: "session_exists" });
    // New work is refused.
    const again = h.bought({ payer: member.address });
    expect(codeOf(await h.register(again, (await grantOf(h, again, newAccount(), member)).grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    await turns();
    expect(h.dials).toHaveLength(1);
  });

  it("the requester-executor mode is not changed by this mode's stage: its sessions, executions and published entries are the same at every worker-executor stage", async () => {
    const member = newAccount();
    for (const reStage of ["off", "restricted", "on"] as const) {
      const bodies: unknown[] = [];
      for (const weStage of ["off", "restricted", "on"] as const) {
        const h = await setup({ requesterExecutor: reStage, workerExecutor: weStage, requesterExecutorPayers: [member.address] });
        const body = described(h);
        bodies.push({ modes: (body["modes"] as string[]).filter((mode) => mode !== "worker-executor"), restrictedModes: ((body["modesRestricted"] as string[] | undefined) ?? []).filter((mode) => mode !== "worker-executor"), verifierSessions: body["verifierSessions"], re: (body["disclosures"] as Record<string, string>)["requesterExecutor"] });
        // A payer attach of an unlisted payer: as the requester-executor stage says, whatever this mode's.
        const stranger = newAccount();
        const p = h.bought({ payer: stranger.address });
        const attach = await h.attach(p, { signer: stranger, ip: ip() });
        expect(attach.ok, `${reStage}/${weStage}`).toBe(reStage === "on");
        // A witness execution is admitted as today.
        const q = h.bought({ payer: stranger.address });
        expect((await h.post(q, await h.request(q, { signer: stranger }))).status).toBe(202);
        await h.scheduler.drain();
      }
      expect(bodies[1]).toEqual(bodies[0]);
      expect(bodies[2]).toEqual(bodies[0]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The description at each stage (design 5.5, 12; 5.4's `verifierGrants`; 11.3's disclosure)
// ---------------------------------------------------------------------------------------------------------------

const EXAMPLE_CATALOGUE_FILE = path.join(__dirname, "../../live/deploy/witness-catalogue.example.json");
const EXAMPLE_CATALOGUE = JSON.parse(readFileSync(EXAMPLE_CATALOGUE_FILE, "utf8")) as unknown;
const MARKED = restrictedCatalogueProfiles(EXAMPLE_CATALOGUE);
const UNMARKED_CATALOGUE = {
  ...(EXAMPLE_CATALOGUE as { profiles: { inbound?: { restricted?: unknown }[] }[] }),
  profiles: (EXAMPLE_CATALOGUE as { profiles: { inbound?: { restricted?: unknown }[] }[] }).profiles.map((profile) => ({ ...profile, inbound: (profile.inbound ?? []).filter((entry) => entry.restricted !== true) })),
};

/** Design 5.4's `verifierGrants`, written out from the constants the checks read. */
function expectedGrants(total: number): Record<string, unknown> {
  return {
    registerPath: "/v1/verifier-grants",
    sessionPath: "/v1/verifier-grants/{paymentId}/session",
    upgrade: "subetha-verifier-grant-stream/1",
    grantMaxAheadMs: 120_000,
    registrationsPerMinute: { perAddress: 12, perPrincipal: 60, perPayer: 6, perGranteeKey: 6 },
    openRegistrations: { perPayer: 2, perGranteeKey: 2 },
    attachesPerMinute: { perAddress: 12, perGranteeKey: 6 },
    concurrent: { perGranteeKey: 1, perPayer: 1, perAddress: 1, total },
  };
}

const BASE_DISCLOSURE_KEYS = [...Object.keys(DISCLOSURES), ...Object.keys(SESSION_DISCLOSURES)];

describe("GET /v1/witness at each stage: modes, the restriction contract, verifierGrants, the disclosures (design 5.5, 12)", () => {
  const A = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const B = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
  /**
   * `capability`: what the toolkit's capability parsing (`parseWitnessDescription(...).executionModes`) makes of the
   * description. Since task WT1 widened the reader it succeeds at EVERY stage, with the published modes and
   * restriction. `beforeWt1`: what the reader committed before WT1 (C3's) made of it — it failed at every non-zero
   * stage, so a requester-executor home on such a toolkit would see its own mode as unavailable. That is why the
   * widened toolkit is released, and clients updated, BEFORE any non-zero stage of `WITNESS_WORKER_EXECUTOR` is
   * deployed (tasks section 10, "From WS2": the deployment order). `beforeWt1` is a record, asserted in
   * tests/requester-remote/worker-executor-toolkit.test.ts against a copy of that reader.
   */
  const cases: readonly { readonly name: string; readonly config: Partial<GatewayConfig>; readonly modes: string[]; readonly restricted: unknown; readonly capability: "ok"; readonly beforeWt1: "ok" | "modes_malformed" | "restricted_malformed" }[] = [
    { name: "worker-executor 0, requester-executor 1", config: { workerExecutor: "off", requesterExecutor: "on" }, modes: ["witness-executor", "requester-executor"], restricted: undefined, capability: "ok", beforeWt1: "ok" },
    { name: "worker-executor 0 with payers listed but nothing restricted", config: { workerExecutor: "off", requesterExecutor: "on", requesterExecutorPayers: [A] }, modes: ["witness-executor", "requester-executor"], restricted: undefined, capability: "ok", beforeWt1: "ok" },
    { name: "worker-executor 0, requester-executor restricted, with restricted profiles", config: { workerExecutor: "off", requesterExecutor: "restricted", requesterExecutorPayers: [A], restrictedProfiles: MARKED }, modes: ["witness-executor"], restricted: { modes: ["requester-executor"], profiles: MARKED, payers: [A] }, capability: "ok", beforeWt1: "ok" },
    { name: "worker-executor restricted", config: { workerExecutor: "restricted", requesterExecutor: "on", requesterExecutorPayers: [A] }, modes: ["witness-executor", "requester-executor"], restricted: { modes: ["worker-executor"], profiles: [], payers: [A] }, capability: "ok", beforeWt1: "restricted_malformed" },
    { name: "worker-executor restricted with an empty list", config: { workerExecutor: "restricted", requesterExecutor: "off" }, modes: ["witness-executor"], restricted: { modes: ["worker-executor"], profiles: [], payers: [] }, capability: "ok", beforeWt1: "restricted_malformed" },
    { name: "both modes restricted, with restricted profiles", config: { workerExecutor: "restricted", requesterExecutor: "restricted", requesterExecutorPayers: [A, B], restrictedProfiles: [...MARKED].reverse() }, modes: ["witness-executor"], restricted: { modes: ["requester-executor", "worker-executor"], profiles: [...MARKED].reverse(), payers: [A, B] }, capability: "ok", beforeWt1: "restricted_malformed" },
    { name: "worker-executor 1", config: { workerExecutor: "on", requesterExecutor: "on" }, modes: ["witness-executor", "requester-executor", "worker-executor"], restricted: undefined, capability: "ok", beforeWt1: "modes_malformed" },
    { name: "worker-executor 1, requester-executor 0, with restricted profiles", config: { workerExecutor: "on", requesterExecutor: "off", requesterExecutorPayers: [B], restrictedProfiles: MARKED }, modes: ["witness-executor", "worker-executor"], restricted: { modes: [], profiles: MARKED, payers: [B] }, capability: "ok", beforeWt1: "modes_malformed" },
    { name: "worker-executor 1, requester-executor restricted", config: { workerExecutor: "on", requesterExecutor: "restricted", requesterExecutorPayers: [A] }, modes: ["witness-executor", "worker-executor"], restricted: { modes: ["requester-executor"], profiles: [], payers: [A] }, capability: "ok", beforeWt1: "modes_malformed" },
  ];

  for (const c of cases) {
    it(`${c.name}: exactly the schema of design 5.5 and 12, and the 0.1.2 reader still reads it`, async () => {
      const catalogue = c.config.restrictedProfiles === undefined ? UNMARKED_CATALOGUE : EXAMPLE_CATALOGUE;
      const h = await setup({ ...c.config, catalogue, verifierSessions: 3 });
      const body = described(h);
      expect(body["modes"]).toEqual(c.modes);
      if (c.restricted === undefined) {
        expect(Object.hasOwn(body, "restricted")).toBe(false);
        expect(Object.hasOwn(body, "modesRestricted")).toBe(false);
      } else {
        expect(body["restricted"]).toEqual(c.restricted);
        expect(body["modesRestricted"]).toEqual((c.restricted as { modes: string[] }).modes);
      }
      // The published limits of this mode, at every stage, next to `verifierSessions`.
      expect(body["verifierGrants"]).toEqual(expectedGrants(3));
      expect((body["verifierSessions"] as { concurrent: unknown }).concurrent).toEqual({ total: 3, perAddress: 1, perPayer: 1 });
      // The disclosures of both modes, at every stage (stage 0 included).
      const disclosures = body["disclosures"] as Record<string, string>;
      expect(Object.keys(disclosures).sort()).toEqual([...BASE_DISCLOSURE_KEYS, "workerExecutor"].sort());
      expect(disclosures["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor());
      expect(disclosures["requesterExecutor"]).toBe(requesterExecutorWitnessDisclosure());
      for (const [key, text] of Object.entries(DISCLOSURES)) expect(disclosures[key]).toBe(text);
      expect(body).toMatchObject({ version: "subetha-witness-v1", origin: ORIGIN, admission: "on", executorVersion: "fake-1", catalogue });
      // Witness design 4.7 (amended 2026-12-06): the same retention members at every stage of this mode too.
      expect(body["retention"]).toEqual({ bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, recordDays: 90, recordMinDays: 90, recordsEvicted: false, nonTerminalRecordsEvicted: false });

      // The reader of the toolkit released before this increment reads every stage (named fields only), the JSON as
      // it goes on the wire, and keeps this mode's disclosure among the others.
      const parsed = parseWitnessDescription(JSON.parse(JSON.stringify(body)) as unknown, ORIGIN);
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(parsed.value.admission).toBe("on");
      expect(Object.keys(parsed.value.disclosures).sort()).toEqual(Object.keys(disclosures).sort());
      // The toolkit's CAPABILITY parsing (the outer `ok` above does not include it): see `capability`. Widened by WT1:
      // every stage is read, with the modes and the restriction exactly as published.
      const modes = parsed.value.executionModes;
      expect(c.capability).toBe("ok");
      if (!modes.ok) throw new Error(`capability parsing failed: ${modes.reason}`);
      expect(modes.modes).toEqual(c.modes);
      if (c.restricted === undefined) expect(modes.restricted).toBeUndefined();
      else expect(modes.restricted).toEqual(c.restricted);
      const providers = providersOfCatalogue(parsed.value, 20_000n);
      if (!providers.ok) throw new Error(providers.reason);
      expect(providers.providers.length).toBeGreaterThan(0);
    });
  }

  it("the mode is published by its EFFECTIVE state: not before recovery, not with an unusable registration store, not while stopping", async () => {
    // Not ready: built, not started.
    const h = await setup({ workerExecutor: "on" });
    expect(described(h)["modes"]).toContain("worker-executor");
    h.build();
    expect(h.gateway.workerExecutorOn).toBe(false);
    expect(described(h)["modes"]).not.toContain("worker-executor");
    expect((await h.gateway.start()).ok).toBe(true);
    expect(described(h)["modes"]).toContain("worker-executor");
    // Stopping: no registration is created from here on, so none is offered.
    await h.gateway.stop();
    expect(h.gateway.workerExecutorOn).toBe(false);
    expect(described(h)["modes"]).not.toContain("worker-executor");
    const p = h.bought();
    expect(codeOf(await h.register(p, (await grantOf(h, p, newAccount())).grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });

    // At `restricted` the same rule: the restriction is not published for a mode that admits nothing.
    const r = await setup({ workerExecutor: "restricted", requesterExecutor: "on" });
    expect(described(r)["modesRestricted"]).toEqual(["worker-executor"]);
    await r.gateway.stop();
    expect(Object.hasOwn(described(r), "modesRestricted")).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// WET-14 (witness strings): the three body-privacy states
// ---------------------------------------------------------------------------------------------------------------

const STATES: readonly BodyPrivacyState[] = ["demonstrated", "inconclusive", "contrary"];
/** Requester-executor design 8.3's text as committed by B2, with its unconditional body-privacy sentence. */
const RE_DISCLOSURE_8_3 =
  "In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. The execution protocol does not disclose the response body to the Verifier or the front. The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.";
const RE_UNCONDITIONAL = "The execution protocol does not disclose the response body to the Verifier or the front.";

describe("WET-14 (witness): every text of the description about body privacy follows the state, in both modes [WD-6, WD-7]", () => {
  for (const state of STATES) {
    it(`state ${state}: disclosures.workerExecutor and disclosures.requesterExecutor carry that state's sentence from the protocol module, and nothing else about body privacy`, async () => {
      const h = await setup({ workerExecutor: "restricted" }, (harness) => (harness.bodyPrivacyState = state));
      const body = described(h);
      const disclosures = body["disclosures"] as Record<string, string>;
      expect(disclosures["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor(state));
      expect(disclosures["requesterExecutor"]).toBe(requesterExecutorWitnessDisclosure(state));
      // The requester-executor text is design 8.3's with ONLY its body-privacy sentence replaced.
      expect(disclosures["requesterExecutor"]).toBe(RE_DISCLOSURE_8_3.replace(RE_UNCONDITIONAL, bodyPrivacySentence(state)));
      for (const text of [disclosures["workerExecutor"]!, disclosures["requesterExecutor"]!]) expect(text).toContain(bodyPrivacySentence(state));
      // WD-6: who sees what, and that the witness records which key attached.
      expect(disclosures["workerExecutor"]).toContain("records which key's request it authenticated under the grant and connected to the Verifier");
      expect(disclosures["workerExecutor"]).toContain("Whoever operates the worker sees the response.");
      const all = JSON.stringify(body);
      for (const other of STATES.filter((s) => s !== state)) expect(all.includes(bodyPrivacySentence(other)), other).toBe(false);
      // The unconditional claim exists in no state but the demonstrated one (and there only as the protocol words it).
      expect(all.includes(RE_UNCONDITIONAL)).toBe(false);
      expect(all.includes("does not disclose the response body")).toBe(state === "demonstrated");
      for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(all.toLowerCase().includes(phrase)).toBe(false);
    });
  }

  it("the requester-executor disclosure, character for character, in the demonstrated and the contrary state", () => {
    expect(requesterExecutorWitnessDisclosure("demonstrated")).toBe(
      "In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. The execution protocol does not disclose the response body to SubEtha's Verifier or front. The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.",
    );
    expect(requesterExecutorWitnessDisclosure("contrary")).toBe(
      "In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. SubEtha's Verifier or front can obtain the response body. The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.",
    );
  });

  it("the release's state is what a gateway without the seam publishes; an unknown state is refused when the gateway is built", async () => {
    expect(SESSION_DISCLOSURES.requesterExecutor).toBe(requesterExecutorWitnessDisclosure(BODY_PRIVACY_STATE));
    const h = await setup({ workerExecutor: "on" });
    const disclosures = described(h)["disclosures"] as Record<string, string>;
    expect(disclosures["requesterExecutor"]).toBe(requesterExecutorWitnessDisclosure(BODY_PRIVACY_STATE));
    expect(disclosures["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor(BODY_PRIVACY_STATE));
    h.bodyPrivacyState = "proven" as BodyPrivacyState;
    expect(() => h.build()).toThrow();
    h.bodyPrivacyState = undefined;
  });
});

// ---------------------------------------------------------------------------------------------------------------
// WET-6: the pause file's two steps for this mode, the drain count, restarts, the switch during a session
// ---------------------------------------------------------------------------------------------------------------

describe("WET-6: the shared pause file and drain-complete for registrations and grantee attaches [WO-4]", () => {
  it("withdraw: the description stops offering the mode at both stages, while registrations and grantee attaches of purchases already made are still admitted; one file for both modes; no drain", async () => {
    const member = newAccount();
    for (const stage of ["on", "restricted"] as const) {
      const h = await setup({ workerExecutor: stage, requesterExecutor: stage, requesterExecutorPayers: [member.address] });
      const before = described(h);
      expect(stage === "on" ? before["modes"] : before["modesRestricted"]).toContain("worker-executor");
      const made = await registeredFor(h, member);
      h.writePause("withdraw");
      // Published as at stage 0, for both modes at once: not under `modes`, no restriction named for either.
      const body = described(h);
      expect(body["modes"]).toEqual(["witness-executor"]);
      expect(Object.hasOwn(body, "modesRestricted")).toBe(false);
      expect(Object.hasOwn(body, "restricted")).toBe(false);
      // Still published: the limits, and the disclosure under which sessions admitted now run.
      expect(body["verifierGrants"]).toEqual(expectedGrants(2));
      expect((body["disclosures"] as Record<string, string>)["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor());
      // A purchase already made: its grant registers, and an earlier registration's grantee attaches.
      const second = await registeredFor(h, member);
      expect(grantViewOf(await h.grantView(second.p)).status).toBe("registered");
      const attached = await h.attachGrantee(made.p, await made.header(), { ip: ip() });
      expect(attached.ok).toBe(true);
      await until(() => h.verifier.accepts === 1);
      expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "withdraw", admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
      if (attached.ok) attached.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      // Nothing in progress, nothing active — and still not a drain: only `pause` ends one.
      expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "withdraw", admissionsInProgress: 0, activeSessions: 0, drainComplete: false });
      h.removePause();
    }
  });

  it("pause: new registrations and new grantee attaches are refused 503 mode_off after authentication; retrievals and views answer; an attach in progress completes; the stream goes on; drain-complete only after it ended", async () => {
    const h = await setup();
    const port = await h.serve();
    // An attached grantee stream, over HTTP.
    const streaming = await registeredFor(h, newAccount());
    const response = (await h.httpGranteeAttach(port, streaming.p, await streaming.header(), { ip: ip() }))!;
    expect(response.status).toBe(101);
    await until(() => h.verifier.accepts === 1);
    // A grantee attach held in its facts read (the Router silent): an admission in progress.
    const held = await registeredFor(h, newAccount());
    const router = gate();
    h.factsWait.set(held.p.paymentId, router.wait);
    const attaching = h.attachGrantee(held.p, await held.header(), { ip: ip() });
    // Barrier: the attach has authenticated and its facts read has started (the registration was the first read).
    await until(() => h.factsStarted.filter((id) => id === held.p.paymentId).length === 2);
    const waiting = await registeredFor(h, newAccount());
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "none", admissionsInProgress: 1, activeSessions: 1, drainComplete: false });

    h.writePause("pause");
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    // New registrations: refused after ownership and after the existing-registration check.
    const mine = h.bought();
    expect(codeOf(await h.register(mine, (await grantOf(h, mine, newAccount())).grant, { ip: ip(), credentials: { ownerKey: "not-the-owner" } }))).toEqual({ status: 404, code: "purchase_not_found" });
    expect(codeOf(await h.register(mine, (await grantOf(h, mine, newAccount())).grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.grantView(mine))).toEqual({ status: 404, code: "grant_not_found" });
    // A registration's identical retrieval and the owner's view answer.
    expect((await h.register(waiting.p, waiting.grant, { ip: ip() })).status).toBe(200);
    expect(grantViewOf(await h.grantView(waiting.p)).status).toBe("registered");
    expect((await h.httpGrantView(port, streaming.p))!.status).toBe(200);
    // New grantee attaches: the registered grantee 503 (after authentication); a stranger's key still the one 404.
    expect(codeOf(await h.attachGrantee(waiting.p, await waiting.header(), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.attachGrantee(waiting.p, await h.granteeHeader(waiting.p, waiting.digest, newAccount()), { ip: ip() }))).toEqual({ status: 404, code: "grant_not_registered" });
    // Not terminal: the owner's credentials for `waiting` are kept (and `held`'s, whose attach is in progress).
    expect(h.gateway.grantLoad.credentials).toBe(2);
    // Paused, one admission in progress and one stream: NOT drained.
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 1, activeSessions: 1, drainComplete: false });

    // The attach in progress completes.
    router.open();
    const late = await attaching;
    expect(late.ok).toBe(true);
    await until(() => h.verifier.accepts === 2);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 2, drainComplete: false });
    if (late.ok) {
      late.verifier.destroy();
      late.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    }
    // The stream goes on, both ways.
    response.socket.write("paused-but-served");
    await until(() => h.verifier.bytes === 17);
    h.verifier.sockets[0]!.write("ok");
    await until(() => response.after().length === 2);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
    response.socket.destroy();
    await until(() => h.gateway.sessionDrainStatus().drainComplete);
    expect(grantViewOf(await h.grantView(streaming.p)).claim).toMatchObject({ path: "grantee", state: "closed", bytes: { toVerifier: 17, fromVerifier: 2 } });
    const drained = h.gateway.sessionDrainStatus();
    expect(drained).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    expect(drained.refused).toEqual({ mode_off: 1, grant_not_registered: 1 });
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
  });

  it("a registration in flight is not an admission: it does not hold the drain, and under pause it is refused", async () => {
    const h = await setup();
    h.writePause("pause");
    const p = h.bought();
    const router = gate();
    h.factsWait.set(p.paymentId, router.wait);
    const registering = h.register(p, (await grantOf(h, p, newAccount())).grant, { ip: ip() });
    await until(() => h.factsStarted.includes(p.paymentId));
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    router.open();
    expect(codeOf(await registering)).toEqual({ status: 503, code: "mode_off" });
    expect(h.gateway.grantLoad).toEqual({ credentials: 0, openRegistrations: 0, granteeSessions: 0 });
  });

  it("the pause survives a restart and is lifted only by removing the file; `withdraw` in between admits and does not offer", async () => {
    const h = await setup();
    h.writePause("pause");
    const p = h.bought();
    const { grant } = await grantOf(h, p, newAccount());
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    // The service restarts at stage 1: it comes up paused.
    await restart(h, { workerExecutor: "on" });
    expect(h.gateway.sessionPause).toBe("pause");
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    expect(codeOf(await h.register(p, grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", drainComplete: true });
    // `withdraw`: admitted again, still not offered.
    h.writePause("withdraw");
    expect((await h.register(p, grant, { ip: ip() })).status).toBe(201);
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    // Removed: offered again with no restart.
    h.removePause();
    expect(described(h)["modes"]).toEqual(["witness-executor", "requester-executor", "worker-executor"]);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "none", drainComplete: false });
    const q = h.bought();
    expect((await h.register(q, (await grantOf(h, q, newAccount())).grant, { ip: ip() })).status).toBe(201);
  });

  it("stage 1 → 0 while a grantee is attached: the stream finishes and is recorded; new registrations and attaches are refused; views and retrievals answer; the claim survives a restart and a re-enable", async () => {
    const h = await setup();
    const port = await h.serve();
    const streaming = await registeredFor(h, newAccount());
    const queued = await registeredFor(h, newAccount());
    const response = (await h.httpGranteeAttach(port, streaming.p, await streaming.header(), { ip: ip() }))!;
    expect(response.status).toBe(101);
    await until(() => h.verifier.accepts === 1);

    h.gateway.setWorkerExecutor("off");
    const body = described(h);
    expect(body["modes"]).toEqual(["witness-executor", "requester-executor"]);
    // The stream admitted before the switch still runs under the disclosure: it stays published.
    expect((body["disclosures"] as Record<string, string>)["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor());
    const p = h.bought();
    expect(codeOf(await h.register(p, (await grantOf(h, p, newAccount())).grant, { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.attachGrantee(queued.p, await queued.header(), { ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
    // The payer's own mode is not touched by this switch.
    const payer = newAccount();
    expect((await h.attach(h.bought({ payer: payer.address }), { signer: payer, ip: ip() })).ok).toBe(true);
    // The attached grantee stream goes on and its state is served.
    response.socket.write("after-the-switch");
    await until(() => h.verifier.bytes === 16);
    h.verifier.sockets[0]!.write("reply");
    await until(() => response.after().length === 5);
    expect(grantViewOf(await h.grantView(streaming.p)).claim).toMatchObject({ path: "grantee", state: "attached" });
    expect((await h.register(queued.p, queued.grant, { ip: ip() })).status).toBe(200);
    response.socket.destroy();
    await until(() => h.gateway.grantLoad.granteeSessions === 0);
    expect(grantViewOf(await h.grantView(streaming.p)).claim).toMatchObject({ path: "grantee", state: "closed", bytes: { toVerifier: 16, fromVerifier: 5 } });

    // The claim is kept: at stage 0, after a restart at 0, and after the mode is enabled again.
    const expectClaimed = async (): Promise<void> => {
      expect(codeOf(await h.attachGrantee(streaming.p, await streaming.header(), { ip: ip() }))).toEqual({ status: 409, code: "session_exists" });
      expect(codeOf(await h.attach(streaming.p, { signer: streaming.payer, nonce: "d".repeat(32), ip: ip() }))).toEqual({ status: 409, code: "session_exists" });
      const replay = await h.register(streaming.p, streaming.grant, { ip: ip() });
      expect(replay.status).toBe(200);
      expect(grantViewOf(replay)).toMatchObject({ status: "claimed", claim: { path: "grantee", state: "closed" } });
      await h.scheduler.drain();
      expect(h.runs()).toEqual([]);
    };
    await expectClaimed();
    await restart(h, { workerExecutor: "off" });
    await expectClaimed();
    await restart(h, { workerExecutor: "on" });
    await expectClaimed();
    // Enabled again, a new purchase registers and its grantee attaches.
    const again = await registeredFor(h, newAccount());
    expect((await h.attachGrantee(again.p, await again.header(), { ip: ip() })).ok).toBe(true);
    const parsed = parseVerifierSessionView((await h.view(again.p)).body);
    expect(parsed.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Wiring from the environment (the header of witness/src/main.ts)
// ---------------------------------------------------------------------------------------------------------------

describe("WITNESS_WORKER_EXECUTOR from the environment", () => {
  function baseEnv(h: FrontHarness, name = "env"): Record<string, string> {
    return {
      WITNESS_ORIGIN: ORIGIN,
      WITNESS_ROUTER_RECIPIENT: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
      WITNESS_DATA_DIR: path.join(h.root, `${name}-data`),
      WITNESS_TMP_DIR: path.join(h.root, `${name}-run`),
      SUBETHA_ZKTLS_DELIVERY_BIN: process.execPath,
      SUBETHA_ZKTLS_SRS_DAT: h.controlFile,
    };
  }
  const seams = (h: FrontHarness, bodyPrivacyState?: BodyPrivacyState) => ({ facts: h.facts, containment: () => ({ ok: true }) as const, onFatal: () => undefined, ...(bodyPrivacyState === undefined ? {} : { bodyPrivacyState }) });

  it("0 (also unset or empty), restricted, and 1 only in the demonstrated state; every other value refuses to start, naming the variable and never the value", async () => {
    const h = await setup();
    const env = baseEnv(h);
    for (const value of [undefined, "", "0"]) {
      const built = witnessFromEnv(value === undefined ? env : { ...env, WITNESS_WORKER_EXECUTOR: value }, seams(h));
      expect(built.gateway.workerExecutorStage).toBe("off");
      expect((await built.gateway.start()).ok).toBe(true);
      const body = built.gateway.describe().body as Record<string, unknown>;
      expect(body["modes"]).toEqual(["witness-executor"]);
      // The disclosure at every stage, 0 included.
      expect((body["disclosures"] as Record<string, string>)["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor());
      // The limits are published at stage 0 as well (what a later stage would enforce).
      expect(body["verifierGrants"]).toEqual(expectedGrants(2));
      await built.gateway.stop();
    }
    const [a, b]: Account[] = [newAccount(), newAccount()];
    const restricted = witnessFromEnv({ ...env, WITNESS_WORKER_EXECUTOR: "restricted", WITNESS_REQUESTER_EXECUTOR_PAYERS: `${a!.address},${b!.address}` }, seams(h));
    expect(restricted.gateway.workerExecutorStage).toBe("restricted");
    // The requester-executor stage is its own variable's: unset here, so off.
    expect(restricted.gateway.requesterExecutorStage).toBe("off");
    expect((await restricted.gateway.start()).ok).toBe(true);
    const restrictedBody = restricted.gateway.describe().body as Record<string, unknown>;
    expect(restrictedBody["modesRestricted"]).toEqual(["worker-executor"]);
    expect(restrictedBody["restricted"]).toEqual({ modes: ["worker-executor"], profiles: [], payers: [a!.address, b!.address] });
    await restricted.gateway.stop();

    // 1: refused while the release's state is not "demonstrated" (it is not, in this commit) ...
    expect(BODY_PRIVACY_STATE).not.toBe("demonstrated");
    for (const state of [undefined, "inconclusive", "contrary"] as const) {
      expect(() => witnessFromEnv({ ...env, WITNESS_WORKER_EXECUTOR: "1" }, seams(h, state))).toThrow("witness: WITNESS_WORKER_EXECUTOR");
    }
    // ... and accepted in that state, with the requester-executor mode's own stage beside it.
    const on = witnessFromEnv({ ...env, WITNESS_WORKER_EXECUTOR: "1", WITNESS_REQUESTER_EXECUTOR: "restricted", WITNESS_REQUESTER_EXECUTOR_PAYERS: a!.address }, seams(h, "demonstrated"));
    expect(on.gateway.workerExecutorStage).toBe("on");
    expect(on.gateway.requesterExecutorStage).toBe("restricted");
    expect((await on.gateway.start()).ok).toBe(true);
    const onBody = on.gateway.describe().body as Record<string, unknown>;
    expect(onBody["modes"]).toEqual(["witness-executor", "worker-executor"]);
    expect(onBody["modesRestricted"]).toEqual(["requester-executor"]);
    expect((onBody["disclosures"] as Record<string, string>)["workerExecutor"]).toBe(witnessDisclosureWorkerExecutor("demonstrated"));
    await on.gateway.stop();

    for (const value of ["true", "on", "off", "2", "-1", "RESTRICTED", "restricted ", " 1", "1\n", "yes", "public"]) {
      let message = "";
      try {
        witnessFromEnv({ ...env, WITNESS_WORKER_EXECUTOR: value }, seams(h, "demonstrated"));
      } catch (error) {
        message = (error as Error).message;
      }
      // A fixed message: the variable's name and its allowed values, nothing of what was set.
      expect(message, JSON.stringify(value)).toBe("witness: WITNESS_WORKER_EXECUTOR must be 0, restricted or 1");
    }
    // The gateway itself refuses a stage it does not know.
    h.config = { ...h.config, workerExecutor: "maybe" as unknown as WorkerExecutorStage };
    expect(() => h.build()).toThrow("the worker-executor stage must be off, restricted or on");
    h.config = { ...h.config, workerExecutor: "on" };
  });

  it("a registration store that cannot be opened stops nothing at any stage: the witness starts, the requester-executor mode runs, this mode is off and not offered", async () => {
    const h = await setup();
    for (const stage of ["restricted", "1"] as const) {
      const env: Record<string, string> = { ...baseEnv(h, `broken-${stage}`), WITNESS_WORKER_EXECUTOR: stage, WITNESS_REQUESTER_EXECUTOR: "1" };
      // A file where the store's directory must be.
      const dataDir = env["WITNESS_DATA_DIR"]!;
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(path.join(dataDir, "grants"), "not a directory");
      const built = witnessFromEnv(env, seams(h, "demonstrated"));
      expect((await built.gateway.start()).ok).toBe(true);
      expect(built.gateway.grantTrouble).toBe("grant_store_unavailable");
      expect(built.gateway.workerExecutorOn).toBe(false);
      const body = built.gateway.describe().body as Record<string, unknown>;
      expect(body["modes"]).toEqual(["witness-executor", "requester-executor"]);
      expect(Object.hasOwn(body, "modesRestricted")).toBe(false);
      expect(built.gateway.requesterExecutorOn).toBe(true);
      // A registration by the owner, with a valid grant: the mode is off, nothing else is.
      const p = h.bought();
      const { grant } = await grantOf(h, p, newAccount());
      expect(codeOf(await built.gateway.registerGrant({ body: Buffer.from(grantBody(grant), "utf8"), headers: h.headers(p), ip: ip() }))).toEqual({ status: 503, code: "mode_off" });
      const payer = newAccount();
      const q = h.bought({ payer: payer.address, verifierAddress: h.verifier.address });
      const session = await built.gateway.attachSession({ paymentId: q.paymentId, sessionRequestHeader: await h.sessionHeader(q, { signer: payer }), headers: h.headers(q), ip: ip(), clientAlive: () => true, cancelled: () => false });
      expect(session.ok).toBe(true);
      if (session.ok) {
        session.verifier.destroy();
        session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      }
      await built.gateway.stop();
    }
  });
});

// Keep the imported constants honest: the expected object above is design 5.4's numbers, which are these.
describe("the numbers written out in this file are the constants'", () => {
  it("expectedGrants is built from the same values the checks read", () => {
    const limits = VERIFIER_SESSION_LIMITS;
    expect(expectedGrants(2)).toEqual({
      registerPath: GRANT_PATH,
      sessionPath: `${GRANT_PATH}/{paymentId}/session`,
      upgrade: GRANT_UPGRADE_TOKEN,
      grantMaxAheadMs: MAX_GRANT_AHEAD_MS,
      registrationsPerMinute: { perAddress: limits.attachesPerMinutePerAddress, perPrincipal: limits.attachesPerMinutePerPrincipal, perPayer: GRANT_LIMITS_V1.registrationsPerMinute.perPayer, perGranteeKey: GRANT_LIMITS_V1.registrationsPerMinute.perGranteeKey },
      openRegistrations: { perPayer: GRANT_LIMITS_V1.openRegistrations.perPayer, perGranteeKey: GRANT_LIMITS_V1.openRegistrations.perGranteeKey },
      attachesPerMinute: { perAddress: limits.attachesPerMinutePerAddress, perGranteeKey: GRANT_LIMITS_V1.attachesPerMinute.perGranteeKey },
      concurrent: { perGranteeKey: GRANT_LIMITS_V1.concurrent.perGranteeKey, perPayer: limits.sessionsPerPayer, perAddress: limits.sessionsPerAddress, total: 2 },
    });
  });
});

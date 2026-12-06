/**
 * Stages, restricted membership, the published description and the runtime pause of session admission
 * (requester-executor design 4.2 step 6, 7, 11, 14.4; task B2). Test ids of design 10: RT-13 (witness part), RT-26,
 * RT-28 (server side), and the pause-file / drain-complete tests of the task brief.
 *
 * Every wait is a barrier on an observed state (a gate the test opens, a count the harness records), never a delay.
 */
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { request as httpRequest, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { MAX_SESSION_BYTES_EACH_WAY, MAX_SESSION_SIGNATURE_AHEAD_MS, parseVerifierSessionView, SESSION_IDLE_MS, SESSION_UPGRADE_TOKEN, type VerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { parseExecutionView } from "../../packages/protocol/src/witness.js";
import { BODY_PRIVACY_STATE } from "../../packages/protocol/src/execution-grant.js";
import { parseWitnessDescription, providersOfCatalogue } from "../../packages/toolkit/src/witness-client.js";
import {
  DISCLOSURES,
  MAX_SESSION_LIFETIME_MS,
  MAX_SESSION_RETAINED_BYTES,
  readSessionPause,
  requesterExecutorWitnessDisclosure,
  restrictedCatalogueProfiles,
  SESSION_DISCLOSURES,
  VERIFIER_SESSION_LIMITS,
  type Answer,
  type AttachSessionResult,
  type GatewayConfig,
  type RequesterExecutorStage,
  type SessionDrainStatus,
} from "../../witness/src/gateway.js";
import { SESSION_DRAIN_PATH, startSessionStatusServer, startShared, witnessFromEnv } from "../../witness/src/main.js";
import { frontHarness, gate, newAccount, turns, until, type Account, type FrontHarness } from "./front-harness.js";
import { ORIGIN, OTHER, PAYER, type Purchase } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });

const open: FrontHarness[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const h of open.splice(0)) {
    h.removePause();
    await h.cleanup();
  }
});

/**
 * A catalogue whose `inbound` entries mark exactly `restricted` as restricted profiles (the gateway refuses to start
 * when its catalogue and its restricted profiles disagree, so a consistent pair is part of every configuration).
 */
function catalogueMarking(restricted: readonly string[]): unknown {
  return {
    version: "test-1",
    profiles: [{ id: "price", profileId: "price-feed", inbound: [{ asset: "usdc", profileId: "price-feed" }, ...restricted.map((profileId) => ({ asset: "zusdc", profileId, restricted: true }))] }],
  };
}

/** Unless a catalogue is given, the one that agrees with the configuration's restricted profiles. */
function consistent(config: Partial<GatewayConfig>): Partial<GatewayConfig> {
  return Object.hasOwn(config, "restrictedProfiles") && !Object.hasOwn(config, "catalogue") ? { ...config, catalogue: catalogueMarking(config.restrictedProfiles ?? []) } : config;
}

async function setup(config: Partial<GatewayConfig> = {}, configure: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  const h = await frontHarness((harness) => {
    harness.config = { requesterExecutor: "on", sessionPauseFile: harness.pauseFile, ...consistent(config) };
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

function viewOf(answer: Answer): VerifierSessionView {
  expect(answer.status).toBe(200);
  const parsed = parseVerifierSessionView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

let addresses = 0;
/** A client address not used before in this file (the per-address attach rate and session pool never interfere). */
const nextIp = (): string => `198.51.${100 + Math.floor(addresses / 250)}.${(addresses++ % 250) + 1}`;

function described(h: FrontHarness): Record<string, unknown> {
  const answer = h.gateway.describe();
  expect(answer.status).toBe(200);
  return answer.body as Record<string, unknown>;
}

const ORDINARY = "price-feed";
const RESTRICTED = "price-feed-zusdc";

// ---------------------------------------------------------------------------------------------------------------
// RT-28 (server side)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The server columns of design 7's matrix, copied row by row. `admitted` = admitted for every payer that owns the
 * purchase; `listed` = "payer on the list, else" the row's refusal; `mode_off` = `503 mode_off` for everyone.
 * A refused session answers `503 mode_off`, a refused execution `503 admission_off`.
 *
 *   | Mode stage  | Profile    | Server, new session                 | Server, new execution                      |
 *   | `0`         | ordinary   | `503 mode_off`                      | admitted as today                          |
 *   | `0`         | restricted | `503 mode_off`                      | payer on the list, else `503 admission_off` |
 *   | `restricted`| ordinary   | payer on the list, else `503 mode_off` | admitted as today                       |
 *   | `restricted`| restricted | payer on the list, else `503 mode_off` | payer on the list, else `503 admission_off` |
 *   | `1`         | ordinary   | admitted                            | admitted as today                          |
 *   | `1`         | restricted | payer on the list, else `503 mode_off` | payer on the list, else `503 admission_off` |
 */
const MATRIX: readonly { readonly stage: RequesterExecutorStage; readonly profile: "ordinary" | "restricted"; readonly session: "mode_off" | "listed" | "admitted"; readonly execution: "listed" | "admitted" }[] = [
  { stage: "off", profile: "ordinary", session: "mode_off", execution: "admitted" },
  { stage: "off", profile: "restricted", session: "mode_off", execution: "listed" },
  { stage: "restricted", profile: "ordinary", session: "listed", execution: "admitted" },
  { stage: "restricted", profile: "restricted", session: "listed", execution: "listed" },
  { stage: "on", profile: "ordinary", session: "admitted", execution: "admitted" },
  { stage: "on", profile: "restricted", session: "listed", execution: "listed" },
];

describe("RT-28 (server side): restricted membership, every cell of design 7's matrix", () => {
  for (const row of MATRIX) {
    for (const listed of [true, false]) {
      it(`stage ${row.stage} × ${row.profile} profile × ${listed ? "listed" : "unlisted"} payer: new session ${row.session}, new execution ${row.execution}`, async () => {
        const member = newAccount();
        const stranger = newAccount();
        const h = await setup({ requesterExecutor: row.stage, requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
        const payer = listed ? member : stranger;
        const profileId = row.profile === "restricted" ? RESTRICTED : ORDINARY;

        // A new session.
        const forSession = h.bought({ payer: payer.address, profileId });
        const attached = await h.attach(forSession, { signer: payer, ip: nextIp() });
        const sessionAdmitted = row.session === "admitted" || (row.session === "listed" && listed);
        if (sessionAdmitted) {
          expect(attached.ok).toBe(true);
          await until(() => h.verifier.accepts === 1);
          expect(viewOf(await h.view(forSession)).state).toBe("attached");
        } else {
          // Refused as when the capability is off: the same answer, nothing connected, nothing recorded.
          expect(codeOf(attached)).toEqual({ status: 503, code: "mode_off" });
          expect(codeOf(await h.view(forSession))).toEqual({ status: 404, code: "session_not_found" });
        }
        expect(h.dials).toHaveLength(sessionAdmitted ? 1 : 0);

        // A new execution (another purchase of the same payer on the same profile).
        const forExecution = h.bought({ payer: payer.address, profileId });
        const posted = await h.post(forExecution, await h.request(forExecution, { signer: payer }));
        const executionAdmitted = row.execution === "admitted" || listed;
        await h.scheduler.drain();
        if (executionAdmitted) {
          expect(posted.status).toBe(202);
          expect(h.runs("executor-session")).toHaveLength(1);
        } else {
          expect(codeOf(posted)).toEqual({ status: 503, code: "admission_off" });
          expect(h.runs()).toEqual([]);
          expect(h.store.read(forExecution.paymentId)).toBeUndefined();
          expect(codeOf(await h.get(forExecution))).toEqual({ status: 404, code: "execution_not_found" });
        }
        await turns();
        expect(h.verifier.accepts).toBe(sessionAdmitted ? 1 : 0);
      });
    }
  }

  it("the named cells: at stage 1 a restricted profile stays closed to an unlisted payer on both paths; at stage restricted an ordinary-profile execution of an unlisted payer is admitted", async () => {
    const member = newAccount();
    const stranger = newAccount();
    const on = await setup({ requesterExecutor: "on", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
    const p = on.bought({ payer: stranger.address, profileId: RESTRICTED });
    expect(codeOf(await on.attach(p, { signer: stranger, ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await on.post(p, await on.request(p, { signer: stranger })))).toEqual({ status: 503, code: "admission_off" });
    await on.scheduler.drain();
    await turns();
    expect(on.dials).toEqual([]);
    expect(on.verifier.accepts).toBe(0);
    expect(on.runs()).toEqual([]);
    // The same stranger on an ordinary profile is served at stage 1.
    const ordinary = on.bought({ payer: stranger.address });
    expect((await on.attach(ordinary, { signer: stranger, ip: nextIp() })).ok).toBe(true);

    const restricted = await setup({ requesterExecutor: "restricted", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
    const q = restricted.bought({ payer: stranger.address });
    expect((await restricted.post(q, await restricted.request(q, { signer: stranger }))).status).toBe(202);
    await restricted.scheduler.drain();
    expect(restricted.runs("executor-session")).toHaveLength(1);
  });

  it("the list is an additional condition, checked after authentication on the trusted payer: it reveals nothing and replaces nothing", async () => {
    const member = newAccount();
    const stranger = newAccount();
    const h = await setup({ requesterExecutor: "restricted", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
    const listed = h.bought({ payer: member.address, profileId: RESTRICTED });
    const unlisted = h.bought({ payer: stranger.address, profileId: RESTRICTED });
    for (const p of [listed, unlisted]) {
      const signer = p === listed ? member : stranger;
      // Without ownership: 404 for a listed and an unlisted payer's purchase alike, on both paths.
      expect(codeOf(await h.attach(p, { signer, credentials: { ownerKey: "not-the-owner" }, ip: nextIp() }))).toEqual({ status: 404, code: "purchase_not_found" });
      expect(codeOf(await h.post(p, await h.request(p, { signer }), { ownerKey: "not-the-owner" }))).toEqual({ status: 404, code: "purchase_not_found" });
      // With ownership but another key's signature: the payer check answers, for both alike (never `mode_off`).
      expect(codeOf(await h.attach(p, { signer: OTHER, ip: nextIp() }))).toEqual({ status: 403, code: "payer_mismatch" });
      expect(codeOf(await h.post(p, await h.request(p, { signer: OTHER })))).toEqual({ status: 403, code: "payer_mismatch" });
    }
    // Being listed grants nothing on a purchase of somebody else: the member signs for the stranger's purchase.
    expect(codeOf(await h.attach(unlisted, { signer: member, ip: nextIp() }))).toEqual({ status: 403, code: "payer_mismatch" });
    // An expired signature is still `signature_expired` (step 5) before any membership question.
    expect(codeOf(await h.attach(unlisted, { signer: stranger, expiresAtMs: h.now() - 1, ip: nextIp() }))).toEqual({ status: 400, code: "signature_expired" });
    await h.scheduler.drain();
    await turns();
    expect(h.dials).toEqual([]);
    expect(h.runs()).toEqual([]);
  });

  it("a payer removed from the list still reads its session and its execution (with the bundle); a new attach and a new restricted execution are refused; the published list is the enforced one", async () => {
    const member = newAccount();
    const h = await setup({ requesterExecutor: "restricted", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
    expect((described(h)["restricted"] as { payers: string[] }).payers).toEqual([member.address]);
    const session = h.bought({ payer: member.address });
    const attached = await h.attach(session, { signer: member, ip: nextIp() });
    if (!attached.ok) throw new Error("attach refused");
    attached.onEnd("verifier_closed", { toVerifier: 11, fromVerifier: 22 });
    const execution = h.bought({ payer: member.address, profileId: RESTRICTED });
    const body = await h.request(execution, { signer: member });
    expect((await h.post(execution, body)).status).toBe(202);
    await h.scheduler.drain();

    // The operator takes the address off the list (a restart: the list is read at start).
    await restart(h, { requesterExecutorPayers: [] });
    expect((described(h)["restricted"] as { payers: string[] }).payers).toEqual([]);
    // Retrieval never consults the list.
    expect(viewOf(await h.view(session))).toMatchObject({ state: "closed", bytes: { toVerifier: 11, fromVerifier: 22 } });
    const read = parseExecutionView((await h.get(execution)).body);
    if (!read.ok) throw new Error(read.reason);
    expect(read.value).toMatchObject({ state: "bundle_ready", bundle: { kept: true } });
    // Nor does the existing-record answer of a retried POST (step 4 comes before the list).
    expect((await h.post(execution, body)).status).toBe(200);
    expect(codeOf(await h.attach(session, { signer: member, ip: nextIp() }))).toEqual({ status: 409, code: "session_exists" });
    // New work is refused.
    const again = h.bought({ payer: member.address });
    expect(codeOf(await h.attach(again, { signer: member, ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    const restrictedAgain = h.bought({ payer: member.address, profileId: RESTRICTED });
    expect(codeOf(await h.post(restrictedAgain, await h.request(restrictedAgain, { signer: member })))).toEqual({ status: 503, code: "admission_off" });
    await h.scheduler.drain();
    await turns();
    expect(h.dials).toHaveLength(1);
    expect(h.runs("executor-session")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The description (design 7's schema at each stage; RT-13 witness part; F-8)
// ---------------------------------------------------------------------------------------------------------------

const EXAMPLE_CATALOGUE_FILE = path.join(__dirname, "../../live/deploy/witness-catalogue.example.json");
const EXAMPLE_CATALOGUE = JSON.parse(readFileSync(EXAMPLE_CATALOGUE_FILE, "utf8")) as unknown;

function expectedLimits(total: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    path: "/v1/verifier-sessions/{paymentId}",
    upgrade: SESSION_UPGRADE_TOKEN,
    maxLifetimeMs: 180_000,
    idleMs: 30_000,
    maxBytesEachWay: 8 * 1024 * 1024,
    maxBufferedBytes: 256 * 1024,
    signatureMaxAheadMs: 120_000,
    concurrent: { total, perAddress: 1, perPayer: 1 },
    pending: { total: 16, perAddress: 2, perPrincipal: 8 },
    authenticationBudgetMs: 15_000,
    attachesPerMinute: { perAddress: 12, perPrincipal: 60 },
    ...overrides,
  };
}

describe("GET /v1/witness: modes, the restriction contract, the published limits, the disclosures", () => {
  const A = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
  const B = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
  const BOTH_KEYS = [...Object.keys(DISCLOSURES), ...Object.keys(SESSION_DISCLOSURES)].sort();
  // The deployment example marks its two zUSDC entries restricted. A configuration without restricted profiles is
  // paired with the same catalogue without those marked entries: a catalogue and a configuration always agree.
  const MARKED = restrictedCatalogueProfiles(EXAMPLE_CATALOGUE);
  const UNMARKED_CATALOGUE = {
    ...(EXAMPLE_CATALOGUE as { profiles: { inbound?: { restricted?: unknown }[] }[] }),
    profiles: (EXAMPLE_CATALOGUE as { profiles: { inbound?: { restricted?: unknown }[] }[] }).profiles.map((profile) => ({ ...profile, inbound: (profile.inbound ?? []).filter((entry) => entry.restricted !== true) })),
  };
  const cases: readonly { readonly name: string; readonly config: Partial<GatewayConfig>; readonly modes: string[]; readonly restricted: unknown }[] = [
    { name: "stage 0, no restricted profile", config: { requesterExecutor: "off" }, modes: ["witness-executor"], restricted: undefined },
    { name: "stage 0 with payers listed but nothing restricted", config: { requesterExecutor: "off", requesterExecutorPayers: [A] }, modes: ["witness-executor"], restricted: undefined },
    { name: "stage 0 with restricted profiles", config: { requesterExecutor: "off", requesterExecutorPayers: [A, B], restrictedProfiles: MARKED }, modes: ["witness-executor"], restricted: { modes: [], profiles: MARKED, payers: [A, B] } },
    { name: "stage restricted", config: { requesterExecutor: "restricted", requesterExecutorPayers: [A] }, modes: ["witness-executor"], restricted: { modes: ["requester-executor"], profiles: [], payers: [A] } },
    { name: "stage restricted with an empty list", config: { requesterExecutor: "restricted" }, modes: ["witness-executor"], restricted: { modes: ["requester-executor"], profiles: [], payers: [] } },
    { name: "stage restricted with restricted profiles", config: { requesterExecutor: "restricted", requesterExecutorPayers: [A], restrictedProfiles: [...MARKED].reverse() }, modes: ["witness-executor"], restricted: { modes: ["requester-executor"], profiles: [...MARKED].reverse(), payers: [A] } },
    { name: "stage 1", config: { requesterExecutor: "on" }, modes: ["witness-executor", "requester-executor"], restricted: undefined },
    { name: "stage 1 with restricted profiles", config: { requesterExecutor: "on", requesterExecutorPayers: [B], restrictedProfiles: MARKED }, modes: ["witness-executor", "requester-executor"], restricted: { modes: [], profiles: MARKED, payers: [B] } },
  ];

  it("the deployment example marks exactly its two zUSDC profiles", () => {
    expect(MARKED).toEqual(["priv-a-zusdc-get", "priv-3p-zusdc-get"]);
    expect(restrictedCatalogueProfiles(UNMARKED_CATALOGUE)).toEqual([]);
    for (const shape of [undefined, null, 1, "x", [], {}, { profiles: "x" }, { profiles: [1, null, { inbound: "x" }, { inbound: [1, null, { restricted: "true", profileId: "a" }, { restricted: true, profileId: 5 }] }] }]) {
      expect(restrictedCatalogueProfiles(shape)).toEqual([]);
    }
  });

  for (const c of cases) {
    it(`${c.name}: exactly design 7's schema, and the 0.1.2 reader still reads it (RT-13)`, async () => {
      const catalogue = c.config.restrictedProfiles === undefined ? UNMARKED_CATALOGUE : EXAMPLE_CATALOGUE;
      const h = await setup({ ...c.config, catalogue, verifierSessions: 3 });
      const body = described(h);
      expect(body["modes"]).toEqual(c.modes);
      if (c.restricted === undefined) {
        // No restriction applies: neither key is there at all.
        expect(Object.hasOwn(body, "restricted")).toBe(false);
        expect(Object.hasOwn(body, "modesRestricted")).toBe(false);
      } else {
        expect(body["restricted"]).toEqual(c.restricted);
        // `modesRestricted` is `restricted.modes` under its own name.
        expect(body["modesRestricted"]).toEqual((c.restricted as { modes: string[] }).modes);
      }
      expect(body["verifierSessions"]).toEqual(expectedLimits(3));
      // Both of the mode's disclosures at every stage, stage 0 included.
      expect(Object.keys(body["disclosures"] as object).sort()).toEqual([...BOTH_KEYS, "workerExecutor"].sort());
      for (const [key, text] of Object.entries(SESSION_DISCLOSURES)) expect((body["disclosures"] as Record<string, string>)[key]).toBe(text);
      // Everything that was there before is still there, unchanged.
      expect(body).toMatchObject({ version: "subetha-witness-v1", origin: ORIGIN, admission: "on", executorVersion: "fake-1", catalogue });
      for (const key of ["limits", "retention", "routerRecipient"]) expect(Object.hasOwn(body, key)).toBe(true);
      for (const [key, text] of Object.entries(DISCLOSURES)) expect((body["disclosures"] as Record<string, string>)[key]).toBe(text);
      // Witness design 4.7 (amended 2026-12-06): exactly these members at every stage. `recordDays` stays for older
      // readers; records are kept at least `recordMinDays` and not deleted (`recordsEvicted: false`).
      expect(body["retention"]).toEqual({ bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, recordDays: 90, recordMinDays: 90, recordsEvicted: false, nonTerminalRecordsEvicted: false });

      // The reader of the toolkit released before this increment: named fields only, the JSON as it goes on the wire.
      const parsed = parseWitnessDescription(JSON.parse(JSON.stringify(body)) as unknown, ORIGIN);
      if (!parsed.ok) throw new Error(parsed.reason);
      expect(parsed.value.admission).toBe("on");
      expect(Object.keys(parsed.value.disclosures).sort()).toEqual([...BOTH_KEYS, "workerExecutor"].sort());
      const providers = providersOfCatalogue(parsed.value, 20_000n);
      if (!providers.ok) throw new Error(providers.reason);
      expect(providers.providers.length).toBeGreaterThan(0);
    });
  }

  it("the disclosure strings are design 8.3's, character for character", () => {
    // WD-7: the body-privacy sentence follows the release's state (today: inconclusive).
    expect(SESSION_DISCLOSURES.requesterExecutor).toBe(requesterExecutorWitnessDisclosure(BODY_PRIVACY_STATE));
    expect(SESSION_DISCLOSURES.requesterExecutor).toBe(
      "In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used. The witness relays the session between the requester and its Verifier. Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated. The request, including the payment header the witness Router issued, the status line and the receipt header are visible to the witness, and the request remains on the witness host. The requester later supplies response data to its worker; the witness operator learns that data if it operates that worker or the Provider.",
    );
    expect(SESSION_DISCLOSURES.sessionOnce).toBe("A purchase's Verifier accepts one session. A dropped or interrupted session is not repeated; the call is then not verified and nothing is refunded.");
  });

  it("the published limits are read from the constants that the admission and the relay enforce (one source)", async () => {
    const h = await setup({ verifierSessions: 5, sessionMaxBytesEachWay: 123_456 });
    const published = described(h)["verifierSessions"];
    expect(published).toEqual(expectedLimits(5, { maxBytesEachWay: 123_456 }));
    expect(published).toEqual({
      path: "/v1/verifier-sessions/{paymentId}",
      upgrade: SESSION_UPGRADE_TOKEN,
      maxLifetimeMs: MAX_SESSION_LIFETIME_MS,
      idleMs: SESSION_IDLE_MS,
      maxBytesEachWay: 123_456,
      maxBufferedBytes: MAX_SESSION_RETAINED_BYTES,
      signatureMaxAheadMs: MAX_SESSION_SIGNATURE_AHEAD_MS,
      concurrent: { total: 5, perAddress: VERIFIER_SESSION_LIMITS.sessionsPerAddress, perPayer: VERIFIER_SESSION_LIMITS.sessionsPerPayer },
      pending: { total: VERIFIER_SESSION_LIMITS.pendingTotal, perAddress: VERIFIER_SESSION_LIMITS.pendingPerAddress, perPrincipal: VERIFIER_SESSION_LIMITS.pendingPerPrincipal },
      authenticationBudgetMs: VERIFIER_SESSION_LIMITS.authenticationBudgetMs,
      attachesPerMinute: { perAddress: VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress, perPrincipal: VERIFIER_SESSION_LIMITS.attachesPerMinutePerPrincipal },
    });
    // What a session is handed is what was published.
    const p = h.bought();
    const session = await h.attach(p, { ip: nextIp() });
    if (!session.ok) throw new Error("attach refused");
    expect({ idleMs: session.idleMs, maxBytesEachWay: session.maxBytesEachWay, maxLifetimeMs: session.maxLifetimeMs }).toEqual({ idleMs: SESSION_IDLE_MS, maxBytesEachWay: 123_456, maxLifetimeMs: MAX_SESSION_LIFETIME_MS });
    // The published total is the enforced one: five sessions, not a sixth.
    const buyers = Array.from({ length: 5 }, () => newAccount());
    const results: boolean[] = [];
    for (const buyer of buyers) results.push((await h.attach(h.bought({ payer: buyer.address }), { signer: buyer, ip: nextIp() })).ok);
    expect(results).toEqual([true, true, true, true, false]);
  });

  it("a configuration the gateway could not enforce is refused when it is built", async () => {
    for (const bad of [
      { requesterExecutorPayers: ["0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"] },
      { requesterExecutorPayers: ["not-an-address"] },
      { requesterExecutorPayers: [A, A] },
      { restrictedProfiles: ["has space"] },
      { restrictedProfiles: [RESTRICTED, RESTRICTED], catalogue: catalogueMarking([RESTRICTED]) },
      { sessionMaxBytesEachWay: MAX_SESSION_BYTES_EACH_WAY + 1 },
      { sessionMaxBytesEachWay: 0 },
      { requesterExecutor: "maybe" as unknown as RequesterExecutorStage },
    ] as Partial<GatewayConfig>[]) {
      const h = await setup();
      h.config = { ...h.config, ...bad };
      expect(() => h.build()).toThrow();
    }
  });

  it("a catalogue and a restricted-profile list that disagree are refused at start, at every stage (design 7's consistency contract)", async () => {
    const h = await setup();
    const reason = "the catalogue's restricted entries and the restricted profiles are not the same set";
    const disagreements: readonly (readonly [string, Partial<GatewayConfig>])[] = [
      ["the catalogue marks profiles and none is configured (the example catalogue with the list unset)", { catalogue: EXAMPLE_CATALOGUE }],
      ["a profile is configured and the catalogue marks none", { catalogue: UNMARKED_CATALOGUE, restrictedProfiles: [RESTRICTED] }],
      ["a profile is configured and the catalogue is empty", { catalogue: { version: "none", profiles: [] }, restrictedProfiles: [RESTRICTED] }],
      ["only one of the two marked profiles is configured", { catalogue: EXAMPLE_CATALOGUE, restrictedProfiles: [MARKED[0]!] }],
      ["the configured set has one more", { catalogue: EXAMPLE_CATALOGUE, restrictedProfiles: [...MARKED, RESTRICTED] }],
      ["the same number, another id", { catalogue: EXAMPLE_CATALOGUE, restrictedProfiles: [MARKED[0]!, RESTRICTED] }],
    ];
    for (const stage of ["off", "restricted", "on"] as const) {
      for (const [name, config] of disagreements) {
        h.config = { requesterExecutor: stage, ...config };
        expect(() => h.build(), `${stage}: ${name}`).toThrow(reason);
      }
      // The agreeing pairs build (in any order of the list).
      for (const config of [{ catalogue: EXAMPLE_CATALOGUE, restrictedProfiles: [...MARKED].reverse() }, { catalogue: UNMARKED_CATALOGUE }, { catalogue: UNMARKED_CATALOGUE, restrictedProfiles: [] }] as Partial<GatewayConfig>[]) {
        h.config = { requesterExecutor: stage, ...config };
        expect(() => h.build()).not.toThrow();
      }
    }
  });

  it("with the example catalogue and its list, an unlisted payer on a marked profile is refused on both paths at stage 1 (the gap an unset list would leave cannot be configured)", async () => {
    const stranger = newAccount();
    const h = await setup({ requesterExecutor: "on", catalogue: EXAMPLE_CATALOGUE, restrictedProfiles: MARKED });
    for (const profileId of MARKED) {
      const p = h.bought({ payer: stranger.address, profileId });
      expect(codeOf(await h.attach(p, { signer: stranger, ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
      expect(codeOf(await h.post(p, await h.request(p, { signer: stranger })))).toEqual({ status: 503, code: "admission_off" });
    }
    await h.scheduler.drain();
    await turns();
    expect(h.dials).toEqual([]);
    expect(h.runs()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-26: rollback during a session; stage changes
// ---------------------------------------------------------------------------------------------------------------

describe("RT-26: the switch during a session, and the stages in order", () => {
  it("stage 1 → 0 while a session is attached: it finishes and is recorded; a new attach gets 503 mode_off; the view answers; the claim survives a restart and a re-enable", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const response = (await h.httpAttach(port, p, { ip: nextIp() }))!;
    expect(response.status).toBe(101);
    await until(() => h.verifier.accepts === 1);

    h.gateway.setRequesterExecutor("off");
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    const second = newAccount();
    const q = h.bought({ payer: second.address });
    const refused = (await h.httpAttach(port, q, { signer: second, ip: nextIp() }))!;
    expect(refused.status).toBe(503);
    expect(refused.json()).toEqual({ error: "mode_off" });
    // The attached session goes on, both ways, and its state is served.
    response.socket.write("after-the-switch");
    await until(() => h.verifier.bytes === 16);
    h.verifier.sockets[0]!.write("reply");
    await until(() => response.after().length === 5);
    expect(viewOf(await h.view(p)).state).toBe("attached");
    expect((await h.httpView(port, p))!.status).toBe(200);
    response.socket.destroy();
    await until(() => h.gateway.sessionLoad.sessions === 0);
    expect(viewOf(await h.view(p))).toMatchObject({ state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: 16, fromVerifier: 5 } });

    // The claim is kept: at stage 0, after a restart at 0, and after the mode is enabled again.
    const expectClaimed = async (): Promise<void> => {
      expect(codeOf(await h.attach(p, { nonce: "c".repeat(32), ip: nextIp() }))).toEqual({ status: 409, code: "session_exists" });
      expect(codeOf(await h.post(p, await h.request(p)))).toEqual({ status: 409, code: "session_exists" });
      expect(viewOf(await h.view(p)).state).toBe("closed");
      await h.scheduler.drain();
      await turns();
      expect(h.dials).toHaveLength(1);
      expect(h.verifier.accepts).toBe(1);
      expect(h.runs()).toEqual([]);
    };
    await expectClaimed();
    await restart(h, { requesterExecutor: "off" });
    await expectClaimed();
    expect(codeOf(await h.attach(q, { signer: second, ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    await restart(h, { requesterExecutor: "on" });
    await expectClaimed();
    // Enabled again, a purchase that was never claimed attaches.
    expect((await h.attach(q, { signer: second, ip: nextIp() })).ok).toBe(true);
  });

  it("stage changes 0 → restricted → 1 → 0: at each stage the description is that stage's, and the answers are the matrix's", async () => {
    const member = newAccount();
    const stranger = newAccount();
    const h = await setup({ requesterExecutor: "off", requesterExecutorPayers: [member.address], restrictedProfiles: [RESTRICTED] });
    const expectStage = async (stage: RequesterExecutorStage): Promise<void> => {
      const body = described(h);
      expect(body["modes"]).toEqual(stage === "on" ? ["witness-executor", "requester-executor"] : ["witness-executor"]);
      expect(body["modesRestricted"]).toEqual(stage === "restricted" ? ["requester-executor"] : []);
      expect(body["restricted"]).toEqual({ modes: stage === "restricted" ? ["requester-executor"] : [], profiles: [RESTRICTED], payers: [member.address] });
      const row = (profile: "ordinary" | "restricted") => MATRIX.find((entry) => entry.stage === stage && entry.profile === profile)!;
      for (const profile of ["ordinary", "restricted"] as const) {
        for (const account of [member, stranger]) {
          const p = h.bought({ payer: account.address, profileId: profile === "restricted" ? RESTRICTED : ORDINARY });
          const result = await h.attach(p, { signer: account, ip: nextIp() });
          const admitted = row(profile).session === "admitted" || (row(profile).session === "listed" && account === member);
          if (admitted) {
            if (!result.ok) throw new Error(`stage ${stage}, ${profile}: refused`);
            // One session per payer: it ends before the next purchase of the same payer.
            result.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
          } else {
            expect(codeOf(result)).toEqual({ status: 503, code: "mode_off" });
          }
        }
      }
    };
    await expectStage("off");
    await restart(h, { requesterExecutor: "restricted" });
    await expectStage("restricted");
    await restart(h, { requesterExecutor: "on" });
    await expectStage("on");
    await restart(h, { requesterExecutor: "off" });
    await expectStage("off");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The pause file and drain-complete
// ---------------------------------------------------------------------------------------------------------------

describe("the pause file (WITNESS_SESSION_PAUSE_FILE) and drain-complete", () => {
  it("the file's content: `withdraw` only when it says exactly that; everything else that exists is `pause` (fail closed); no file is `none`", async () => {
    const h = await setup();
    const file = h.pauseFile;
    expect(readSessionPause(undefined)).toBe("none");
    expect(readSessionPause(file)).toBe("none");
    // Exactly the eight bytes, or those and ONE line feed (`printf 'withdraw\n'`). Nothing else.
    for (const content of ["withdraw", "withdraw\n"]) {
      h.writePause(content);
      expect(readSessionPause(file)).toBe("withdraw");
      expect(h.gateway.sessionPause).toBe("withdraw");
    }
    // Nothing is trimmed: surrounding whitespace of any kind is not `withdraw`, so it pauses.
    const notWithdraw = [" withdraw", "withdraw ", "  withdraw ", "withdraw\r\n", "withdraw\r", "withdraw\n\n", "\nwithdraw", "withdraw\t", "withdraw\n ", "﻿withdraw", "withdraw\0"];
    const other = ["pause", "pause\n", "", " ", "\n", "WITHDRAW", "Withdraw", "withdraw now", "withdraw\nwithdraw", "withdra", "resume", "none", "0", `withdraw${" ".repeat(80)}`, "x".repeat(5_000)];
    for (const content of [...notWithdraw, ...other]) {
      h.writePause(content);
      expect(readSessionPause(file), JSON.stringify(content.slice(0, 20))).toBe("pause");
    }
    // And it is enforced as `pause`: with a trailing space after `withdraw` an attach is refused.
    h.writePause("withdraw ");
    expect(codeOf(await h.attach(h.bought(), { ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    h.writePause("withdraw\n");
    expect((await h.attach(h.bought(), { ip: nextIp() })).ok).toBe(true);
    // A path that exists and cannot be read as a file (here: a directory) is `pause`, never "no pause".
    h.removePause();
    mkdirSync(file);
    expect(readSessionPause(file)).toBe("pause");
    expect(codeOf(await h.attach(h.bought(), { ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    rmdirSync(file);
    expect(h.gateway.sessionPause).toBe("none");
  });

  it("withdraw: the description stops offering the mode, sessions are still admitted, and the drain is not complete", async () => {
    const member = newAccount();
    for (const stage of ["on", "restricted"] as const) {
      const h = await setup({ requesterExecutor: stage, requesterExecutorPayers: [member.address] });
      expect(described(h)[stage === "on" ? "modes" : "modesRestricted"]).toContain("requester-executor");
      h.writePause("withdraw");
      // Published as at stage 0: not under `modes`, not under `modesRestricted`, no restriction named for it.
      const body = described(h);
      expect(body["modes"]).toEqual(["witness-executor"]);
      expect(Object.hasOwn(body, "modesRestricted")).toBe(false);
      expect(Object.hasOwn(body, "restricted")).toBe(false);
      // A purchase already made still gets its session, as the stage says.
      const p = h.bought({ payer: member.address });
      expect((await h.attach(p, { signer: member, ip: nextIp() })).ok).toBe(true);
      await until(() => h.verifier.accepts === 1);
      expect(viewOf(await h.view(p)).state).toBe("attached");
      expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "withdraw", stage, admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
      h.attached[0]!.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      // Nothing in progress, nothing active — and still not a drain: only `pause` ends one.
      expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "withdraw", admissionsInProgress: 0, activeSessions: 0, drainComplete: false });
      // A restricted profile's restriction is still published while the mode is withdrawn.
      await restart(h, { restrictedProfiles: [RESTRICTED] });
      expect(described(h)["restricted"]).toEqual({ modes: [], profiles: [RESTRICTED], payers: [member.address] });
      h.removePause();
    }
  });

  it("pause: a new attach is refused before anything is looked up; the view read answers; the attached stream goes on; drain-complete only when it has ended", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const response = (await h.httpAttach(port, p, { ip: nextIp() }))!;
    expect(response.status).toBe(101);
    await until(() => h.verifier.accepts === 1);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "none", activeSessions: 1, drainComplete: false });

    h.writePause("pause");
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    const second = newAccount();
    const q = h.bought({ payer: second.address });
    const factsBefore = h.factsStarted.length;
    const refused = (await h.httpAttach(port, q, { signer: second, ip: nextIp() }))!;
    expect(refused.status).toBe(503);
    expect(refused.json()).toEqual({ error: "mode_off" });
    // Refused at the start of admission: the Router was not even asked.
    expect(h.factsStarted.length).toBe(factsBefore);
    // Also for a purchase that has a record, and for a caller without credentials worth anything: the same answer.
    expect(codeOf(await h.attach(p, { nonce: "c".repeat(32), ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    expect(codeOf(await h.attach(q, { signer: second, credentials: { ownerKey: "not-the-owner" }, ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    // State reads answer.
    expect((await h.httpView(port, p))!.status).toBe(200);
    expect(codeOf(await h.view(q, {}, nextIp()))).toEqual({ status: 404, code: "session_not_found" });
    // Executions are not what this file pauses.
    const r = h.bought({ payer: OTHER.address });
    expect((await h.post(r, await h.request(r, { signer: OTHER }))).status).toBe(202);
    await h.scheduler.drain();
    // The attached stream is untouched.
    response.socket.write("still-flowing");
    await until(() => h.verifier.bytes === 13);
    h.verifier.sockets[0]!.write("yes");
    await until(() => response.after().length === 3);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 1, drainComplete: false });

    response.socket.destroy();
    await until(() => h.gateway.sessionDrainStatus().activeSessions === 0);
    expect(viewOf(await h.view(p))).toMatchObject({ state: "closed", bytes: { toVerifier: 13, fromVerifier: 3 } });
    const drained = h.gateway.sessionDrainStatus();
    expect(drained).toMatchObject({ pause: "pause", stage: "on", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    // The counts an operator watches: fixed codes only.
    expect(drained.ended).toEqual({ peer_closed: 1 });
    expect(drained.refused).toEqual({ mode_off: 3 });
    expect(h.dials).toHaveLength(1);
  });

  it("pause during authentication: the attach that was already accepted completes; drain-complete is false while it is authenticating, while it is attached, and true only after it ended", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const router = gate();
    h.factsWait.set(p.paymentId, router.wait);
    const attaching = h.httpAttach(port, p, { ip: nextIp() });
    // Barrier: the upgrade request was accepted and is authenticating (the Router has been asked, and is silent).
    await until(() => h.factsStarted.includes(p.paymentId));
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "none", admissionsInProgress: 1, activeSessions: 0, drainComplete: false });

    h.writePause("pause");
    // Paused, no session active, nothing recorded yet, no capacity unit — and NOT drained: an admission is in progress.
    expect(h.gateway.sessionLoad.sessions).toBe(0);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 1, activeSessions: 0, drainComplete: false });
    // A request arriving now is refused, and does not disturb the count.
    const second = newAccount();
    const q = h.bought({ payer: second.address });
    expect((await h.httpAttach(port, q, { signer: second, ip: nextIp() }))!.status).toBe(503);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 1, drainComplete: false });

    router.open();
    const response = (await attaching)!;
    expect(response.status).toBe(101);
    await until(() => h.verifier.accepts === 1);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
    response.socket.write("paid-and-served");
    await until(() => h.verifier.bytes === 15);
    response.socket.destroy();
    await until(() => h.gateway.sessionDrainStatus().drainComplete);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    expect(viewOf(await h.view(p))).toMatchObject({ state: "closed", bytes: { toVerifier: 15, fromVerifier: 0 } });
  });

  it("pause during the dial: the attach completes; at no point between the dial and the end of the session is the drain reported complete", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const dial = gate();
    h.dialHold = dial.wait;
    const attaching = h.httpAttach(port, p, { ip: nextIp() });
    // Barrier: the claim is published and the Verifier has been dialed (the dial has not been handed back yet).
    await until(() => h.dialed.length === 1);
    expect(viewOf(await h.view(p, {}, nextIp())).state).toBe("attaching");
    h.writePause("pause");
    const during = h.gateway.sessionDrainStatus();
    expect(during).toMatchObject({ pause: "pause", admissionsInProgress: 1, drainComplete: false });

    dial.open();
    const response = (await attaching)!;
    expect(response.status).toBe(101);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 0, activeSessions: 1, drainComplete: false });
    response.socket.write("x");
    await until(() => h.verifier.bytes === 1);
    response.socket.destroy();
    await until(() => h.gateway.sessionDrainStatus().drainComplete);
    expect(viewOf(await h.view(p)).state).toBe("closed");
  });

  it("an admission that ends in a refusal or with a client that left also leaves the count: the drain completes", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const router = gate();
    h.factsWait.set(p.paymentId, router.wait);
    // A wrong signature (refused after authentication) and a client that hangs up while authenticating.
    const refused = h.httpAttach(port, p, { signer: OTHER, ip: nextIp() });
    await until(() => h.factsStarted.length === 1);
    const leaving = net.connect({ host: "127.0.0.1", port });
    leaving.on("error", () => undefined);
    h.clients.push(leaving);
    leaving.write(await h.attachText(p, { ip: nextIp() }));
    await until(() => h.factsStarted.length === 2);
    h.writePause("pause");
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 2, drainComplete: false });
    const serverSide = h.accepted.at(-1)!;
    leaving.destroy();
    // Barrier: the front has seen that client go (its admission is still counted until the Router answers).
    await until(() => serverSide.destroyed);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 2, drainComplete: false });
    router.open();
    expect((await refused)!.status).toBe(403);
    await until(() => h.gateway.sessionDrainStatus().admissionsInProgress === 0);
    await turns();
    expect(h.dials).toEqual([]);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0 });
  });

  it("the authentication budget answers, but the admission stays in progress until its authentication has settled: no drain-complete with work in flight", async () => {
    const h = await setup({}, (harness) => (harness.authBudgetMs = 150));
    const p = h.bought();
    const router = gate();
    h.factsWait.set(p.paymentId, router.wait);
    const attaching = h.attach(p, { ip: nextIp() });
    await until(() => h.factsStarted.includes(p.paymentId));
    h.writePause("pause");
    // The budget ends the wait of the CLIENT ...
    expect(codeOf(await attaching)).toEqual({ status: 503, code: "final_order_unavailable" });
    // ... while the facts read it started is still in flight: paused, no session, and NOT drained.
    expect(h.factsDone).toEqual([]);
    await turns();
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 1, activeSessions: 0, drainComplete: false });
    // The Router answers at last; the late result is discarded, and only now is nothing in flight.
    router.open();
    await until(() => h.gateway.sessionDrainStatus().admissionsInProgress === 0);
    expect(h.factsDone).toEqual([p.paymentId]);
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    await turns();
    expect(h.dials).toEqual([]);
    expect(codeOf(await h.view(p, {}, nextIp()))).toEqual({ status: 404, code: "session_not_found" });
  });

  it("a connection whose header block is incomplete is not an admission: it does not hold the drain, it is refused if it completes under pause, and after a restart its purchase has no record", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const text = await h.attachText(p, { ip: nextIp() });
    // Everything but the end of the header block.
    const partial = net.connect({ host: "127.0.0.1", port });
    partial.on("error", () => undefined);
    h.clients.push(partial);
    const received: Buffer[] = [];
    partial.on("data", (chunk: Buffer) => received.push(chunk));
    partial.write(text.slice(0, text.length - 4));
    // Barrier: the listener has accepted the connection and had its turns to read what was sent.
    await until(() => h.accepted.length === 1);
    await turns();
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ admissionsInProgress: 0, activeSessions: 0 });
    expect(h.factsStarted).toEqual([]);

    h.writePause("pause");
    // The half-sent request claims nothing and holds nothing: the drain is complete.
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    expect(codeOf(await h.view(p, {}, nextIp()))).toEqual({ status: 404, code: "session_not_found" });

    // The service is stopped under it (the restart the drain was for): the requester sees a failed connection.
    const closedByRestart = new Promise<void>((resolve) => partial.once("close", () => resolve()));
    for (const server of h.servers.splice(0)) {
      server.closeAllConnections();
      for (const socket of h.accepted) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await closedByRestart;
    expect(Buffer.concat(received).length).toBe(0);
    await restart(h);
    // After the restart: no record, authoritatively — the requester's view read is attempt-neutral.
    expect(codeOf(await h.view(p, {}, nextIp()))).toEqual({ status: 404, code: "session_not_found" });
    expect(h.factsStarted).toEqual([]);
    expect(h.dials).toEqual([]);

    // The other outcome: such a request completes its header block while `pause` is in force → refused, nothing claimed.
    const port2 = await h.serve();
    const late = net.connect({ host: "127.0.0.1", port: port2 });
    late.on("error", () => undefined);
    h.clients.push(late);
    const answer: Buffer[] = [];
    late.on("data", (chunk: Buffer) => answer.push(chunk));
    late.write(text.slice(0, text.length - 4));
    await until(() => h.accepted.length === 2);
    await turns();
    late.write("\r\n\r\n");
    await until(() => Buffer.concat(answer).includes("\r\n\r\n"));
    expect(Buffer.concat(answer).toString("latin1").startsWith("HTTP/1.1 503 ")).toBe(true);
    expect(Buffer.concat(answer).toString("latin1")).toContain('{"error":"mode_off"}');
    expect(h.factsStarted).toEqual([]);
    expect(codeOf(await h.view(p, {}, nextIp()))).toEqual({ status: 404, code: "session_not_found" });
    // With the pause lifted the purchase is still attachable: nothing was consumed.
    h.removePause();
    expect((await h.httpAttach(port2, p, { ip: nextIp() }))!.status).toBe(101);
  });

  it("the pause survives a restart, and is lifted only by removing the file", async () => {
    const h = await setup();
    h.writePause("pause");
    const p = h.bought();
    expect(codeOf(await h.attach(p, { ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    // The service restarts at stage 1 (an intermediate restart of a maintenance): it comes up paused.
    await restart(h, { requesterExecutor: "on" });
    expect(h.gateway.sessionPause).toBe("pause");
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    expect(codeOf(await h.attach(p, { ip: nextIp() }))).toEqual({ status: 503, code: "mode_off" });
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "pause", admissionsInProgress: 0, activeSessions: 0, drainComplete: true });
    await turns();
    expect(h.dials).toEqual([]);
    // Back to `withdraw` (the file replaced by rename): admitted again, still not offered.
    h.writePause("withdraw");
    expect(h.gateway.sessionDrainStatus().drainComplete).toBe(false);
    expect(described(h)["modes"]).toEqual(["witness-executor"]);
    // Removed: admission and the description are back as the stage says, with no restart.
    h.removePause();
    expect(h.gateway.sessionDrainStatus()).toMatchObject({ pause: "none", drainComplete: false });
    expect(described(h)["modes"]).toEqual(["witness-executor", "requester-executor"]);
    expect((await h.attach(p, { ip: nextIp() })).ok).toBe(true);
    await until(() => h.verifier.accepts === 1);
  });

  it("without a configured pause file nothing pauses, whatever is on disk", async () => {
    const h = await setup({});
    h.config = { requesterExecutor: "on" };
    await restart(h);
    h.writePause("pause");
    expect(h.gateway.sessionPause).toBe("none");
    expect((await h.attach(h.bought(), { ip: nextIp() })).ok).toBe(true);
    expect(h.gateway.sessionDrainStatus().drainComplete).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The drain-complete read on its loopback listener, and the environment
// ---------------------------------------------------------------------------------------------------------------

function statusGet(port: number, options: { readonly path?: string; readonly method?: string; readonly headers?: Record<string, string> } = {}): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: options.path ?? SESSION_DRAIN_PATH, method: options.method ?? "GET", headers: { host: `127.0.0.1:${port}`, ...(options.headers ?? {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the drain-complete read (loopback listener only)", () => {
  it("serves the drain state as counts and fixed codes, to a loopback request for exactly this listener; everything else is 404", async () => {
    const h = await setup();
    const server = await startSessionStatusServer(h.gateway, 0);
    servers.push(server);
    const address = server.address() as AddressInfo;
    // Bound to loopback, never to another interface.
    expect(address.address).toBe("127.0.0.1");
    const port = address.port;

    const p = h.bought();
    const session = await h.attach(p, { ip: nextIp() });
    if (!session.ok) throw new Error("attach refused");
    h.writePause("pause");
    const during = await statusGet(port);
    expect(during.status).toBe(200);
    expect(during.json).toEqual({ pause: "pause", stage: "on", admissionsInProgress: 0, activeSessions: 1, drainComplete: false, ended: {}, refused: {} } satisfies SessionDrainStatus);
    session.onEnd("verifier_closed", { toVerifier: 1, fromVerifier: 2 });
    expect((await statusGet(port)).json).toEqual({ pause: "pause", stage: "on", admissionsInProgress: 0, activeSessions: 0, drainComplete: true, ended: { verifier_closed: 1 }, refused: {} });
    // Nothing of a caller is in it: no payment id, no address.
    const text = JSON.stringify((await statusGet(port)).json);
    for (const secret of [p.paymentId, PAYER.address, p.owner.ownerKey, h.verifier.address]) expect(text.includes(secret)).toBe(false);
    expect((await statusGet(port, { headers: { host: `localhost:${port}` } })).status).toBe(200);

    // A reverse proxy pointed at it by mistake serves nothing.
    for (const headers of [{ host: "witness.example.com" }, { host: `127.0.0.1:${port + 1}` }, { "x-forwarded-for": "203.0.113.9" }, { forwarded: "for=203.0.113.9" }, { "x-real-ip": "203.0.113.9" }, { via: "1.1 proxy" }, { "x-forwarded-host": "witness.example.com" }]) {
      const answer = await statusGet(port, { headers });
      expect(answer.status, JSON.stringify(headers)).toBe(404);
      expect(answer.json).toEqual({ error: "not_found" });
    }
    for (const request of [{ path: "/v1/witness" }, { path: "/" }, { path: `${SESSION_DRAIN_PATH}/` }, { path: `${SESSION_DRAIN_PATH}?x=1` }, { method: "POST" }, { method: "DELETE" }]) {
      expect((await statusGet(port, request)).status, JSON.stringify(request)).toBe(404);
    }
    h.removePause();
    expect((await statusGet(port)).json).toMatchObject({ pause: "none", drainComplete: false });
  });

  it("the public witness listener does not serve it", async () => {
    const h = await setup();
    const port = await h.serve();
    const answer = await statusGet(port, { headers: { host: "witness.test" } });
    expect(answer.status).toBe(404);
  });
});

describe("wiring from the environment (the header of witness/src/main.ts)", () => {
  function baseEnv(h: FrontHarness): Record<string, string> {
    return {
      WITNESS_ORIGIN: ORIGIN,
      WITNESS_ROUTER_RECIPIENT: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
      WITNESS_DATA_DIR: path.join(h.root, "env-data"),
      WITNESS_TMP_DIR: path.join(h.root, "env-run"),
      SUBETHA_ZKTLS_DELIVERY_BIN: process.execPath,
      SUBETHA_ZKTLS_SRS_DAT: h.controlFile,
    };
  }
  const seams = (h: FrontHarness) => ({ facts: h.facts, containment: () => ({ ok: true }) as const, onFatal: () => undefined });

  it("the stage, the two comma-separated lists, the byte cap, the pause file and the status port", async () => {
    const h = await setup();
    const env = baseEnv(h);
    const [a, b]: Account[] = [newAccount(), newAccount()];
    // Unset: stage 0, nothing restricted, two sessions.
    const off = witnessFromEnv(env, seams(h));
    expect(off.gateway.requesterExecutorStage).toBe("off");
    expect(off.sessionStatusPort).toBeUndefined();
    const offBody = off.gateway.describe().body as Record<string, unknown>;
    expect(Object.hasOwn(offBody, "restricted")).toBe(false);
    expect((offBody["verifierSessions"] as { concurrent: unknown }).concurrent).toEqual({ total: 2, perAddress: 1, perPayer: 1 });

    const pauseFile = path.join(h.root, "env-pause");
    const built = witnessFromEnv(
      {
        ...env,
        WITNESS_REQUESTER_EXECUTOR: "restricted",
        WITNESS_REQUESTER_EXECUTOR_PAYERS: ` ${a!.address} , ${b!.address},`,
        WITNESS_RESTRICTED_PROFILES: "priv-a-zusdc-get, priv-3p-zusdc-get",
        // The deployment example marks exactly these two: the catalogue and the list agree.
        WITNESS_CATALOGUE_FILE: EXAMPLE_CATALOGUE_FILE,
        WITNESS_VERIFIER_SESSIONS: "4",
        WITNESS_SESSION_MAX_BYTES: "1048576",
        WITNESS_SESSION_PAUSE_FILE: pauseFile,
        WITNESS_SESSION_STATUS_PORT: "8611",
      },
      seams(h),
    );
    expect(built.sessionStatusPort).toBe(8611);
    expect(built.gateway.requesterExecutorStage).toBe("restricted");
    expect((await built.gateway.start()).ok).toBe(true);
    const body = built.gateway.describe().body as Record<string, unknown>;
    expect(body["modesRestricted"]).toEqual(["requester-executor"]);
    expect(body["restricted"]).toEqual({ modes: ["requester-executor"], profiles: ["priv-a-zusdc-get", "priv-3p-zusdc-get"], payers: [a!.address, b!.address] });
    expect(body["verifierSessions"]).toEqual(expectedLimits(4, { maxBytesEachWay: 1_048_576 }));
    writeFileSync(pauseFile, "pause");
    expect(built.gateway.sessionPause).toBe("pause");
    expect(built.gateway.sessionDrainStatus().drainComplete).toBe(true);
    await built.gateway.stop();
    expect(witnessFromEnv({ ...env, WITNESS_REQUESTER_EXECUTOR: "1", WITNESS_REQUESTER_EXECUTOR_PAYERS: "" }, seams(h)).gateway.requesterExecutorStage).toBe("on");
    expect(witnessFromEnv({ ...env, WITNESS_REQUESTER_EXECUTOR: "0" }, seams(h)).gateway.requesterExecutorStage).toBe("off");

    // A payer list in EIP-55 spelling is taken, and the same address lowercased is not (below). Not
    // `a.address.toLowerCase()`: `a` is random per run, and about one key in 4,000 has a checksum with no uppercase
    // letter, whose lowercase spelling IS the valid EIP-55 one. The EIP-55 specification's example address has letters
    // of both cases, so its lowercase spelling is never valid.
    const mixedCase = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";
    expect(witnessFromEnv({ ...env, WITNESS_REQUESTER_EXECUTOR_PAYERS: mixedCase }, seams(h)).gateway.requesterExecutorStage).toBe("off");

    // Values the header does not allow refuse to start, naming the variable and never the value.
    const refusals: readonly (readonly [Record<string, string>, string])[] = [
      [{ WITNESS_REQUESTER_EXECUTOR: "true" }, "WITNESS_REQUESTER_EXECUTOR"],
      [{ WITNESS_REQUESTER_EXECUTOR: "on" }, "WITNESS_REQUESTER_EXECUTOR"],
      [{ WITNESS_REQUESTER_EXECUTOR: "2" }, "WITNESS_REQUESTER_EXECUTOR"],
      [{ WITNESS_REQUESTER_EXECUTOR_PAYERS: mixedCase.toLowerCase() }, "WITNESS_REQUESTER_EXECUTOR_PAYERS"],
      [{ WITNESS_REQUESTER_EXECUTOR_PAYERS: `["${a!.address}"]` }, "WITNESS_REQUESTER_EXECUTOR_PAYERS"],
      [{ WITNESS_REQUESTER_EXECUTOR_PAYERS: `${a!.address} ${b!.address}` }, "WITNESS_REQUESTER_EXECUTOR_PAYERS"],
      [{ WITNESS_REQUESTER_EXECUTOR_PAYERS: `${a!.address},${a!.address}` }, "WITNESS_REQUESTER_EXECUTOR_PAYERS"],
      [{ WITNESS_RESTRICTED_PROFILES: "one two" }, "WITNESS_RESTRICTED_PROFILES"],
      [{ WITNESS_RESTRICTED_PROFILES: '["one"]' }, "WITNESS_RESTRICTED_PROFILES"],
      // The catalogue and the list must be the same set: the example catalogue without its list, with half of it,
      // and a list without any catalogue.
      [{ WITNESS_CATALOGUE_FILE: EXAMPLE_CATALOGUE_FILE }, "WITNESS_RESTRICTED_PROFILES"],
      [{ WITNESS_CATALOGUE_FILE: EXAMPLE_CATALOGUE_FILE, WITNESS_RESTRICTED_PROFILES: "priv-a-zusdc-get" }, "WITNESS_RESTRICTED_PROFILES"],
      [{ WITNESS_RESTRICTED_PROFILES: "priv-a-zusdc-get,priv-3p-zusdc-get" }, "WITNESS_RESTRICTED_PROFILES"],
      [{ WITNESS_VERIFIER_SESSIONS: "0" }, "WITNESS_VERIFIER_SESSIONS"],
      [{ WITNESS_SESSION_MAX_BYTES: "8388609" }, "WITNESS_SESSION_MAX_BYTES"],
      [{ WITNESS_SESSION_MAX_BYTES: "0" }, "WITNESS_SESSION_MAX_BYTES"],
      [{ WITNESS_SESSION_PAUSE_FILE: "relative/pause" }, "WITNESS_SESSION_PAUSE_FILE"],
      [{ WITNESS_SESSION_STATUS_PORT: "0" }, "WITNESS_SESSION_STATUS_PORT"],
      [{ WITNESS_SESSION_STATUS_PORT: "70000" }, "WITNESS_SESSION_STATUS_PORT"],
    ];
    for (const [extra, name] of refusals) {
      let message = "";
      try {
        witnessFromEnv({ ...env, ...extra }, seams(h));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(Object.keys(extra))).toContain(`witness: ${name}`);
      for (const value of Object.values(extra)) if (value.length > 3) expect(message.includes(value)).toBe(false);
    }
  });

  it("startShared opens the status listener when its port is configured, and refuses to start when the port cannot be opened", async () => {
    const h = await setup();
    // A free port: found by binding, then released.
    const probe = await startSessionStatusServer(h.gateway, 0);
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const env = { ...baseEnv(h), WITNESS_REQUESTER_EXECUTOR: "1", WITNESS_SESSION_STATUS_PORT: String(port) };
    const built = witnessFromEnv(env, seams(h));
    const started = await startShared(built);
    expect(started.ok).toBe(true);
    const answer = await statusGet(port);
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ pause: "none", stage: "on", admissionsInProgress: 0, activeSessions: 0, drainComplete: false });
    // The port is taken now: a second witness configured with it does not start, its scheduler is fenced, and the
    // startup is rolled back — the owner lock it took is given back (another instance on its store can start).
    const secondEnv = { ...env, WITNESS_DATA_DIR: path.join(h.root, "env-data-2"), WITNESS_TMP_DIR: path.join(h.root, "env-run-2") };
    const second = witnessFromEnv(secondEnv, seams(h));
    expect(await startShared(second)).toEqual({ ok: false, reason: "session_status_listener_failed" });
    expect(second.scheduler.fenced).toBe(true);
    const { WITNESS_SESSION_STATUS_PORT: _port, ...withoutPort } = secondEnv;
    const afterRollback = witnessFromEnv(withoutPort, seams(h));
    expect((await afterRollback.gateway.start()).ok).toBe(true);
    await afterRollback.gateway.stop();
    // The first one still answers: the failed start did not disturb it.
    expect((await statusGet(port)).status).toBe(200);

    // Shutdown: stopping the gateway closes its listener — the port no longer answers for the stopped gateway ...
    await built.gateway.stop();
    await expect(statusGet(port)).rejects.toThrow();
    // ... and a replacement started in the same process binds the same port and reports its own state.
    const replacement = witnessFromEnv({ ...env, WITNESS_REQUESTER_EXECUTOR: "restricted" }, seams(h));
    expect(await startShared(replacement)).toMatchObject({ ok: true });
    expect((await statusGet(port)).json).toMatchObject({ stage: "restricted", drainComplete: false });
    await replacement.gateway.stop();
    await expect(statusGet(port)).rejects.toThrow();
    // Stopping twice closes nothing twice.
    await replacement.gateway.stop();
  });
});

/**
 * Task WT1 of specs/worker-executor-tasks.md: the toolkit side of worker-executor mode.
 *
 *  - The widened description reader (tasks section 10, "From WS2": the deployment order): every description the reader
 *    of the released toolkit 0.1.2 accepts is still accepted with the same named fields; every description the reader
 *    committed before this task (C3's) read is read to the same value; the shapes that reader refused because they
 *    name `worker-executor` are now read. A copy of C3's reader is kept below as the reference.
 *  - WET-18 (default and setup, the public stage simulated by a witness double and a body-privacy state passed to
 *    setup): setup proposes the mode only at the public stage, never without the acknowledgement, never before the
 *    public stage; an existing configuration in another mode stays byte-identical after setup without a mode choice and
 *    after an upgrade; before the public stage only with `--acceptance` and a listed payer. The acknowledged lines are
 *    the protocol's, for the body-privacy state.
 *  - WET-13, toolkit part (no downgrade): the toolkit's mode decision before quoting; the per-home selector and the
 *    transport a home of each mode gets, for every pair of configured mode and recorded mode; the reservation of a
 *    worker-executor call refused `mode_unavailable` when the description no longer offers the mode, with nothing
 *    asked of the worker and nothing quoted; `hire_worker` refused `mode_unavailable` with the available modes before
 *    anything is resolved or committed; the delegated option and local workers refused in this mode; the mode record.
 *  - The command line, the configuration and `DELIVERY_SHA256_PINS`.
 *
 * Doubles only, in process (setup's description is a `fetch` double; the worker and the witness of the transport tests
 * are WR1's doubles). Counters are outside the code under test.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { toolkitServerFor } from "../../agents/requester-mcp/src/tools.js";
import { readHomeMode, RequesterCore, WORKER_EXECUTOR_MODE, writeHomeModeOnce, type CoreDeps, type Provider, type TaskExecutionMode } from "../../agents/requester-mcp/src/core.js";
import { readTaskMode, TASK_MODE_FILE, TASK_MODE_VERSION, writeTaskModeOnce } from "../../agents/requester/src/child-runner.js";
import type { EnsHireSeam } from "../../agents/requester/src/hire-ens.js";
import type { EnsWorker } from "../../agents/requester/src/hire.js";
import { workerExecutorDisclosureLines } from "../../agents/requester/src/plan-call.js";
import { RequesterExecutorTransport } from "../../agents/requester/src/transport-requester-executor.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { WorkerExecutorTransport } from "../../agents/requester/src/transport-worker-executor.js";
import {
  BODY_PRIVACY_STATE,
  bodyPrivacySentence,
  isChecksumAddress,
  isWitnessOrigin,
  SESSION_PATH_PREFIX,
  SESSION_UPGRADE_TOKEN,
  WORKER_EXECUTOR_FORBIDDEN_PHRASES,
  type BodyPrivacyState,
} from "../../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { parseArgs, setupSelection, USAGE } from "../../packages/toolkit/src/cli.js";
import { CONFIG_VERSION, configFile, executionModeOf, parseConfig, readConfig, type PocConfig } from "../../packages/toolkit/src/config.js";
import { platformRefusal, sha256File } from "../../packages/toolkit/src/delivery.js";
import { gatedCore, prepareRequester } from "../../packages/toolkit/src/mcp.js";
import { MODE_DETAIL_TEXT, MODE_UNREADABLE, modeDecision, modesAvailableText, modeUnavailableLine, transportForHome, WorkerExecutorHomeTransport, workerExecutorFor, workerExecutorTraces, type ModeDeps } from "../../packages/toolkit/src/mode.js";
import { DELIVERY_SHA256_PINS, PINNED_DELIVERY_BUILDS, TOOLKIT_VERSION } from "../../packages/toolkit/src/pins.js";
import { ACCEPTANCE_REFUSAL, MODE_STOP, setup, WORKER_EXECUTOR_ACKNOWLEDGEMENT, WORKER_EXECUTOR_HINT, workerExecutorNotice, type ModeSelection } from "../../packages/toolkit/src/setup.js";
import { parseModeAdvertisement, parseWitnessDescription, WITNESS_DESCRIPTION_VERSION, type ModeAdvertisement } from "../../packages/toolkit/src/witness-client.js";
import { PAY_TO, USDC } from "../helpers.js";
import { newClock, offeringDescription, ORIGIN as DOUBLE_ORIGIN, witnessDouble, workerDouble } from "./worker-executor-doubles.js";
import { newWorld, TARGET, type World } from "./world.js";

const WE = "witness-executor";
const RE = "requester-executor";
const WK = "worker-executor";
// Throwaway keys of this test file only (fixed: no assertion depends on a random key's spelling).
const KEY = `0x${"5d".repeat(32)}`;
const PAYER = privateKeyToAccount(KEY as `0x${string}`).address;
const OTHER_PAYER = privateKeyToAccount(`0x${"6e".repeat(32)}`).address;
const RECIPIENT = privateKeyToAccount(`0x${"11".repeat(32)}`).address;
const ORIGIN = "https://witness.example";
const ACCESS = { principalId: "witness-judge", token: "witness-token" };
const PROFILE = "priv-a-x402-get";
const RESTRICTED_PROFILE = "priv-r-zusdc-get";
const ENTRY = { id: "eth-price", description: "Reference ETH price in USDC", host: TARGET.host, path: TARGET.path, profileId: PROFILE, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
const MARKED_ENTRY = { ...ENTRY, id: "sol-price", path: "/v1/sol", inbound: [{ asset: "zusdc", network: "eip155:84532", assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", rail: "subetha-exact", profileId: RESTRICTED_PROFILE, restricted: true }] };
const SESSIONS = {
  path: `${SESSION_PATH_PREFIX}{paymentId}`,
  upgrade: SESSION_UPGRADE_TOKEN,
  maxLifetimeMs: 180_000,
  idleMs: 30_000,
  maxBytesEachWay: 1_048_576,
  maxBufferedBytes: 262_144,
  signatureMaxAheadMs: 120_000,
  concurrent: { total: 2, perAddress: 1, perPayer: 1 },
  pending: { total: 8, perAddress: 2, perPrincipal: 4 },
  authenticationBudgetMs: 15_000,
  attachesPerMinute: { perAddress: 6, perPrincipal: 30 },
};
const GRANTS = { registerPath: "/v1/verifier-grants", sessionPath: "/v1/verifier-grants/{paymentId}/session", upgrade: "subetha-verifier-grant-stream/1", grantMaxAheadMs: 120_000 };

/**
 * A description written here from design 5.5 / 12 (not taken from the witness's code): `modes` always; `modesRestricted`
 * and `restricted` together, exactly when something is restricted.
 */
function described(origin: string, options: { readonly modes?: readonly string[]; readonly restrictedModes?: readonly string[]; readonly payers?: readonly string[]; readonly restrictedProfile?: boolean; readonly sessions?: boolean } = {}): Record<string, unknown> {
  const restrictedModes = options.restrictedModes ?? [];
  const profiles = options.restrictedProfile === true ? [RESTRICTED_PROFILE] : [];
  const restriction = restrictedModes.length > 0 || profiles.length > 0;
  return {
    version: WITNESS_DESCRIPTION_VERSION,
    origin,
    routerRecipient: RECIPIENT,
    executorVersion: "delivery fb330265",
    admission: "on",
    catalogue: { version: "catalogue-1", profiles: [ENTRY, ...(options.restrictedProfile === true ? [MARKED_ENTRY] : [])] },
    modes: [...(options.modes ?? [WE])],
    ...(restriction ? { modesRestricted: [...restrictedModes], restricted: { modes: [...restrictedModes], profiles, payers: [...(options.payers ?? [])] } } : {}),
    ...(options.sessions === false ? {} : { verifierSessions: SESSIONS }),
    verifierGrants: GRANTS,
    disclosures: { plaintext: "The executor on the witness host sees the provider's response in plaintext while it runs the session and the proof." },
  };
}
const wire = (body: unknown): unknown => JSON.parse(JSON.stringify(body)) as unknown;
const modesOf = (body: unknown): ModeAdvertisement => {
  const parsed = parseWitnessDescription(wire(body), ORIGIN);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value.executionModes;
};

// ---------------------------------------------------------------------------------------------------------------
// The readers this one replaces, copied as they were (the references of the compatibility table)
// ---------------------------------------------------------------------------------------------------------------

/** The released toolkit 0.1.2: named fields only, no execution modes at all (copied from C3's test, which copied it). */
function parse012(value: unknown, expectedOrigin: string): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const isShortText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(v);
  if (!isRecord(value) || value["version"] !== "subetha-witness-v1") return { ok: false, reason: "witness_description_unreadable" };
  if (!isWitnessOrigin(value["origin"]) || value["origin"] !== expectedOrigin) return { ok: false, reason: "witness_origin_mismatch" };
  if (!isChecksumAddress(value["routerRecipient"])) return { ok: false, reason: "witness_description_unreadable" };
  if (!isShortText(value["executorVersion"], 200) || !isShortText(value["admission"], 16)) return { ok: false, reason: "witness_description_unreadable" };
  const catalogue = value["catalogue"];
  if (!isRecord(catalogue) || !isShortText(catalogue["version"], 100) || !Array.isArray(catalogue["profiles"]) || catalogue["profiles"].length > 32) return { ok: false, reason: "witness_catalogue_unreadable" };
  const disclosures: Record<string, string> = {};
  if (isRecord(value["disclosures"])) {
    for (const [name, text] of Object.entries(value["disclosures"])) if (/^[a-zA-Z]{1,32}$/.test(name) && isShortText(text, 2000)) disclosures[name] = text;
  }
  return { ok: true, value: { origin: value["origin"], routerRecipient: value["routerRecipient"], executorVersion: value["executorVersion"], admission: value["admission"], catalogue: { version: catalogue["version"], profiles: catalogue["profiles"] }, disclosures } };
}

/** C3's capability reader at commit b8b5326 (`parseModeAdvertisement` of packages/toolkit/src/witness-client.ts), copied. */
function parseModeAdvertisementC3(description: Readonly<Record<string, unknown>>, catalogueProfiles: readonly unknown[]): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const PROFILE_ID = /^[A-Za-z0-9._-]{1,64}$/;
  const MAX_LISTED = 64;
  const isMode = (value: unknown): boolean => value === "witness-executor" || value === "requester-executor";
  const distinct = (values: readonly unknown[]): boolean => new Set(values).size === values.length;
  const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  const parseVerifierSessionLimits = (value: unknown): Record<string, unknown> | undefined => {
    if (!isRecord(value)) return undefined;
    const group = (raw: unknown, names: readonly string[]): Record<string, number> | undefined => {
      if (!isRecord(raw)) return undefined;
      const out: Record<string, number> = {};
      for (const name of names) {
        const entry = raw[name];
        if (!isCount(entry)) return undefined;
        out[name] = entry;
      }
      return out;
    };
    const top = group(value, ["maxLifetimeMs", "idleMs", "maxBytesEachWay", "maxBufferedBytes", "signatureMaxAheadMs", "authenticationBudgetMs"]);
    const concurrent = group(value["concurrent"], ["total", "perAddress", "perPayer"]);
    const pending = group(value["pending"], ["total", "perAddress", "perPrincipal"]);
    const attaches = group(value["attachesPerMinute"], ["perAddress", "perPrincipal"]);
    if (value["path"] !== `${SESSION_PATH_PREFIX}{paymentId}` || value["upgrade"] !== SESSION_UPGRADE_TOKEN || top === undefined || concurrent === undefined || pending === undefined || attaches === undefined) return undefined;
    return { path: value["path"], upgrade: value["upgrade"], maxLifetimeMs: top["maxLifetimeMs"], idleMs: top["idleMs"], maxBytesEachWay: top["maxBytesEachWay"], maxBufferedBytes: top["maxBufferedBytes"], signatureMaxAheadMs: top["signatureMaxAheadMs"], concurrent: { total: concurrent["total"], perAddress: concurrent["perAddress"], perPayer: concurrent["perPayer"] }, pending: { total: pending["total"], perAddress: pending["perAddress"], perPrincipal: pending["perPrincipal"] }, authenticationBudgetMs: top["authenticationBudgetMs"], attachesPerMinute: { perAddress: attaches["perAddress"], perPrincipal: attaches["perPrincipal"] } };
  };
  const restrictedMarks = (profiles: readonly unknown[]): Set<string> | undefined => {
    const found = new Set<string>();
    for (const profile of profiles) {
      const inbound = isRecord(profile) ? profile["inbound"] : undefined;
      if (!Array.isArray(inbound)) continue;
      for (const entry of inbound as readonly unknown[]) {
        if (!isRecord(entry) || entry["restricted"] !== true) continue;
        const id = entry["profileId"];
        if (typeof id !== "string" || !PROFILE_ID.test(id)) return undefined;
        found.add(id);
      }
    }
    return found;
  };
  const modes = description["modes"];
  if (modes === undefined) return { ok: false, reason: "modes_omitted" };
  if (!Array.isArray(modes) || modes.length > 2 || !modes.every(isMode) || !distinct(modes)) return { ok: false, reason: "modes_malformed" };
  const marks = restrictedMarks(catalogueProfiles);
  if (marks === undefined) return { ok: false, reason: "restricted_malformed" };
  const rawRestricted = description["restricted"];
  const rawModesRestricted = description["modesRestricted"];
  let restricted: { modes: string[]; profiles: string[]; payers: string[] } | undefined;
  if (rawRestricted !== undefined || rawModesRestricted !== undefined) {
    if (!isRecord(rawRestricted) || !Array.isArray(rawModesRestricted)) return { ok: false, reason: "restricted_malformed" };
    const { modes: restrictedModes, profiles, payers } = rawRestricted as { modes?: unknown; profiles?: unknown; payers?: unknown };
    const listed = (value: unknown, each: (entry: unknown) => boolean): value is string[] => Array.isArray(value) && value.length <= MAX_LISTED && value.every(each) && distinct(value);
    if (!listed(restrictedModes, (entry) => entry === "requester-executor")) return { ok: false, reason: "restricted_malformed" };
    if (!listed(profiles, (entry) => typeof entry === "string" && PROFILE_ID.test(entry))) return { ok: false, reason: "restricted_malformed" };
    if (!listed(payers, (entry) => isChecksumAddress(entry))) return { ok: false, reason: "restricted_malformed" };
    if (rawModesRestricted.length !== restrictedModes.length || rawModesRestricted.some((entry, index) => entry !== restrictedModes[index])) return { ok: false, reason: "restricted_malformed" };
    if (restrictedModes.length === 0 && profiles.length === 0) return { ok: false, reason: "restricted_malformed" };
    if (restrictedModes.some((mode) => (modes as readonly string[]).includes(mode))) return { ok: false, reason: "restricted_malformed" };
    restricted = { modes: restrictedModes, profiles, payers };
  }
  const published = restricted?.profiles ?? [];
  if (marks.size !== published.length || published.some((profile) => !marks.has(profile))) return { ok: false, reason: "restricted_malformed" };
  const rawSessions = description["verifierSessions"];
  const verifierSessions = rawSessions === undefined ? undefined : parseVerifierSessionLimits(rawSessions);
  const offered = modes.includes("requester-executor") || restricted?.modes.includes("requester-executor") === true;
  if ((rawSessions !== undefined && verifierSessions === undefined) || (offered && verifierSessions === undefined)) return { ok: false, reason: "verifier_sessions_malformed" };
  return { ok: true, modes: [...modes], ...(restricted === undefined ? {} : { restricted }), ...(verifierSessions === undefined ? {} : { verifierSessions }) };
}

// ---------------------------------------------------------------------------------------------------------------
// The widened reader: the compatibility table
// ---------------------------------------------------------------------------------------------------------------

/** Each shape: what the released 0.1.2 reader, C3's reader and this reader make of it. */
const TABLE: readonly { readonly name: string; readonly body: Record<string, unknown>; readonly c3: string; readonly now: "ok" | string }[] = [
  // Shapes without worker-executor: unchanged.
  { name: "stage 0 of both new modes", body: described(ORIGIN), c3: "ok", now: "ok" },
  { name: "requester-executor public", body: described(ORIGIN, { modes: [WE, RE] }), c3: "ok", now: "ok" },
  { name: "requester-executor restricted, a restricted profile", body: described(ORIGIN, { restrictedModes: [RE], payers: [PAYER], restrictedProfile: true }), c3: "ok", now: "ok" },
  { name: "modes omitted", body: (({ modes: _m, ...rest }) => rest)(described(ORIGIN)), c3: "modes_omitted", now: "modes_omitted" },
  { name: "an unknown mode", body: { ...described(ORIGIN), modes: [WE, "executor-on-the-moon"] }, c3: "modes_malformed", now: "modes_malformed" },
  { name: "requester-executor offered without session limits", body: described(ORIGIN, { modes: [WE, RE], sessions: false }), c3: "verifier_sessions_malformed", now: "verifier_sessions_malformed" },
  // Shapes the witness publishes at worker-executor's non-zero stages (design 5.5): read now.
  { name: "worker-executor restricted", body: described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [PAYER] }), c3: "restricted_malformed", now: "ok" },
  { name: "worker-executor restricted with an empty list", body: described(ORIGIN, { restrictedModes: [WK] }), c3: "restricted_malformed", now: "ok" },
  { name: "both modes restricted, a restricted profile", body: described(ORIGIN, { restrictedModes: [RE, WK], payers: [PAYER, OTHER_PAYER], restrictedProfile: true }), c3: "restricted_malformed", now: "ok" },
  { name: "worker-executor public, requester-executor public", body: described(ORIGIN, { modes: [WE, RE, WK] }), c3: "modes_malformed", now: "ok" },
  { name: "worker-executor public, requester-executor off, a restricted profile", body: described(ORIGIN, { modes: [WE, WK], payers: [OTHER_PAYER], restrictedProfile: true }), c3: "modes_malformed", now: "ok" },
  { name: "worker-executor public, requester-executor restricted", body: described(ORIGIN, { modes: [WE, WK], restrictedModes: [RE], payers: [PAYER] }), c3: "modes_malformed", now: "ok" },
  // Shapes that disagree with themselves: still refused (now for the same reasons as any other mode).
  { name: "worker-executor listed twice", body: described(ORIGIN, { modes: [WE, WK, WK] }), c3: "modes_malformed", now: "modes_malformed" },
  { name: "four modes", body: { ...described(ORIGIN), modes: [WE, RE, WK, "x"] }, c3: "modes_malformed", now: "modes_malformed" },
  { name: "worker-executor both public and restricted", body: described(ORIGIN, { modes: [WE, WK], restrictedModes: [WK], payers: [PAYER] }), c3: "modes_malformed", now: "restricted_malformed" },
  { name: "witness-executor in restricted.modes", body: described(ORIGIN, { restrictedModes: [WE], payers: [PAYER] }), c3: "restricted_malformed", now: "restricted_malformed" },
  { name: "modesRestricted differs from restricted.modes", body: { ...described(ORIGIN, { restrictedModes: [RE, WK], payers: [PAYER] }), modesRestricted: [WK, RE] }, c3: "restricted_malformed", now: "restricted_malformed" },
  { name: "worker-executor restricted twice", body: described(ORIGIN, { restrictedModes: [WK, WK], payers: [PAYER] }), c3: "restricted_malformed", now: "restricted_malformed" },
];

describe("the widened description reader (deployment order: released and clients updated before any non-zero stage)", () => {
  it("each shape: the 0.1.2 reader reads it with the same named fields; C3's reader and this one give the table's result", () => {
    for (const row of TABLE) {
      const body = wire(row.body) as Record<string, unknown>;
      const old = parse012(body, ORIGIN);
      const current = parseWitnessDescription(body, ORIGIN);
      if (!old.ok || !current.ok) throw new Error(`${row.name}: the description was not read`);
      const { executionModes, ...named } = current.value;
      // The outer reading — what 0.1.2 has at all — is unchanged by anything said about modes.
      expect(old.value, row.name).toEqual(named);
      const c3 = parseModeAdvertisementC3(body, (body["catalogue"] as { profiles: unknown[] }).profiles) as { ok: boolean; reason?: string };
      expect(c3.ok ? "ok" : c3.reason, `${row.name} (C3)`).toBe(row.c3);
      expect(executionModes.ok ? "ok" : executionModes.reason, `${row.name} (now)`).toBe(row.now);
      // Wherever C3's reader read a value, this reader reads the same value.
      if (c3.ok) expect(executionModes, row.name).toEqual(c3);
    }
  });

  it("the published stages are read exactly as published", () => {
    expect(modesOf(described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [PAYER] }))).toEqual({ ok: true, modes: [WE, RE], restricted: { modes: [WK], profiles: [], payers: [PAYER] }, verifierSessions: SESSIONS });
    expect(modesOf(described(ORIGIN, { restrictedModes: [RE, WK], payers: [PAYER], restrictedProfile: true }))).toEqual({ ok: true, modes: [WE], restricted: { modes: [RE, WK], profiles: [RESTRICTED_PROFILE], payers: [PAYER] }, verifierSessions: SESSIONS });
    expect(modesOf(described(ORIGIN, { modes: [WE, RE, WK] }))).toEqual({ ok: true, modes: [WE, RE, WK], verifierSessions: SESSIONS });
    // Worker-executor needs no Verifier session limits of its own (requester-executor does).
    expect(modesOf(described(ORIGIN, { modes: [WE, WK], sessions: false }))).toEqual({ ok: true, modes: [WE, WK] });
  });

  // 264 SELECTED combinations (11 public lists × 6 restricted lists × restricted profile or not × session limits or not),
  // enumerated in full — not every possible description.
  it("on 264 selected combinations, every one C3's reader accepts is read to the same value", () => {
    const modeLists = [[], [WE], [RE], [WE, RE], [RE, WE], [WK], [WE, WK], [WE, RE, WK], [WK, RE, WE], ["x"], [WE, "x"]];
    const restrictedLists = [undefined, [], [RE], [WK], [RE, WK], [WE]];
    let compared = 0;
    let widened = 0;
    let total = 0;
    for (const modes of modeLists) {
      for (const restrictedModes of restrictedLists) {
        for (const profile of [false, true]) {
          for (const sessions of [true, false]) {
            const body = wire({ ...described(ORIGIN, { modes, ...(restrictedModes === undefined ? {} : { restrictedModes }), payers: [PAYER], restrictedProfile: profile, sessions }) }) as Record<string, unknown>;
            total += 1;
            const c3 = parseModeAdvertisementC3(body, (body["catalogue"] as { profiles: unknown[] }).profiles) as { ok: boolean };
            const now = parseWitnessDescription(body, ORIGIN);
            if (!now.ok) throw new Error("not read");
            if (c3.ok) {
              compared += 1;
              expect(now.value.executionModes).toEqual(c3);
            } else if (now.value.executionModes.ok) widened += 1;
          }
        }
      }
    }
    expect(total).toBe(264);
    expect(compared).toBeGreaterThan(20);
    expect(widened).toBeGreaterThan(10);
  });

  it("the requester-executor decision is unchanged by worker-executor's presence: same answer as on the shape without it", () => {
    for (const listed of [true, false]) {
      for (const acceptance of [true, false]) {
        const payers = listed ? [PAYER] : [OTHER_PAYER];
        const pairs: [Record<string, unknown>, Record<string, unknown>][] = [
          [described(ORIGIN, { modes: [WE, RE] }), described(ORIGIN, { modes: [WE, RE, WK] })],
          [described(ORIGIN, { restrictedModes: [RE], payers }), described(ORIGIN, { restrictedModes: [RE, WK], payers })],
          [described(ORIGIN), described(ORIGIN, { modes: [WE, WK] })],
        ];
        for (const [without, withWk] of pairs) {
          const a = modeDecision({ mode: RE, acceptance, payer: PAYER, advertisement: modesOf(without) });
          const b = modeDecision({ mode: RE, acceptance, payer: PAYER, advertisement: modesOf(withWk) });
          expect(b).toEqual(a);
          expect(modeDecision({ mode: WE, acceptance, payer: PAYER, advertisement: modesOf(withWk) })).toEqual({ ok: true });
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The toolkit's decision before quoting, for a worker-executor home
// ---------------------------------------------------------------------------------------------------------------

describe("worker-executor: the toolkit's decision before quoting (WET-13, toolkit part)", () => {
  it("public: proceeds; restricted: only with acceptance and the own payer listed; off, unreadable or malformed: mode_unavailable", () => {
    const rows: { readonly name: string; readonly advertisement: ModeAdvertisement | undefined; readonly member: string; readonly other: string }[] = [
      { name: "public", advertisement: modesOf(described(ORIGIN, { modes: [WE, WK] })), member: "proceeds", other: "proceeds" },
      { name: "restricted", advertisement: modesOf(described(ORIGIN, { restrictedModes: [WK], payers: [PAYER] })), member: "proceeds", other: "mode_unavailable" },
      { name: "off", advertisement: modesOf(described(ORIGIN, { modes: [WE, RE] })), member: "mode_unavailable", other: "mode_unavailable" },
      { name: "requester-executor restricted only", advertisement: modesOf(described(ORIGIN, { restrictedModes: [RE], payers: [PAYER] })), member: "mode_unavailable", other: "mode_unavailable" },
      { name: "unreadable", advertisement: undefined, member: "mode_unavailable", other: "mode_unavailable" },
      { name: "malformed", advertisement: { ok: false, reason: "modes_malformed" }, member: "mode_unavailable", other: "mode_unavailable" },
    ];
    for (const row of rows) {
      for (const acceptance of [true, false]) {
        const decision = modeDecision({ mode: WK, acceptance, payer: PAYER, advertisement: row.advertisement });
        expect(decision.ok ? "proceeds" : decision.reason, `${row.name}, acceptance ${acceptance}`).toBe(acceptance ? row.member : row.other);
      }
      // A payer that is not listed never proceeds in restricted acceptance.
      if (row.name === "restricted") expect(modeDecision({ mode: WK, acceptance: true, payer: OTHER_PAYER, advertisement: row.advertisement })).toEqual({ ok: false, reason: "mode_unavailable", detail: "worker_executor_restricted_payer_not_listed" });
    }
    expect(modeDecision({ mode: WK, acceptance: false, payer: PAYER, advertisement: modesOf(described(ORIGIN, { restrictedModes: [WK], payers: [PAYER] })) })).toEqual({ ok: false, reason: "mode_unavailable", detail: "worker_executor_restricted_acceptance_not_selected" });
    expect(modeDecision({ mode: WK, acceptance: true, payer: PAYER, advertisement: modesOf(described(ORIGIN)) })).toEqual({ ok: false, reason: "mode_unavailable", detail: "worker_executor_not_offered" });
    // The profile rows apply to this mode as to the others.
    expect(modeDecision({ mode: WK, acceptance: false, payer: PAYER, advertisement: modesOf(described(ORIGIN, { modes: [WE, WK], payers: [PAYER], restrictedProfile: true })), profileRestricted: true })).toEqual({ ok: false, reason: "profile_restricted", detail: "profile_restricted_acceptance_not_selected" });
  });

  it("says which modes are available, and that only an explicit choice moves a task to another one", () => {
    expect(modesAvailableText(modesOf(described(ORIGIN, { modes: [WE, RE] })), { acceptance: false, payer: PAYER })).toBe("Modes the witness offers to this configuration now: requester-executor, witness-executor. Another mode is used only when you choose it explicitly (poc setup --mode <mode>, with that mode's acknowledgement), and a new hire is needed.");
    expect(modesAvailableText(undefined, { acceptance: false, payer: PAYER })).toBe("The witness's execution modes cannot be read now, so no mode is known to be available.");
    expect(modeUnavailableLine("worker_executor_not_offered", WK)).toBe(`poc: paid call refused before any quote: mode_unavailable (${MODE_DETAIL_TEXT.worker_executor_not_offered}). Nothing was quoted or signed. This task stays in worker-executor mode; it is never run on this machine or through SubEtha's executor instead.`);
    // The requester-executor line is the one it was.
    expect(modeUnavailableLine("mode_not_offered")).toBe(`poc: paid call refused before any quote: mode_unavailable (${MODE_DETAIL_TEXT.mode_not_offered}). Nothing was quoted or signed. This task stays in requester-executor mode; it is never run through SubEtha's executor instead.`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Setup (WET-18)
// ---------------------------------------------------------------------------------------------------------------

let scratch: string;
let world: World | undefined;
beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "poc-wt1-"));
});
afterEach(async () => {
  await world?.cleanup();
  world = undefined;
  rmSync(scratch, { recursive: true, force: true });
});
function file(name: string, content: string, mode = 0o600): string {
  const target = path.join(scratch, name);
  writeFileSync(target, content);
  chmodSync(target, mode);
  return target;
}
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");
const standInDelivery = (): string => (existsSync(path.join(scratch, "delivery")) ? path.join(scratch, "delivery") : file("delivery", `#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"tls_modes":["proxy"]}'; exit 0; fi\nexit 1\n`, 0o755));

describe("poc setup: worker-executor mode (WET-18)", () => {
  const fetchOf = (body: unknown | "unreachable"): typeof fetch =>
    (async () => {
      if (body === "unreachable") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  let dataDir: string;
  let inputs: () => Omit<Parameters<typeof setup>[0], "print" | "fetch" | "selection">;
  beforeEach(() => {
    dataDir = path.join(scratch, "data");
    const srs = file("srs.dat", "srs-stand-in", 0o644);
    const fundingKeyFile = file("key", KEY);
    const routerAccessFile = file("access", JSON.stringify(ACCESS));
    const deliveryBin = standInDelivery();
    inputs = () => ({ dataDir, dataDirGiven: true, requirePinned: false, platform: "darwin-arm64", nodeVersion: "v22.12.0", now: () => 1_000, packagedDelivery: () => undefined, witnessOrigin: ORIGIN, fundingKeyFile, routerAccessFile, deliveryBin, srsFile: srs, srsPin: { sha256: sha256("srs-stand-in"), bytes: "srs-stand-in".length } });
  });
  const run = async (body: unknown, selection: ModeSelection, extra: Partial<Parameters<typeof setup>[0]> = {}) => {
    const lines: string[] = [];
    const done = await setup({ ...inputs(), ...extra, fetch: fetchOf(body), selection, print: (line) => void lines.push(line) });
    return { done, lines, output: lines.join("\n"), stored: existsSync(configFile(dataDir)) ? readFileSync(configFile(dataDir)) : undefined };
  };
  /** The public stage, simulated: the witness lists the mode in `modes` and the release's state is demonstrated. */
  const PUBLIC = described(ORIGIN, { modes: [WE, RE, WK] });
  const DEMONSTRATED = { bodyPrivacyState: "demonstrated" as const };
  const ACK: ModeSelection = { acknowledgeWorkerExecutor: true };
  const modeOnDisk = (): unknown => (existsSync(configFile(dataDir)) ? (JSON.parse(readFileSync(configFile(dataDir), "utf8")) as Record<string, unknown>)["executionMode"] : "no file");

  it("at the public stage setup PROPOSES the mode: it prints design 11.1 and selects it only with the acknowledgement", async () => {
    const proposed = await run(PUBLIC, {}, DEMONSTRATED);
    expect(proposed.done).toBe(false);
    expect(proposed.stored).toBeUndefined();
    expect(proposed.output).toContain("Proposed: worker-executor (the witness offers it publicly).");
    for (const line of workerExecutorDisclosureLines("demonstrated")) expect(proposed.lines).toContain(`    ${line}`);
    expect(proposed.output).toContain(`✗ worker-executor mode needs ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}`);
    expect(proposed.output).toContain(`To accept the proposal, run setup again with ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}.`);
    const accepted = await run(PUBLIC, ACK, DEMONSTRATED);
    expect(accepted.done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WK });
    expect(readConfig(dataDir)!.acceptance).toBeUndefined();
    expect(accepted.output).toContain("✓ execution mode: worker-executor");
    // The lines come before the selection.
    expect(accepted.lines.indexOf(`    ${workerExecutorDisclosureLines("demonstrated")[6]}`)).toBeLessThan(accepted.lines.findIndex((line) => line.includes("✓ execution mode")));
    // Naming another mode is always possible at the public stage.
    rmSync(dataDir, { recursive: true, force: true });
    expect((await run(PUBLIC, { mode: RE }, DEMONSTRATED)).done).toBe(true);
    expect(modeOnDisk()).toBe(RE);
  });

  it("interactive: only the mode's name typed after the lines selects it", async () => {
    const asked: string[] = [];
    for (const answer of ["", "y", "yes", "requester-executor", "WORKER-EXECUTOR"]) {
      const result = await run(PUBLIC, { ask: async (question) => (asked.push(question), answer) }, DEMONSTRATED);
      expect(result.done, answer).toBe(false);
      expect(result.stored, answer).toBeUndefined();
    }
    expect(asked).toHaveLength(5);
    const typed = await run(PUBLIC, { ask: async () => " worker-executor " }, DEMONSTRATED);
    expect(typed.done).toBe(true);
    expect(modeOnDisk()).toBe(WK);
  });

  it("before the public stage nothing is proposed: the same description in this release's state is the old rule, and the named mode is refused", async () => {
    expect(BODY_PRIVACY_STATE).not.toBe("demonstrated");
    for (const state of ["inconclusive", "contrary"] as const) {
      rmSync(dataDir, { recursive: true, force: true });
      const plain = await run(PUBLIC, {}, { bodyPrivacyState: state });
      // Requester-executor is offered generally: the rule of before this mode existed selects it, as before.
      expect(plain.done).toBe(true);
      expect(modeOnDisk()).toBe(RE);
      expect(plain.output).not.toContain("Proposed: worker-executor");
      rmSync(dataDir, { recursive: true, force: true });
      const named = await run(PUBLIC, { mode: WK, acknowledgeWorkerExecutor: true }, { bodyPrivacyState: state });
      expect(named.done).toBe(false);
      expect(named.stored).toBeUndefined();
      expect(named.output).toContain(`the public stage is closed in this toolkit's release (the body-privacy state is "${state}", not "demonstrated")`);
      // A stray acknowledgement is refused rather than ignored.
      const stray = await run(PUBLIC, ACK, { bodyPrivacyState: state });
      expect(stray.done).toBe(false);
      expect(stray.output).toContain(`✗ ${WORKER_EXECUTOR_ACKNOWLEDGEMENT} goes with --mode worker-executor only`);
    }
    // The release's own state (no override): the same.
    rmSync(dataDir, { recursive: true, force: true });
    expect((await run(PUBLIC, { mode: WK, acknowledgeWorkerExecutor: true })).done).toBe(false);
  });

  it("before the public stage the mode needs --acceptance, a listed payer and the acknowledgement", async () => {
    const listed = described(ORIGIN, { modes: [WE], restrictedModes: [WK], payers: [OTHER_PAYER, PAYER] });
    const unlisted = described(ORIGIN, { modes: [WE], restrictedModes: [WK], payers: [OTHER_PAYER] });
    const without = await run(listed, { mode: WK, acknowledgeWorkerExecutor: true });
    expect(without.done).toBe(false);
    expect(without.output).toContain(`✗ worker-executor mode is not available (${MODE_DETAIL_TEXT.worker_executor_restricted_acceptance_not_selected}). ${MODE_STOP}`);
    expect(without.output).toContain(`run setup again with --mode worker-executor --acceptance ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}`);
    const refused = await run(unlisted, { mode: WK, acceptance: true, acknowledgeWorkerExecutor: true });
    expect(refused.done).toBe(false);
    expect(refused.output).toContain(`✗ --acceptance refused: ${ACCEPTANCE_REFUSAL}`);
    const unacknowledged = await run(listed, { mode: WK, acceptance: true });
    expect(unacknowledged.done).toBe(false);
    // The lines were shown first, for the release's state.
    for (const line of workerExecutorNotice()) expect(unacknowledged.lines).toContain(`    ${line}`);
    expect(existsSync(configFile(dataDir))).toBe(false);
    const accepted = await run(listed, { mode: WK, acceptance: true, acknowledgeWorkerExecutor: true });
    expect(accepted.done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WK, acceptance: true });
    expect(accepted.output).toContain("restricted acceptance: your payer address is on the witness's published list");
    // A plain setup at this stage is the old rule, never this mode; a listed payer is told how to take part.
    rmSync(dataDir, { recursive: true, force: true });
    const plain = await run(listed, {});
    expect(plain.done).toBe(false);
    expect(plain.output).toContain(`--mode worker-executor ${WORKER_EXECUTOR_ACKNOWLEDGEMENT}`);
    // Off at the witness: refused, with its detail.
    const off = await run(described(ORIGIN, { modes: [WE, RE] }), { mode: WK, acknowledgeWorkerExecutor: true });
    expect(off.done).toBe(false);
    expect(off.output).toContain(`✗ worker-executor mode is not available (${MODE_DETAIL_TEXT.worker_executor_not_offered}). ${MODE_STOP}`);
    // With --acceptance where nothing lists this payer: the option is refused first, as for requester-executor.
    expect((await run(described(ORIGIN, { modes: [WE, RE] }), { mode: WK, acceptance: true, acknowledgeWorkerExecutor: true })).output).toContain(`✗ --acceptance refused: ${ACCEPTANCE_REFUSAL}`);
    expect((await run("unreachable", { mode: WK, acknowledgeWorkerExecutor: true })).done).toBe(false);
  });

  it("without the acknowledgement no setup ever writes worker-executor, whatever the description, the state or the other flags (new and existing)", async () => {
    const shapes = [PUBLIC, described(ORIGIN, { restrictedModes: [WK], payers: [PAYER] }), described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [PAYER] }), described(ORIGIN, { modes: [WE, WK] })];
    const selections: ModeSelection[] = [
      {},
      { mode: WK },
      { mode: WK, acceptance: true },
      { mode: WK, acknowledgeExecutorPlaintext: true },
      { mode: WK, acceptance: true, acknowledgeExecutorPlaintext: true },
      { acceptance: true },
      { mode: RE },
      { mode: RE, acceptance: true },
      { mode: WE, acknowledgeExecutorPlaintext: true },
      ...["", "y", "witness-executor", "requester-executor"].flatMap((answer) => [{ ask: async () => answer }, { mode: WK, ask: async () => answer }, { mode: WK, acceptance: true, ask: async () => answer }] satisfies ModeSelection[]),
    ];
    let runs = 0;
    for (const body of shapes) {
      for (const state of ["demonstrated", "inconclusive"] as BodyPrivacyState[]) {
        for (const selection of selections) {
          rmSync(dataDir, { recursive: true, force: true });
          await run(body, selection, { bodyPrivacyState: state });
          runs += 1;
          expect(modeOnDisk(), `${JSON.stringify(selection)} ${state}`).not.toBe(WK);
        }
        // Existing requester-executor configuration: it never becomes worker-executor without the acknowledgement.
        rmSync(dataDir, { recursive: true, force: true });
        expect((await run(described(ORIGIN, { modes: [WE, RE] }), {})).done).toBe(true);
        for (const selection of selections) {
          await run(body, selection, { bodyPrivacyState: state, now: () => 2_000 });
          runs += 1;
          expect(modeOnDisk(), `${JSON.stringify(selection)} ${state} (existing)`).not.toBe(WK);
        }
      }
    }
    expect(runs).toBe(shapes.length * 2 * selections.length * 2);
  }, 120_000);

  it("an existing configuration in another mode is byte-identical after setup without a mode choice at the public stage, and after an upgrade", async () => {
    for (const [mode, selection, body] of [
      [RE, {}, described(ORIGIN, { modes: [WE, RE] })],
      [WE, { mode: WE, acknowledgeExecutorPlaintext: true }, described(ORIGIN)],
    ] as const) {
      rmSync(dataDir, { recursive: true, force: true });
      expect((await run(body, selection)).done).toBe(true);
      expect(modeOnDisk()).toBe(mode);
      const before = readFileSync(configFile(dataDir));
      // Setup run again without a mode choice, at the public stage: it proposes, stops, and writes nothing.
      const again = await run(PUBLIC, {}, { ...DEMONSTRATED, now: () => 9_000 });
      expect(again.done).toBe(false);
      expect(again.stored!.equals(before)).toBe(true);
      // The configuration read by this toolkit keeps its mode.
      expect(executionModeOf(parseConfig(JSON.parse(before.toString("utf8")))!)).toBe(mode);
    }
    // A configuration written before modes existed is still witness-executor.
    const { executionMode: _mode, ...older } = readConfig(dataDir)!;
    expect(executionModeOf(parseConfig(older)!)).toBe(WE);
  });

  it("an existing worker-executor configuration is never replaced by a setup without --mode: byte-identical before the public stage, at restricted acceptance, after withdrawal and at the public stage", async () => {
    const restricted = described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [PAYER] });
    expect((await run(restricted, { mode: WK, acceptance: true, acknowledgeWorkerExecutor: true })).done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WK, acceptance: true });
    const before = readFileSync(configFile(dataDir));
    const shapes: readonly [string, unknown, Partial<Parameters<typeof setup>[0]>][] = [
      ["restricted acceptance, requester-executor public (the review's scenario)", restricted, {}],
      ["restricted acceptance only", described(ORIGIN, { restrictedModes: [WK], payers: [PAYER] }), {}],
      ["worker-executor withdrawn, requester-executor public", described(ORIGIN, { modes: [WE, RE] }), {}],
      ["worker-executor withdrawn, nothing but witness-executor", described(ORIGIN), {}],
      ["the payer removed from the list", described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [OTHER_PAYER] }), {}],
      ["the description unreadable", "unreachable", {}],
      ["public stage (simulated)", PUBLIC, DEMONSTRATED],
      ["listed public while this release's state is not demonstrated", PUBLIC, {}],
    ];
    const selections: ModeSelection[] = [{}, { acceptance: true }, { acknowledgeExecutorPlaintext: true }, { acknowledgeWorkerExecutor: true, acceptance: true }, { ask: async () => "requester-executor" }, { ask: async () => "witness-executor" }, { ask: async () => "worker-executor" }];
    for (const [name, body, extra] of shapes) {
      for (const selection of selections) {
        const again = await run(body, selection, { ...extra, now: () => 7_000 });
        expect(again.done, `${name} / ${JSON.stringify(selection)}`).toBe(false);
        expect(again.stored!.equals(before), `${name} / ${JSON.stringify(selection)}`).toBe(true);
      }
      const plain = await run(body, {}, { ...extra, now: () => 7_000 });
      expect(plain.output, name).toContain("✗ this configuration is in worker-executor mode (restricted acceptance); a setup without --mode never changes it or writes it again.");
      expect(plain.output, name).toContain(`To keep worker-executor mode and run setup again: --mode worker-executor ${WORKER_EXECUTOR_ACKNOWLEDGEMENT} --acceptance.`);
    }
    // Only an explicit choice changes it: keeping it (rewritten with the same mode and acceptance), or another mode.
    expect((await run(restricted, { mode: WK, acceptance: true, acknowledgeWorkerExecutor: true }, { now: () => 8_000 })).done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WK, acceptance: true });
    // At the public stage, accepting the proposal of this same mode with its acknowledgement is explicit too; the
    // public mode needs no acceptance, so none is written.
    expect((await run(PUBLIC, { acknowledgeWorkerExecutor: true }, { ...DEMONSTRATED, now: () => 8_500 })).done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WK });
    expect(readConfig(dataDir)!.acceptance).toBeUndefined();
    const switched = await run(restricted, { mode: RE }, { now: () => 9_000 });
    expect(switched.done).toBe(true);
    expect(switched.output).toContain("the execution mode changes from worker-executor to requester-executor");
    expect(modeOnDisk()).toBe(RE);
  });

  it("the earlier modes keep C3's rule for an existing configuration (stated, unchanged)", async () => {
    // witness-executor, setup without --mode where requester-executor is offered: C3's rule selects it, and says so.
    expect((await run(described(ORIGIN), { mode: WE, acknowledgeExecutorPlaintext: true })).done).toBe(true);
    const moved = await run(described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [PAYER] }), {});
    expect(moved.done).toBe(true);
    expect(moved.output).toContain("the execution mode changes from witness-executor to requester-executor");
    // requester-executor, setup without --mode where it is no longer offered: C3's rule stops, writing nothing.
    const before = readFileSync(configFile(dataDir));
    const stopped = await run(described(ORIGIN, { restrictedModes: [WK], payers: [PAYER] }), {});
    expect(stopped.done).toBe(false);
    expect(stopped.stored!.equals(before)).toBe(true);
  });

  it.skipIf(platformRefusal() !== undefined)("after an upgrade: starting the requester never rewrites the configuration, whatever the witness says about worker-executor", async () => {
    const deliveryBin = standInDelivery();
    const base: PocConfig = {
      version: CONFIG_VERSION,
      witnessOrigin: ORIGIN,
      routerUrl: ORIGIN,
      fundingKeyFile: path.join(scratch, "key"),
      payerAddress: PAYER,
      routerAccessFile: path.join(scratch, "access"),
      deliveryBin,
      deliverySha256: await sha256File(deliveryBin),
      deliverySource: "own",
      srsFile: path.join(scratch, "srs.dat"),
      witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "catalogue-1", seenAtMs: 1 },
    };
    privateDir(dataDir);
    const configs: PocConfig[] = [base, { ...base, executionMode: RE }, { ...base, executionMode: WK, acceptance: true }];
    for (const config of configs) {
      writePrivateJson(configFile(dataDir), config);
      const before = readFileSync(configFile(dataDir));
      for (const body of [PUBLIC, described(ORIGIN, { restrictedModes: [WK], payers: [PAYER] }), described(ORIGIN)]) {
        const prepared = await prepareRequester(dataDir, { PATH: process.env["PATH"] }, (reason) => {
          throw new Error(`refused to start: ${reason}`);
        }, { fetch: fetchOf(body) });
        expect(prepared.deps.modeFor?.()).toBe(executionModeOf(config));
        expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
      }
    }
  });

  it("the acknowledged lines are the protocol's for the body-privacy state, and no toolkit text claims what is not shown", () => {
    for (const state of ["demonstrated", "inconclusive", "contrary"] as const) {
      const lines = workerExecutorNotice(state);
      expect(lines).toEqual(workerExecutorDisclosureLines(state));
      expect(lines.join(" ")).toContain(bodyPrivacySentence(state));
    }
    expect(workerExecutorNotice()).toEqual(workerExecutorDisclosureLines(BODY_PRIVACY_STATE));
    const texts = [USAGE, ...Object.values(MODE_DETAIL_TEXT), modeUnavailableLine("worker_executor_not_offered", WK), modesAvailableText(undefined, { acceptance: false, payer: PAYER }), readFileSync(path.join(process.cwd(), "packages/toolkit/src/setup.ts"), "utf8"), readFileSync(path.join(process.cwd(), "packages/toolkit/src/mode.ts"), "utf8"), readFileSync(path.join(process.cwd(), "packages/toolkit/src/mcp.ts"), "utf8"), readFileSync(path.join(process.cwd(), "agents/requester-mcp/src/core.ts"), "utf8")].join("\n").toLowerCase();
    for (const phrase of WORKER_EXECUTOR_FORBIDDEN_PHRASES) expect(texts, phrase).not.toContain(phrase.toLowerCase());
    for (const claim of ["cannot see the response", "can't see the response", "does not see the response", "never sees the response", "did not see the response"]) expect(texts, claim).not.toContain(claim);
    // This mode's own texts say "hire", never "delegate".
    const own = [WORKER_EXECUTOR_HINT, MODE_DETAIL_TEXT.worker_executor_not_offered, MODE_DETAIL_TEXT.worker_executor_restricted_acceptance_not_selected, MODE_DETAIL_TEXT.worker_executor_restricted_payer_not_listed, modeUnavailableLine("worker_executor_not_offered", WK), modesAvailableText(modesOf(described(ORIGIN, { modes: [WE, WK] })), { acceptance: false, payer: PAYER }), ...USAGE.split("\n").filter((line) => line.includes("worker-executor"))].join("\n");
    expect(own.toLowerCase()).not.toContain("delegat");
    expect(own).toContain("worker-executor");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The command line, the configuration, the pins
// ---------------------------------------------------------------------------------------------------------------

describe("the command line, the configuration and the binary pins", () => {
  it("--mode worker-executor, --acknowledge-worker-executor and --acceptance; the earlier selections are unchanged", () => {
    const parsed = parseArgs(["setup", "--mode", "worker-executor", "--acknowledge-worker-executor", "--acceptance"]);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(setupSelection(parsed.values, parsed.flags)).toEqual({ ok: true, selection: { mode: WK, acknowledgeExecutorPlaintext: false, acknowledgeWorkerExecutor: true, acceptance: true } });
    const plain = parseArgs(["setup"]);
    if (!plain.ok) throw new Error(plain.message);
    const selection = setupSelection(plain.values, plain.flags);
    expect(selection).toEqual({ ok: true, selection: { acknowledgeExecutorPlaintext: false, acceptance: false } });
    expect(selection.ok && Object.hasOwn(selection.selection, "acknowledgeWorkerExecutor")).toBe(false);
    expect(parseArgs(["mcp", "--acknowledge-worker-executor"]).ok).toBe(false);
    expect(parseArgs(["serve", "--mode", "worker-executor"]).ok).toBe(false);
    expect(USAGE).toContain("--mode worker-executor --acknowledge-worker-executor [--acceptance]");
    expect(USAGE).toContain("--mode witness-executor --acknowledge-executor-plaintext");
  });

  it("the configuration reads worker-executor, strictly", () => {
    const base = { version: CONFIG_VERSION, witnessOrigin: ORIGIN, routerUrl: ORIGIN, fundingKeyFile: "/k", payerAddress: PAYER, routerAccessFile: "/a", deliveryBin: "/d", deliverySha256: "ab".repeat(32), srsFile: "/s", witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "c", seenAtMs: 1 } };
    expect(executionModeOf(parseConfig({ ...base, executionMode: WK, acceptance: true })!)).toBe(WK);
    expect(executionModeOf(parseConfig(base)!)).toBe(WE);
    for (const bad of ["Worker-Executor", "worker_executor", "local", 3]) expect(parseConfig({ ...base, executionMode: bad }), String(bad)).toBeUndefined();
  });

  it("DELIVERY_SHA256_PINS: exactly the published builds' digests, frozen", () => {
    expect(DELIVERY_SHA256_PINS).toEqual(Object.values(PINNED_DELIVERY_BUILDS).map((build) => build.sha256));
    expect(DELIVERY_SHA256_PINS).toHaveLength(2);
    for (const pin of DELIVERY_SHA256_PINS) expect(pin).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(DELIVERY_SHA256_PINS)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The mode record, the transport of a home, the per-home selector, the gated reservation
// ---------------------------------------------------------------------------------------------------------------

const recordText = (mode: string): string => `${JSON.stringify({ version: TASK_MODE_VERSION, mode }, null, 2)}\n`;

/** The toolkit's `transportFor` deps against a witness origin, with stand-ins for the binary and SRS. */
function toolkitDeps(origin: string, w: World): ModeDeps & { readonly logged: string[] } {
  const logged: string[] = [];
  const deliveryBin = standInDelivery();
  const srsFile = existsSync(path.join(scratch, "srs.dat")) ? path.join(scratch, "srs.dat") : file("srs.dat", "srs", 0o644);
  return {
    config: { witnessOrigin: origin, payerAddress: w.payer, deliveryBin, deliverySha256: sha256(readFileSync(deliveryBin)), srsFile },
    access: ACCESS,
    signText: async () => "0x",
    platform: "darwin-arm64",
    srsPin: { sha256: sha256(readFileSync(srsFile)), bytes: readFileSync(srsFile).length },
    log: (line) => void logged.push(line),
    logged,
  };
}

describe("the mode record of a worker-executor task", () => {
  it("is exactly the two-member record, written once and never rewritten; nothing else is read as this mode", () => {
    const home = privateDir(path.join(scratch, "home"));
    expect(readHomeMode(home)).toEqual({ state: "absent" });
    expect(writeHomeModeOnce(home, WK)).toEqual({ state: "recorded", mode: WK });
    const written = readFileSync(path.join(home, TASK_MODE_FILE), "utf8");
    expect(JSON.parse(written)).toEqual({ version: TASK_MODE_VERSION, mode: WK });
    // Never rewritten, whatever is asked later.
    for (const other of [RE, WE, WK] as const) expect(writeHomeModeOnce(home, other)).toEqual({ state: "recorded", mode: WK });
    expect(readFileSync(path.join(home, TASK_MODE_FILE), "utf8")).toBe(written);
    // The other modes still go through child-runner's writer and read as before.
    for (const mode of [RE, WE] as const) {
      const other = privateDir(path.join(scratch, mode));
      expect(writeHomeModeOnce(other, mode)).toEqual({ state: "recorded", mode });
      expect(readTaskMode(other)).toEqual({ state: "recorded", mode });
    }
    // child-runner's reader (not this task's file) still calls this record unreadable: it runs nothing in any mode.
    expect(readTaskMode(home)).toEqual({ state: "unreadable" });
    // Records that are not exactly the record.
    const variants = [{ version: TASK_MODE_VERSION, mode: WK, extra: 1 }, { version: "subetha-task-mode-v2", mode: WK }, { version: TASK_MODE_VERSION, mode: "Worker-Executor" }, { mode: WK }];
    variants.forEach((variant, index) => {
      const odd = privateDir(path.join(scratch, `odd-${index}`));
      writeFileSync(path.join(odd, TASK_MODE_FILE), JSON.stringify(variant));
      expect(readHomeMode(odd), JSON.stringify(variant)).toEqual({ state: "unreadable" });
      expect(writeHomeModeOnce(odd, WK), JSON.stringify(variant)).toEqual({ state: "unreadable" });
    });
  });
});

describe("every pair of configured mode and recorded mode: the home's transport and the per-home selector (WET-13, toolkit part)", () => {
  it("a worker-executor home gets the factory's members and a transport that refuses everything; every other home its own mode's transport and no members", async () => {
    world = newWorld();
    const w = world;
    const witness = witnessDouble(newClock(), w.payer, { origin: ORIGIN });
    const deps = toolkitDeps(ORIGIN, w);
    const transportFor = transportForHome(deps);
    const selectorWith = (acceptance: boolean) => workerExecutorFor({ config: { witnessOrigin: ORIGIN, payerAddress: w.payer, ...(acceptance ? { acceptance: true as const } : {}) }, mode: { witness: witness.access, signText: async () => "0x", payerAddress: w.payer, deliveryPins: DELIVERY_SHA256_PINS } });
    const homes: Record<string, string> = {};
    for (const [name, content] of [
      [WK, recordText(WK)],
      [RE, recordText(RE)],
      [WE, recordText(WE)],
      ["absent", undefined],
      ["unreadable", "{ not json"],
      ["worker-executor, loosely", JSON.stringify({ version: "x", mode: WK })],
    ] as const) {
      const home = privateDir(path.join(scratch, `home-${name.replace(/[^a-z]/g, "-")}`));
      if (content !== undefined) writeFileSync(path.join(home, TASK_MODE_FILE), content, { mode: 0o600 });
      homes[name] = home;
    }
    // The configured mode is not an input of either: a home keeps the mode it was created in.
    for (const acceptance of [true, false]) {
      const selector = selectorWith(acceptance);
      const members = selector(homes[WK]!);
      expect(members?.workerExecutor).toEqual({ deliveryPins: DELIVERY_SHA256_PINS, witnessOrigin: ORIGIN });
      expect(typeof members?.transportForHire).toBe("function");
      for (const other of [RE, WE, "absent", "unreadable", "worker-executor, loosely"]) expect(selector(homes[other]!), other).toBeUndefined();
    }
    const home = (name: string) => transportFor(homes[name]!);
    expect(home(WK)).toBeInstanceOf(WorkerExecutorHomeTransport);
    expect(home(WK)).not.toBeInstanceOf(WitnessTransport);
    expect(home(WK)).not.toBeInstanceOf(RequesterExecutorTransport);
    expect(home(RE)).toBeInstanceOf(RequesterExecutorTransport);
    expect(home(WE)).toBeInstanceOf(WitnessTransport);
    expect(home("absent")).toBeInstanceOf(WitnessTransport);
    expect(await home("unreadable").reserve({ profileId: PROFILE, requestId: "r" })).toEqual({ ok: false, reason: MODE_UNREADABLE });
    expect(await home("worker-executor, loosely").reserve({ profileId: PROFILE, requestId: "r" })).toEqual({ ok: false, reason: MODE_UNREADABLE });
    // The worker-executor home's own transport: refused before any quote, nothing started, nothing sent anywhere.
    const own = home(WK);
    expect(own.kind).toBe(WK);
    expect(await own.reserve({ profileId: PROFILE, requestId: "r" })).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(await own.start({} as never, { ownerKey: "k", finalOrder: Buffer.from("{}"), idempotencyKey: "i" })).toEqual({ outcome: "unknown" });
    expect(await own.collect({} as never, { ownerKey: "k" })).toEqual({ earlyReason: "execution_unreachable", detail: "mode_unavailable" });
    expect(witness.counts).toMatchObject({ describes: 0, registers: 0, views: 0, attaches: 0, executions: 0 });
    // One line per refusal: the two unreadable homes, and the worker-executor home's own transport.
    expect(deps.logged).toHaveLength(3);
    expect(deps.logged[2]).toContain("mode_unavailable (this worker-executor task was asked to run without the hire's own transport)");
  });

  it("a worker-executor home whose record was removed is run under no mode", () => {
    world = newWorld();
    const transportFor = transportForHome(toolkitDeps(ORIGIN, world));
    const home = privateDir(path.join(scratch, "removed"));
    writePrivateJson(path.join(home, "hire-input.json"), { version: "subetha-hire-input-v1", executor: { mode: WK, witnessOrigin: ORIGIN } });
    expect(workerExecutorTraces(home)).toBe(true);
    expect(transportFor(home)).not.toBeInstanceOf(WitnessTransport);
    const planned = privateDir(path.join(scratch, "planned"));
    writePrivateJson(path.join(privateDir(path.join(planned, "calls", "1")), "call.json"), { planned: { transport: WK, witnessOrigin: ORIGIN } });
    expect(workerExecutorTraces(planned)).toBe(true);
    expect(transportFor(planned)).not.toBeInstanceOf(WitnessTransport);
    const legacy = privateDir(path.join(scratch, "legacy"));
    expect(workerExecutorTraces(legacy)).toBe(false);
    expect(transportFor(legacy)).toBeInstanceOf(WitnessTransport);
  });
});

describe("the reservation of a worker-executor call: the toolkit's checks before the worker is asked and before any quote", () => {
  /** WR3's factory behind the toolkit's selector, over WR1's worker and witness doubles; the payer is `PAYER`. */
  async function bench(options: { readonly acceptance?: boolean; readonly description: unknown; readonly gate?: { ok: true } | { ok: false; reason: string } }) {
    const clock = newClock();
    const worker = workerDouble(clock);
    const witness = witnessDouble(clock, PAYER, { origin: DOUBLE_ORIGIN });
    witness.description = offeringDescription(DOUBLE_ORIGIN);
    let reads = 0;
    let gates = 0;
    const logged: string[] = [];
    const selector = workerExecutorFor({
      config: { witnessOrigin: DOUBLE_ORIGIN, payerAddress: PAYER, ...(options.acceptance === true ? { acceptance: true as const } : {}) },
      mode: { witness: witness.access, signText: async () => "0x", payerAddress: PAYER, deliveryPins: DELIVERY_SHA256_PINS, now: clock.now },
      spendGate: async () => ((gates += 1), options.gate ?? { ok: true }),
      log: (line) => void logged.push(line),
      fetch: (async () => ((reads += 1), new Response(JSON.stringify(options.description), { status: 200 }))) as typeof fetch,
    });
    const home = privateDir(mkdtempSync(path.join(scratch, "wk-home-")));
    writeHomeModeOnce(home, WK);
    const members = selector(home)!;
    const transport = members.transportForHire!({ home, taskId: "task-we-1", worker: { address: worker.address, port: worker.port } });
    return { worker, witness, transport, logged, counts: () => ({ reads, gates }) };
  }
  const reserve = (transport: { reserve: (input: { profileId: string; requestId: string; worker?: { seq: number } }) => Promise<unknown> }) => transport.reserve({ profileId: PROFILE, requestId: "r-1", worker: { seq: 1 } });

  it("the description withdrawn between hire and call: mode_unavailable from reserve, nothing asked of the worker or the witness's grant routes", async () => {
    for (const description of [described(DOUBLE_ORIGIN, { modes: [WE, RE] }), described(DOUBLE_ORIGIN, { restrictedModes: [RE], payers: [PAYER] }), described(DOUBLE_ORIGIN, { restrictedModes: [WK], payers: [OTHER_PAYER] }), { ...described(DOUBLE_ORIGIN), modes: "x" }]) {
      const b = await bench({ acceptance: true, description });
      expect(await reserve(b.transport)).toEqual({ ok: false, reason: "mode_unavailable" });
      expect(b.worker.counts).toEqual({ reserve: 0, execute: 0, state: 0, asked: 0 });
      expect(b.witness.counts).toMatchObject({ describes: 0, registers: 0, views: 0 });
      expect(b.counts()).toEqual({ reads: 1, gates: 1 });
      expect(b.logged).toHaveLength(1);
      expect(b.logged[0]).toContain("This task stays in worker-executor mode");
    }
  });

  it("restricted acceptance without --acceptance in the configuration: refused the same way, even for a listed payer", async () => {
    const b = await bench({ acceptance: false, description: described(DOUBLE_ORIGIN, { restrictedModes: [WK], payers: [PAYER] }) });
    expect(await reserve(b.transport)).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(b.worker.counts.asked).toBe(0);
    expect(b.logged[0]).toContain(MODE_DETAIL_TEXT.worker_executor_restricted_acceptance_not_selected);
  });

  it("the spend gate first: its refusal is the reservation's, and nothing else is read or asked", async () => {
    const b = await bench({ acceptance: true, description: described(DOUBLE_ORIGIN, { modes: [WE, WK] }), gate: { ok: false, reason: "witness_description_unavailable" } });
    expect(await reserve(b.transport)).toEqual({ ok: false, reason: "witness_description_unavailable" });
    expect(b.counts()).toEqual({ reads: 0, gates: 1 });
    expect(b.worker.counts.asked).toBe(0);
  });

  it("offered to this configuration: the reservation is WR3's transport's own, and the worker is asked once", async () => {
    for (const [acceptance, description] of [
      [false, described(DOUBLE_ORIGIN, { modes: [WE, WK] })],
      [true, described(DOUBLE_ORIGIN, { restrictedModes: [WK], payers: [OTHER_PAYER, PAYER] })],
    ] as const) {
      const b = await bench({ acceptance, description });
      expect(b.transport.kind).toBe(WK);
      expect(b.transport.witnessOrigin).toBe(DOUBLE_ORIGIN);
      expect(await reserve(b.transport)).toMatchObject({ ok: true });
      expect(b.worker.counts.reserve).toBe(1);
      // WR3's transport read the witness's description itself, after the toolkit's own read.
      expect(b.witness.counts.describes).toBe(1);
      expect(b.counts()).toEqual({ reads: 1, gates: 1 });
      expect(b.logged).toEqual([]);
    }
  });

  it("the factory's transport is WR3's transport, wrapped: never a witness or requester-executor transport", async () => {
    const b = await bench({ acceptance: true, description: described(DOUBLE_ORIGIN, { modes: [WE, WK] }) });
    expect(b.transport).not.toBeInstanceOf(WitnessTransport);
    expect(b.transport).not.toBeInstanceOf(RequesterExecutorTransport);
    expect(b.transport).not.toBeInstanceOf(WorkerExecutorTransport);
    expect(b.transport.kind).toBe(WK);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The requester core in this mode: what hire_worker refuses before anything is resolved or committed
// ---------------------------------------------------------------------------------------------------------------

describe("the requester core of a worker-executor configuration", () => {
  const PROVIDER: Provider = { id: "eth-price", description: "Reference ETH price in USDC", method: "GET", host: TARGET.host, path: TARGET.path, profileId: PROFILE, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
  const TERMS = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "12000", maxCalls: 1, expiresInMinutes: 15 };
  const NAME = "research.subetha-agents.eth";

  function coreOf(mode: TaskExecutionMode, extra: Partial<CoreDeps> = {}) {
    world = newWorld();
    const w = world;
    const baseDir = path.join(w.root, "tasks");
    const opened = HireBudget.open(baseDir);
    if (!opened.ok) throw new Error("budget");
    const seen = { resolves: 0, runs: [] as string[] };
    const snapshot = { kind: "ens", ensName: NAME, chainId: 11155111, address: OTHER_PAYER, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "a worker", endpoints: { mcp: "https://research.example/mcp" }, pinnedAddress: "203.0.113.5" } as unknown as EnsWorker;
    const seam: EnsHireSeam = {
      resolve: async () => ((seen.resolves += 1), { ok: true, worker: snapshot }),
      run: async (run) => (seen.runs.push(run.home), { ok: false, reason: "mode_unavailable" }),
    };
    let clock = 1_000_000;
    const core = new RequesterCore({
      router: w.router,
      lab: w.lab,
      providers: [PROVIDER],
      limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
      budget: opened.budget,
      baseDir,
      inbound: { network: "eip155:84532", asset: USDC },
      trust: "lab-fixture-ca",
      startWorker: () => {
        throw new Error("no local worker");
      },
      secrets: [],
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      modeFor: () => mode,
      hireEns: seam,
      childNames: ["worker-01.research.subetha-agents.eth"],
      ...extra,
    });
    return { core, seen, budget: opened.budget, baseDir };
  }

  it("records the configured mode in the new task's home; a home of an earlier configuration keeps its own", async () => {
    for (const mode of [WK, RE, WE] as const) {
      const { core, baseDir } = coreOf(mode);
      const mandateId = String((core.createMandate(TERMS) as { value: Record<string, unknown> }).value["mandateId"]);
      const hired = await core.hireEns({ mandateId, task: "Report the ETH price.", name: NAME });
      if (!hired.ok) throw new Error(hired.error);
      const taskId = String(hired.value["taskId"]);
      expect(readFileSync(path.join(baseDir, taskId, "requester-home", TASK_MODE_FILE), "utf8")).toBe(recordText(mode));
      expect(readHomeMode(path.join(baseDir, taskId, "requester-home"))).toEqual({ state: "recorded", mode });
      await core.shutdown();
      await world!.cleanup();
      world = undefined;
    }
  });

  it("the delegated option and a local worker are refused before anything is resolved, committed or written", async () => {
    const { core, seen, budget, baseDir } = coreOf(WK);
    const mandateId = String((core.createMandate(TERMS) as { value: Record<string, unknown> }).value["mandateId"]);
    const delegated = await core.hireEns({ mandateId, task: "Report the ETH price.", name: NAME, delegated: { maxChildren: 1, childNames: ["worker-01.research.subetha-agents.eth"] } });
    expect(delegated).toMatchObject({ ok: false, error: "hire_not_allowed" });
    const local = core.hire({ mandateId, task: "Report the ETH price.", worker: "scripted" });
    expect(local).toMatchObject({ ok: false, error: "mode_unavailable" });
    expect(seen.resolves).toBe(0);
    expect(budget.committed).toBe(0n);
    expect(existsSync(baseDir) ? (await import("node:fs")).readdirSync(baseDir).filter((name) => name.startsWith("task-")) : []).toEqual([]);
    await core.shutdown();
  });

  it("hire_worker: mode_unavailable with the available modes, before the name is resolved or anything committed, when the witness does not offer the mode", async () => {
    let checks = 0;
    const { core, seen, budget } = coreOf(WK, {
      modeAvailability: {
        check: async () => ((checks += 1), { ok: false, detail: `Worker-executor mode is not available (${MODE_DETAIL_TEXT.worker_executor_not_offered}). ${modesAvailableText(modesOf(described(ORIGIN, { modes: [WE, RE] })), { acceptance: false, payer: PAYER })}` }),
        note: () => "note",
      },
    });
    const mandateId = String((core.createMandate(TERMS) as { value: Record<string, unknown> }).value["mandateId"]);
    const refused = await core.hireEns({ mandateId, task: "Report the ETH price.", name: NAME });
    expect(refused).toMatchObject({ ok: false, error: "mode_unavailable" });
    if (refused.ok) throw new Error("not refused");
    expect(refused.detail).toContain("Modes the witness offers to this configuration now: requester-executor, witness-executor.");
    expect(refused.detail).toContain("nothing is run in another mode");
    expect(checks).toBe(1);
    expect(seen.resolves).toBe(0);
    expect(budget.committed).toBe(0n);
    await core.shutdown();
  });

  it("a task of this mode that ended mode_unavailable says so, and how to go on; a task of another mode does not get the note", async () => {
    for (const mode of [WK, RE] as const) {
      const { core } = coreOf(mode, { modeAvailability: { check: async () => ({ ok: true }), note: () => "the availability note" } });
      const mandateId = String((core.createMandate(TERMS) as { value: Record<string, unknown> }).value["mandateId"]);
      const hired = await core.hireEns({ mandateId, task: "Report the ETH price.", name: NAME });
      if (!hired.ok) throw new Error(hired.error);
      const status = await core.waitStatus(String(hired.value["taskId"]), 5);
      expect(status).toMatchObject({ ok: true, value: { state: "failed", failure: "mode_unavailable" } });
      if (!status.ok) throw new Error("status");
      expect(status.value["modeNote"]).toBe(mode === WK ? "the availability note" : undefined);
      await core.shutdown();
      await world!.cleanup();
      world = undefined;
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through `prepareRequester` and the real core: the availability read for a new hire is fresh, and a mode named in
// `hire_worker`'s input (design 12)
// ---------------------------------------------------------------------------------------------------------------

describe("a new hire's mode is decided on the description read now, through prepareRequester and the real core", () => {
  const supported = platformRefusal() === undefined;
  const NAME = "research.subetha-agents.eth";
  const TERMS = { allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "12000", maxCalls: 1, expiresInMinutes: 15 };

  /** A toolkit started from a configuration in `mode`, against a scripted description; counters outside the code. */
  async function toolkit(mode: TaskExecutionMode, acceptance: boolean) {
    world = newWorld();
    const w = world;
    const state = { body: described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [w.payer] }) as unknown, down: false, reads: 0, resolutions: 0 };
    const fetchDescription = (async () => {
      state.reads += 1;
      if (state.down) throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify(state.body), { status: 200 });
    }) as typeof fetch;
    const dataDir = privateDir(path.join(scratch, `data-${mode}`));
    const deliveryBin = standInDelivery();
    const config: PocConfig = {
      version: CONFIG_VERSION,
      witnessOrigin: ORIGIN,
      routerUrl: ORIGIN,
      fundingKeyFile: existsSync(path.join(scratch, "fkey")) ? path.join(scratch, "fkey") : file("fkey", w.fundingKey),
      payerAddress: w.payer,
      routerAccessFile: existsSync(path.join(scratch, "faccess")) ? path.join(scratch, "faccess") : file("faccess", JSON.stringify(ACCESS)),
      deliveryBin,
      deliverySha256: await sha256File(deliveryBin),
      deliverySource: "own",
      srsFile: existsSync(path.join(scratch, "srs.dat")) ? path.join(scratch, "srs.dat") : file("srs.dat", "srs", 0o644),
      witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "catalogue-1", seenAtMs: 1 },
      executionMode: mode,
      ...(acceptance ? { acceptance: true as const } : {}),
    };
    writePrivateJson(configFile(dataDir), config);
    const snapshot = { ensName: NAME, chainId: 11155111 as const, address: OTHER_PAYER, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "a worker", endpoints: { mcp: "https://research.example/mcp" } };
    const prepared = await prepareRequester(dataDir, { PATH: process.env["PATH"] }, (reason) => {
      throw new Error(`refused to start: ${reason}`);
    }, {
      fetch: fetchDescription,
      ports: {
        router: w.router,
        lab: w.lab,
        // The resolution is counted; the endpoint is pinned to a closed loopback port, so a hire that does start ends at once.
        ens: { resolve: async () => ((state.resolutions += 1), { ok: true, snapshot }), connection: { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port: 9 } } },
      },
    });
    const baseDir = path.join(dataDir, "tasks");
    const opened = HireBudget.open(baseDir);
    if (!opened.ok) throw new Error("budget");
    const core = new RequesterCore({ ...prepared.deps, budget: opened.budget, baseDir });
    const server = toolkitServerFor(gatedCore(core, prepared.newWork), TOOLKIT_VERSION, prepared.resolve === undefined ? {} : { resolve: prepared.resolve });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "wt1", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const reply = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
      const text = reply.content[0]!.text;
      // An input the tool's schema refuses is answered with the SDK's own error text, not JSON.
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        body = { schemaError: text };
      }
      return { isError: reply.isError === true, body };
    };
    const stop = async (): Promise<void> => {
      await core.shutdown();
      await client.close();
      await server.close();
    };
    return { w, state, core, budget: opened.budget, baseDir, client, call, stop };
  }
  const tasksIn = (baseDir: string): string[] => (existsSync(baseDir) ? readdirSync(baseDir).filter((name) => name.startsWith("task-")) : []);

  it.skipIf(!supported)("the mode withdrawn, the payer removed, or the description unreadable right after a good read: hire_worker is refused mode_unavailable with nothing resolved or committed", async () => {
    const t = await toolkit(WK, true);
    try {
      const mandateId = String((await t.call("create_mandate", TERMS)).body["mandateId"]);
      const changes: [string, () => void][] = [
        ["withdrawn", () => void (t.state.body = described(ORIGIN, { modes: [WE, RE] }))],
        ["payer removed", () => void (t.state.body = described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [OTHER_PAYER] }))],
        ["another Router recipient", () => void (t.state.body = { ...described(ORIGIN, { restrictedModes: [WK], payers: [t.w.payer] }), routerRecipient: OTHER_PAYER })],
        ["unreadable", () => void (t.state.down = true)],
      ];
      for (const [name, change] of changes) {
        t.state.down = false;
        t.state.body = described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [t.w.payer] });
        change();
        const reads = t.state.reads;
        // At once: the gate's copy of the description (good, under 30 s old) is NOT what decides.
        const refused = await t.call("hire_worker", { mandateId, task: "Report the ETH price.", worker: { kind: "ens", name: NAME } });
        expect(refused.isError, name).toBe(true);
        expect(refused.body["error"], name).toBe("mode_unavailable");
        expect(String(refused.body["detail"]), name).toContain("nothing is run in another mode");
        expect(t.state.reads, name).toBe(reads + 1);
        expect(t.state.resolutions, name).toBe(0);
        expect(t.budget.committed, name).toBe(0n);
        expect(tasksIn(t.baseDir), name).toEqual([]);
      }
      // Offered again: the hire is taken (resolved, committed, created in this mode).
      t.state.down = false;
      t.state.body = described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [t.w.payer] });
      const taken = await t.call("hire_worker", { mandateId, task: "Report the ETH price.", worker: { kind: "ens", name: NAME } });
      expect(taken.isError).toBe(false);
      expect(t.state.resolutions).toBe(1);
      expect(t.budget.committed).toBe(12_000n);
      expect(readFileSync(path.join(t.baseDir, String(taken.body["taskId"]), "requester-home", TASK_MODE_FILE), "utf8")).toBe(recordText(WK));
    } finally {
      await t.stop();
    }
  });

  it.skipIf(!supported)("hire_worker's mode: absent is the configured mode; requester-executor named for one hire when offered now; anything else refused before anything is resolved or committed", async () => {
    const t = await toolkit(WK, true);
    try {
      const tools = await t.client.listTools();
      const hire = tools.tools.find((tool) => tool.name === "hire_worker")!;
      expect((hire.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties["mode"]?.enum).toEqual([RE, WE, WK]);
      expect(hire.description).toContain("requester-executor (on this requester's machine), witness-executor (on SubEtha's executor) or worker-executor (on the hired worker's own host)");
      expect(hire.description).not.toContain("run on SubEtha's witness");
      expect(hire.description!.toLowerCase()).not.toContain("delegat");
      const mandate = async () => String((await t.call("create_mandate", TERMS)).body["mandateId"]);
      const hireWith = async (mode?: string) => t.call("hire_worker", { mandateId: await mandate(), task: "Report the ETH price.", worker: { kind: "ens", name: NAME }, ...(mode === undefined ? {} : { mode }) });
      // Refused, with nothing resolved or committed: the two modes that need setup's acknowledgement; requester-executor
      // while it is not offered to this configuration; a value that is no mode.
      for (const [mode, body] of [
        [WE, described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [t.w.payer] })],
        [RE, described(ORIGIN, { restrictedModes: [WK], payers: [t.w.payer] })],
        [RE, described(ORIGIN, { restrictedModes: [RE, WK], payers: [OTHER_PAYER] })],
      ] as const) {
        t.state.body = body;
        const refused = await hireWith(mode);
        expect(refused, mode).toMatchObject({ isError: true, body: { error: "mode_not_allowed" } });
        expect(String(refused.body["detail"])).toContain("the hire is not run in any other mode");
      }
      expect((await hireWith("local")).isError).toBe(true);
      expect(t.state.resolutions).toBe(0);
      expect(t.budget.committed).toBe(0n);
      expect(tasksIn(t.baseDir)).toEqual([]);
      // Requester-executor offered now: named for this hire, it is this hire's mode (recorded in its home).
      t.state.body = described(ORIGIN, { modes: [WE, RE], restrictedModes: [WK], payers: [t.w.payer] });
      const named = await hireWith(RE);
      expect(named.isError).toBe(false);
      expect(readFileSync(path.join(t.baseDir, String(named.body["taskId"]), "requester-home", TASK_MODE_FILE), "utf8")).toBe(recordText(RE));
      await t.core.waitStatus(String(named.body["taskId"]), 5);
      // Absent, or the configured mode named: the configured mode.
      for (const mode of [undefined, WK]) {
        const taken = await hireWith(mode);
        expect(taken.isError, String(mode)).toBe(false);
        expect(readFileSync(path.join(t.baseDir, String(taken.body["taskId"]), "requester-home", TASK_MODE_FILE), "utf8")).toBe(recordText(WK));
        await t.core.waitStatus(String(taken.body["taskId"]), 5);
      }
      expect(t.state.resolutions).toBe(3);
    } finally {
      await t.stop();
    }
  });

  it("the core without a mode-choice dependency allows no other mode, and a requester without modes allows none", async () => {
    world = newWorld();
    const w = world;
    for (const modeFor of [() => RE as TaskExecutionMode, undefined]) {
      const baseDir = path.join(w.root, `tasks-${modeFor === undefined ? "none" : "re"}`);
      const opened = HireBudget.open(baseDir);
      if (!opened.ok) throw new Error("budget");
      let resolutions = 0;
      const core = new RequesterCore({
        router: w.router, lab: w.lab, budget: opened.budget, baseDir, inbound: { network: "eip155:84532", asset: USDC }, trust: "lab-fixture-ca", secrets: [],
        providers: [{ id: "eth-price", description: "ETH", method: "GET", host: TARGET.host, path: TARGET.path, profileId: PROFILE, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }],
        limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
        startWorker: () => {
          throw new Error("no local worker");
        },
        hireEns: { resolve: async () => ((resolutions += 1), { ok: false, reason: "ens_unreachable" }), run: async () => ({ ok: false, reason: "x" }) },
        ...(modeFor === undefined ? {} : { modeFor }),
      });
      const mandateId = String((core.createMandate(TERMS) as { value: Record<string, unknown> }).value["mandateId"]);
      expect(await core.hireEns({ mandateId, task: "t", name: NAME, mode: WK })).toMatchObject({ ok: false, error: "mode_not_allowed" });
      expect(await core.hireEns({ mandateId, task: "t", name: NAME, mode: "nonsense" as TaskExecutionMode })).toMatchObject({ ok: false, error: "bad_mode" });
      expect(resolutions).toBe(0);
      expect(opened.budget.committed).toBe(0n);
      await core.shutdown();
    }
  });
});

describe("child-runner's own reader", () => {
  it("is not widened by this task (its file is outside WT1's files): it still writes and reads only the two earlier modes", () => {
    const home = privateDir(path.join(scratch, "child-runner"));
    expect(writeTaskModeOnce(home, RE)).toEqual({ state: "recorded", mode: RE });
  });
});

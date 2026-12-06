/**
 * C3: the toolkit selects the execution mode and never falls back to the other one.
 *
 * RT-25 (no downgrade: setup and run time), RT-10 (refused before any quote, or before the attach), RT-12 (the mode is
 * inherited by a sub-worker's home), RT-13 (toolkit part: the description is still read by the 0.1.2 reader, and a
 * requester-executor home sends everything to the configured origin only), RT-28 (toolkit part: the pre-quote
 * decision for every cell of design 7's matrix), and the per-task record `mode.json` (E-9).
 *
 * Doubles only, on loopback: a witness double that serves the description and counts everything else it is asked,
 * the scripted front double and the fake executor of C1, the Router and lab doubles. Quotes, signatures, purchases,
 * `POST /v1/executions`, execution slots and upgrade requests are counted outside the code under test.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { privateKeyToAccount } from "viem/accounts";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { RequesterCore, type CoreDeps, type ExecutionMode, type Provider } from "../../agents/requester-mcp/src/core.js";
import { childHomeOf, TreeCorruptError } from "../../agents/requester/src/budget-tree.js";
import { readTaskMode, TASK_MODE_FILE, TASK_MODE_VERSION, writeTaskModeOnce } from "../../agents/requester/src/child-runner.js";
import { hireWorker, readHire } from "../../agents/requester/src/hire.js";
import { loadCall, planCall } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { readExecution, type RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, PROVE_LOCK_FILE, RequesterExecutorTransport, resumeSession, SESSION_LOCK_FILE } from "../../agents/requester/src/transport-requester-executor.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { canonicalFinalOrder, childTaskIdOf, hireActionSha256, isChecksumAddress, isWitnessOrigin, parseMandate,SESSION_PATH_PREFIX, SESSION_UPGRADE_TOKEN, sessionRequestText } from "../../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { startGated } from "../../packages/runtime/src/gated-exec.js";
import { parseArgs, setupSelection, main, USAGE } from "../../packages/toolkit/src/cli.js";
import { CONFIG_VERSION, configFile, executionModeOf, parseConfig, readConfig, type PocConfig } from "../../packages/toolkit/src/config.js";
import { platformRefusal, sha256File } from "../../packages/toolkit/src/delivery.js";
import { DESCRIPTION_FRESH_MS, DESCRIPTION_RETRY_MAX_MS, DESCRIPTION_RETRY_MIN_MS, gatedCore, NEW_WORK_REFUSED, newWorkRefusal, prepareRequester } from "../../packages/toolkit/src/mcp.js";
import { MODE_DETAIL_TEXT, MODE_UNREADABLE, modeDecision, modeUnavailableLine, requesterExecutorTraces, transportForHome, type ModeDeps } from "../../packages/toolkit/src/mode.js";
import { answer } from "../../packages/toolkit/src/serve.js";
import { ACCEPTANCE_REFUSAL, EXECUTOR_PLAINTEXT_NOTICE, MODE_STOP, setup, WITNESS_EXECUTOR_HINT, type ModeSelection } from "../../packages/toolkit/src/setup.js";
import { fetchWitnessDescription, parseModeAdvertisement, parseWitnessDescription, providersOfCatalogue, WITNESS_DESCRIPTION_VERSION } from "../../packages/toolkit/src/witness-client.js";
import { API, CHILD_NAME, DelegatingWorker, DoublePorts, hireActionOf, newDelegatedWorld, ROOT_NAME, runRoot, type DelegatedWorld } from "../integration/delegated-helpers.js";
import { CANARY } from "../fakes.js";
import { mandateDoc, PAY_TO, USDC } from "../helpers.js";
import { startFrontDouble, type FrontDouble } from "./front-double.js";
import { newWorld, TARGET, type World } from "./world.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const FAKE_EXECUTOR = fileURLToPath(new URL("./fake-executor.mjs", import.meta.url));
const RE: ExecutionMode = "requester-executor";
const WE: ExecutionMode = "witness-executor";

// Throwaway keys of this test file only.
const KEY = `0x${"5d".repeat(32)}`;
const PAYER = privateKeyToAccount(KEY as `0x${string}`).address;
const OTHER_PAYER = privateKeyToAccount(`0x${"6e".repeat(32)}`).address;
const RECIPIENT = privateKeyToAccount(`0x${"11".repeat(32)}`).address;
const ORIGIN = "https://witness.example";
const ACCESS = { principalId: "witness-judge", token: "witness-token" };

// ---------------------------------------------------------------------------------------------------------------
// The witness description, written here from design 7's schema (not taken from the witness's code)
// ---------------------------------------------------------------------------------------------------------------

type Stage = "0" | "restricted" | "1";
const RESTRICTED_PROFILE = "priv-r-zusdc-get";
const ORDINARY_PROFILE = "eth-proxy";
const ENTRY = { id: "eth-snapshot", description: "ETH market snapshot", host: "api.example.com", path: "/v1/eth", profileId: ORDINARY_PROFILE, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
/** An entry whose zUSDC inbound profile is marked restricted (design 14.4). */
const MARKED_ENTRY = { ...ENTRY, id: "sol-snapshot", path: "/v1/sol", inbound: [{ asset: "zusdc", network: "eip155:84532", assetAddress: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", rail: "subetha-exact", profileId: RESTRICTED_PROFILE, restricted: true }] };
const LIMITS = {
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
const DISCLOSURES = {
  plaintext: "The executor on the witness host sees the provider's response in plaintext while it runs the session and the proof.",
  requesterExecutor: "In requester-executor mode the requester runs the TLS client and the proof on its own machine, and the executor on the witness host is not used.",
  sessionOnce: "A purchase's Verifier accepts one session. A dropped or interrupted session is not repeated; the call is then not verified and nothing is refunded.",
};

/** `GET /v1/witness` at a stage: `modes` always; `modesRestricted` and `restricted` together, exactly when a restriction applies. */
function described(origin: string, stage: Stage, options: { readonly payers?: readonly string[]; readonly restrictedProfile?: boolean } = {}): Record<string, unknown> {
  const restrictedModes = stage === "restricted" ? [RE] : [];
  const profiles = options.restrictedProfile === true ? [RESTRICTED_PROFILE] : [];
  const restriction = restrictedModes.length > 0 || profiles.length > 0;
  return {
    version: WITNESS_DESCRIPTION_VERSION,
    origin,
    routerRecipient: RECIPIENT,
    executorVersion: "delivery fb330265",
    admission: "on",
    catalogue: { version: "catalogue-1", profiles: [ENTRY, ...(options.restrictedProfile === true ? [MARKED_ENTRY] : [])] },
    modes: [WE, ...(stage === "1" ? [RE] : [])],
    ...(restriction ? { modesRestricted: [...restrictedModes], restricted: { modes: [...restrictedModes], profiles, payers: [...(options.payers ?? [])] } } : {}),
    verifierSessions: LIMITS,
    disclosures: DISCLOSURES,
  };
}
const without = (body: Record<string, unknown>, ...keys: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(body).filter(([key]) => !keys.includes(key)));

/** Descriptions under which requester-executor is NOT generally available (RT-25's list), by name. */
const UNAVAILABLE: readonly { readonly name: string; readonly body: (origin: string) => unknown; readonly detail: keyof typeof MODE_DETAIL_TEXT }[] = [
  { name: "modes omitted", body: (origin) => without(described(origin, "1"), "modes"), detail: "modes_omitted" },
  { name: "modes malformed: a string", body: (origin) => ({ ...described(origin, "1"), modes: "requester-executor" }), detail: "modes_malformed" },
  { name: "modes malformed: unknown values only", body: (origin) => ({ ...described(origin, "1"), modes: ["executor-on-the-moon"] }), detail: "modes_malformed" },
  { name: "withdrawn (the mode is no longer in modes)", body: (origin) => described(origin, "0"), detail: "mode_not_offered" },
  { name: "restricted only", body: (origin) => described(origin, "restricted", { payers: [OTHER_PAYER] }), detail: "mode_restricted_acceptance_not_selected" },
];

/**
 * The reader of the toolkit released before this increment (0.1.2), copied as it was: named fields only.
 * (packages/toolkit/src/witness-client.ts at 0.1.2, `parseWitnessDescription`.)
 */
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

// ---------------------------------------------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------------------------------------------

/** A loopback witness: serves the description as scripted and counts whatever else it is asked. */
interface WitnessDouble {
  readonly origin: string;
  /** The description to serve, or how to fail. */
  body: unknown;
  answer: "json" | "http_500" | "garbage" | "drop";
  readonly counts: { describe: number; executions: number; slots: number; upgrades: number; other: number };
  readonly requests: string[];
  close(): Promise<void>;
}
async function startWitnessDouble(): Promise<WitnessDouble> {
  const double: WitnessDouble = { origin: "", body: undefined, answer: "json", counts: { describe: 0, executions: 0, slots: 0, upgrades: 0, other: 0 }, requests: [], close: async () => undefined };
  const server: Server = createServer((request, response) => {
    double.requests.push(`${request.method} ${request.url}`);
    const send = (status: number, text: string): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(text);
    };
    request.resume();
    if (request.method === "GET" && request.url === "/v1/witness") {
      double.counts.describe += 1;
      if (double.answer === "drop") return void request.socket.destroy();
      if (double.answer === "http_500") return send(500, "{}");
      if (double.answer === "garbage") return send(200, "{ not json");
      return send(200, JSON.stringify(double.body));
    }
    if (request.method === "POST" && request.url === "/v1/executions") {
      double.counts.executions += 1;
      return send(503, JSON.stringify({ error: "admission_off" }));
    }
    if (request.method === "POST" && request.url === "/v1/execution-slots") {
      double.counts.slots += 1;
      return send(200, JSON.stringify({ slotId: `slot-${String(double.counts.slots).padStart(12, "0")}`, expiresAtMs: Date.now() + 120_000 }));
    }
    double.counts.other += 1;
    send(404, JSON.stringify({ message: "no route" }));
  });
  server.on("upgrade", (request, socket) => {
    double.requests.push(`UPGRADE ${request.url}`);
    double.counts.upgrades += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  (double as { origin: string }).origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  double.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return double;
}

let scratch: string;
let world: World | undefined;
let witness: WitnessDouble | undefined;
let front: FrontDouble | undefined;
const groups: number[] = [];
beforeEach(() => {
  scratch = mkdtempSync(path.join(os.tmpdir(), "poc-c3-"));
});
afterEach(async () => {
  // Nothing a test started may outlive it.
  for (const pgid of groups.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await witness?.close();
  await front?.close();
  await world?.cleanup();
  witness = front = world = undefined;
  rmSync(scratch, { recursive: true, force: true });
});

function file(name: string, content: string, mode = 0o600): string {
  const target = path.join(scratch, name);
  writeFileSync(target, content);
  chmodSync(target, mode);
  return target;
}
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** A stand-in for the delivery binary: answers `capabilities`; everything else is the fake executor of C1. */
function standInDelivery(name = "delivery", marker?: string): string {
  return file(name, `#!/bin/sh\n${marker === undefined ? "" : `touch "${marker}"\n`}if [ "$1" = capabilities ]; then echo '{"tls_modes":["proxy"]}'; exit 0; fi\nexec "${process.execPath}" "${FAKE_EXECUTOR}" "$@"\n`, 0o755);
}

// ---------------------------------------------------------------------------------------------------------------
// The description parser (RT-13, toolkit part; B2's carry-over)
// ---------------------------------------------------------------------------------------------------------------

describe("the witness description: modes, restricted membership, session limits", () => {
  it("reads every stage: `modes` always, `modesRestricted` only together with `restricted`", () => {
    const read = (body: unknown) => {
      const parsed = parseWitnessDescription(JSON.parse(JSON.stringify(body)) as unknown, ORIGIN);
      if (!parsed.ok) throw new Error(parsed.reason);
      return parsed.value.executionModes;
    };
    expect(read(described(ORIGIN, "0"))).toEqual({ ok: true, modes: [WE], verifierSessions: LIMITS });
    expect(read(described(ORIGIN, "1"))).toEqual({ ok: true, modes: [WE, RE], verifierSessions: LIMITS });
    expect(read(described(ORIGIN, "restricted", { payers: [PAYER] }))).toEqual({ ok: true, modes: [WE], restricted: { modes: [RE], profiles: [], payers: [PAYER] }, verifierSessions: LIMITS });
    // An empty allow-list is a valid statement: nobody is admitted.
    expect(read(described(ORIGIN, "restricted"))).toMatchObject({ ok: true, restricted: { modes: [RE], profiles: [], payers: [] } });
    // A restricted profile is published at every stage, stage 0 included, with an empty `modes` list of its own.
    expect(read(described(ORIGIN, "0", { payers: [PAYER], restrictedProfile: true }))).toEqual({ ok: true, modes: [WE], restricted: { modes: [], profiles: [RESTRICTED_PROFILE], payers: [PAYER] }, verifierSessions: LIMITS });
    expect(read(described(ORIGIN, "1", { payers: [PAYER], restrictedProfile: true }))).toMatchObject({ ok: true, modes: [WE, RE], restricted: { modes: [], profiles: [RESTRICTED_PROFILE] } });
    // The limits are optional while the mode is not offered at all (a witness older than the Verifier front).
    expect(read(without(described(ORIGIN, "0"), "verifierSessions"))).toEqual({ ok: true, modes: [WE] });
  });

  it("a statement that is omitted, malformed or disagrees with itself makes the capability unavailable, not the description unreadable", () => {
    const base = described(ORIGIN, "restricted", { payers: [PAYER], restrictedProfile: true });
    const restricted = base["restricted"] as Record<string, unknown>;
    const cases: [string, unknown, string][] = [
      ["modes omitted", without(described(ORIGIN, "1"), "modes"), "modes_omitted"],
      ["modes a string", { ...described(ORIGIN, "1"), modes: RE }, "modes_malformed"],
      ["modes with unknown values only", { ...described(ORIGIN, "1"), modes: ["x"] }, "modes_malformed"],
      ["modes with an unknown value beside the known ones", { ...described(ORIGIN, "1"), modes: [WE, RE, "x"] }, "modes_malformed"],
      ["modes repeated", { ...described(ORIGIN, "1"), modes: [RE, RE] }, "modes_malformed"],
      ["modes null", { ...described(ORIGIN, "1"), modes: null }, "modes_malformed"],
      ["modesRestricted without restricted", without(base, "restricted"), "restricted_malformed"],
      ["restricted without modesRestricted", without(base, "modesRestricted"), "restricted_malformed"],
      ["modesRestricted differs from restricted.modes", { ...base, modesRestricted: [] }, "restricted_malformed"],
      ["a restriction named without restricted.payers", { ...base, restricted: without(restricted, "payers") }, "restricted_malformed"],
      ["a payer that is not an EIP-55 address", { ...base, restricted: { ...restricted, payers: [PAYER.toLowerCase()] } }, "restricted_malformed"],
      ["a payer listed twice", { ...base, restricted: { ...restricted, payers: [PAYER, PAYER] } }, "restricted_malformed"],
      ["restricted.modes naming another mode", { ...base, modesRestricted: [WE], restricted: { ...restricted, modes: [WE] } }, "restricted_malformed"],
      ["restricted published although nothing is restricted", { ...described(ORIGIN, "1"), modesRestricted: [], restricted: { modes: [], profiles: [], payers: [PAYER] } }, "restricted_malformed"],
      ["a mode both generally available and restricted", { ...described(ORIGIN, "1"), modesRestricted: [RE], restricted: { modes: [RE], profiles: [], payers: [PAYER] } }, "restricted_malformed"],
      ["the catalogue marks a profile that restricted.profiles does not name", { ...base, restricted: { ...restricted, profiles: [] } }, "restricted_malformed"],
      ["restricted.profiles names a profile the catalogue does not mark", { ...described(ORIGIN, "restricted", { payers: [PAYER] }), restricted: { modes: [RE], profiles: [RESTRICTED_PROFILE], payers: [PAYER] } }, "restricted_malformed"],
      ["a catalogue mark with no restricted publication at all", { ...described(ORIGIN, "1"), catalogue: { version: "c", profiles: [ENTRY, MARKED_ENTRY] } }, "restricted_malformed"],
      ["the mode offered without session limits", without(described(ORIGIN, "1"), "verifierSessions"), "verifier_sessions_malformed"],
      ["the mode offered in restricted acceptance without session limits", without(described(ORIGIN, "restricted", { payers: [PAYER] }), "verifierSessions"), "verifier_sessions_malformed"],
      ["session limits for another upgrade token", { ...described(ORIGIN, "1"), verifierSessions: { ...LIMITS, upgrade: "websocket" } }, "verifier_sessions_malformed"],
      ["session limits on another path", { ...described(ORIGIN, "1"), verifierSessions: { ...LIMITS, path: "/v2/sessions/{paymentId}" } }, "verifier_sessions_malformed"],
      ["a limit that is not a positive integer", { ...described(ORIGIN, "1"), verifierSessions: { ...LIMITS, idleMs: 0 } }, "verifier_sessions_malformed"],
      ["a limit group missing a member", { ...described(ORIGIN, "1"), verifierSessions: { ...LIMITS, concurrent: { total: 2, perAddress: 1 } } }, "verifier_sessions_malformed"],
      ["session limits that are not an object", { ...described(ORIGIN, "0"), verifierSessions: "soon" }, "verifier_sessions_malformed"],
    ];
    for (const [name, body, reason] of cases) {
      const parsed = parseWitnessDescription(JSON.parse(JSON.stringify(body)) as unknown, ORIGIN);
      expect(parsed.ok, name).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value.executionModes, name).toEqual({ ok: false, reason });
      // Whatever it says about modes, the rest of the description is read as before (poc mcp still starts).
      expect(parsed.value.routerRecipient).toBe(RECIPIENT);
      // And no home is let through for the mode, listed or not.
      expect(modeDecision({ mode: RE, acceptance: true, payer: PAYER, advertisement: parsed.value.executionModes }), name).toMatchObject({ ok: false, reason: "mode_unavailable", detail: reason });
    }
    expect(parseModeAdvertisement({}, [])).toEqual({ ok: false, reason: "modes_omitted" });
  });

  it("the 0.1.2 reader still reads the description of every stage, with the same named fields (RT-13)", () => {
    for (const body of [described(ORIGIN, "0"), described(ORIGIN, "restricted", { payers: [PAYER] }), described(ORIGIN, "1"), described(ORIGIN, "0", { payers: [PAYER], restrictedProfile: true }), described(ORIGIN, "1", { payers: [PAYER], restrictedProfile: true })]) {
      const wire = JSON.parse(JSON.stringify(body)) as unknown;
      const old = parse012(wire, ORIGIN);
      const current = parseWitnessDescription(wire, ORIGIN);
      if (!old.ok || !current.ok) throw new Error("the description was not read");
      // The old reader sees exactly what it saw before: its named fields, and the catalogue as paid APIs.
      const { executionModes: _modes, ...named } = current.value;
      expect(old.value).toEqual(named);
      expect(Object.keys(old.value["disclosures"] as object).sort()).toEqual(Object.keys(DISCLOSURES).sort());
      const providers = RequesterCore.providersOf((old.value["catalogue"] as { profiles: unknown[] }).profiles);
      expect(providers.ok).toBe(true);
      expect(providersOfCatalogue(current.value, 20_000n)).toMatchObject({ ok: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-28 (toolkit, mode part): design 7's matrix
// ---------------------------------------------------------------------------------------------------------------

/**
 * Design 7's stage matrix, the "Toolkit, before quoting" column, copied row by row. `member`: the configuration has
 * `acceptance: true` AND its own payer is in `restricted.payers`; where a cell says "X and own payer listed, else Y"
 * the entry is `{ member: Y }` (a member proceeds, anyone else gets Y).
 */
type Cell = "proceeds" | "mode_unavailable" | "profile_restricted" | { readonly member: "mode_unavailable" | "profile_restricted" };
const MATRIX: readonly { readonly stage: Stage; readonly profile: "ordinary" | "restricted"; readonly requesterExecutorHome: Cell; readonly witnessExecutorHome: Cell }[] = [
  { stage: "0", profile: "ordinary", requesterExecutorHome: "mode_unavailable", witnessExecutorHome: "proceeds" },
  { stage: "0", profile: "restricted", requesterExecutorHome: "mode_unavailable", witnessExecutorHome: { member: "profile_restricted" } },
  { stage: "restricted", profile: "ordinary", requesterExecutorHome: { member: "mode_unavailable" }, witnessExecutorHome: "proceeds" },
  { stage: "restricted", profile: "restricted", requesterExecutorHome: { member: "mode_unavailable" }, witnessExecutorHome: { member: "profile_restricted" } },
  { stage: "1", profile: "ordinary", requesterExecutorHome: "proceeds", witnessExecutorHome: "proceeds" },
  { stage: "1", profile: "restricted", requesterExecutorHome: { member: "profile_restricted" }, witnessExecutorHome: { member: "profile_restricted" } },
];
const expectedOf = (cell: Cell, member: boolean): string => (typeof cell === "string" ? cell : member ? "proceeds" : cell.member);

describe("restricted membership: the toolkit's decision before quoting (RT-28, toolkit part)", () => {
  it("every cell of design 7's matrix: stage × profile × home × listed × acceptance", () => {
    let cells = 0;
    for (const row of MATRIX) {
      for (const listed of [true, false]) {
        for (const acceptance of [true, false]) {
          // The description of this cell, as the witness publishes it at that stage, read by the real parser.
          const body = described(ORIGIN, row.stage, { payers: listed ? [PAYER, OTHER_PAYER] : [OTHER_PAYER], restrictedProfile: true });
          const parsed = parseWitnessDescription(JSON.parse(JSON.stringify(body)) as unknown, ORIGIN);
          if (!parsed.ok || !parsed.value.executionModes.ok) throw new Error("the cell's description was not read");
          const advertisement = parsed.value.executionModes;
          const profileRestricted = advertisement.restricted!.profiles.includes(row.profile === "restricted" ? RESTRICTED_PROFILE : ORDINARY_PROFILE);
          expect(profileRestricted).toBe(row.profile === "restricted");
          for (const [mode, cell] of [[RE, row.requesterExecutorHome], [WE, row.witnessExecutorHome]] as const) {
            const decision = modeDecision({ mode, acceptance, payer: PAYER, advertisement, profileRestricted });
            const got = decision.ok ? "proceeds" : decision.reason;
            expect(got, `stage ${row.stage}, ${row.profile} profile, ${mode} home, listed ${listed}, acceptance ${acceptance}`).toBe(expectedOf(cell, listed && acceptance));
            cells += 1;
          }
        }
      }
    }
    expect(cells).toBe(6 * 2 * 2 * 2);
  });

  it("the ordinary-profile rows hold when no profile is restricted at all (nothing but the mode is published)", () => {
    for (const row of MATRIX.filter((entry) => entry.profile === "ordinary")) {
      for (const listed of [true, false]) {
        for (const acceptance of [true, false]) {
          const parsed = parseWitnessDescription(described(ORIGIN, row.stage, { payers: listed ? [PAYER] : [] }), ORIGIN);
          if (!parsed.ok) throw new Error(parsed.reason);
          const decision = modeDecision({ mode: RE, acceptance, payer: PAYER, advertisement: parsed.value.executionModes });
          expect(decision.ok ? "proceeds" : decision.reason).toBe(expectedOf(row.requesterExecutorHome, listed && acceptance));
          expect(modeDecision({ mode: WE, acceptance, payer: PAYER, advertisement: parsed.value.executionModes })).toEqual({ ok: true });
        }
      }
    }
  });

  it("a description whose restricted parts disagree is unavailable for both restrictions; an unreadable one too", () => {
    const body = { ...described(ORIGIN, "restricted", { payers: [PAYER], restrictedProfile: true }), modesRestricted: [] };
    const parsed = parseWitnessDescription(body, ORIGIN);
    if (!parsed.ok) throw new Error(parsed.reason);
    for (const advertisement of [parsed.value.executionModes, undefined]) {
      expect(modeDecision({ mode: RE, acceptance: true, payer: PAYER, advertisement })).toMatchObject({ ok: false, reason: "mode_unavailable" });
      expect(modeDecision({ mode: WE, acceptance: true, payer: PAYER, advertisement, profileRestricted: true })).toMatchObject({ ok: false, reason: "profile_restricted" });
      // A witness-executor home on an ordinary profile is not this toolkit's to refuse: it never attaches a session.
      expect(modeDecision({ mode: WE, acceptance: false, payer: PAYER, advertisement })).toEqual({ ok: true });
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Setup (RT-25, setup part; C-1, C-4)
// ---------------------------------------------------------------------------------------------------------------

describe("poc setup: the execution mode", () => {
  const fetchOf = (body: unknown | "unreachable"): typeof fetch =>
    (async () => {
      if (body === "unreachable") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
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
  const run = async (body: unknown | "unreachable", selection: ModeSelection, extra: Partial<Parameters<typeof setup>[0]> = {}) => {
    const lines: string[] = [];
    const done = await setup({ ...inputs(), ...extra, fetch: fetchOf(body), selection, print: (line) => void lines.push(line) });
    return { done, output: lines.join("\n"), stored: existsSync(configFile(dataDir)) ? readFileSync(configFile(dataDir)) : undefined };
  };
  const BOTH_FLAGS: ModeSelection = { mode: WE, acknowledgeExecutorPlaintext: true };

  it("selects requester-executor when the witness offers it, showing both modes, the 2 GiB requirement and the slow-link statement (C-4)", async () => {
    const result = await run(described(ORIGIN, "1"), {});
    expect(result.done).toBe(true);
    const config = readConfig(dataDir)!;
    expect(config.executionMode).toBe(RE);
    expect(config.acceptance).toBeUndefined();
    expect(executionModeOf(config)).toBe(RE);
    expect(result.output).toContain("✓ execution mode: requester-executor");
    // The cost, where the user decides.
    expect(result.output).toContain("Machine requirement: 2 GiB of free memory");
    expect(result.output).toContain("Supported platforms: those with a pinned delivery binary (darwin-arm64, linux-arm64)");
    expect(result.output).toContain("Not recommended on links around 1 Mbit/s or below");
    expect(result.output).toContain("a call can fail after it was paid");
    // Both modes' disclosures: the witness's own, by key, and the notice of the other mode.
    for (const [key, text] of Object.entries(DISCLOSURES)) expect(result.output).toContain(`disclosure (${key}): ${text}`);
    expect(result.output).toContain(EXECUTOR_PLAINTEXT_NOTICE);
    // No key or token is printed.
    expect(result.output).not.toContain(KEY.slice(2));
    expect(result.output).not.toContain(ACCESS.token);
  });

  for (const c of [...UNAVAILABLE, { name: "the description cannot be read", body: () => "unreachable" as const, detail: "description_unreadable" as const }]) {
    it(`${c.name}: setup stops and writes nothing; only the two explicit flags select witness-executor`, async () => {
      const body = c.body(ORIGIN);
      // First setup, non-interactive, no flags: it stops, says why, and no configuration exists.
      const stopped = await run(body, {});
      expect(stopped.done).toBe(false);
      expect(stopped.stored).toBeUndefined();
      expect(stopped.output).toContain("Setup is not complete; nothing was written.");
      if (body !== "unreachable") {
        expect(stopped.output).toContain(`✗ requester-executor mode is not available (${MODE_DETAIL_TEXT[c.detail]}). ${MODE_STOP}`);
        expect(stopped.output).toContain(WITNESS_EXECUTOR_HINT);
      }
      expect(stopped.output).not.toContain("✓ execution mode");
      // Each flag alone is not the acknowledged choice.
      for (const partial of [{ mode: WE }, { acknowledgeExecutorPlaintext: true }, { mode: RE }, { mode: RE, acknowledgeExecutorPlaintext: true }, { acceptance: true }] satisfies ModeSelection[]) {
        const refused = await run(body, partial);
        expect(refused.done, JSON.stringify(partial)).toBe(false);
        expect(refused.stored, JSON.stringify(partial)).toBeUndefined();
      }
      // Both flags: witness-executor, when the description itself can be read.
      const chosen = await run(body, BOTH_FLAGS);
      if (body === "unreachable") {
        expect(chosen.done).toBe(false);
        expect(chosen.stored).toBeUndefined();
      } else {
        expect(chosen.done).toBe(true);
        expect(readConfig(dataDir)).toMatchObject({ executionMode: WE });
        expect(readConfig(dataDir)!.acceptance).toBeUndefined();
        expect(chosen.output).toContain(`✓ execution mode: witness-executor (acknowledged: ${EXECUTOR_PLAINTEXT_NOTICE})`);
      }
    });

    it(`${c.name}: an existing configuration stays byte-identical (the mode was offered at the first setup)`, async () => {
      // The first setup, while the mode is generally available.
      expect((await run(described(ORIGIN, "1"), {})).done).toBe(true);
      const before = readFileSync(configFile(dataDir));
      expect(parseConfig(JSON.parse(before.toString("utf8")))).toMatchObject({ executionMode: RE });
      // The second setup meets the changed description: every attempt that is not the acknowledged choice stops.
      for (const selection of [{}, { mode: WE }, { acknowledgeExecutorPlaintext: true }, { mode: RE }, { acceptance: true }, { mode: RE, acceptance: true }] satisfies ModeSelection[]) {
        const again = await run(c.body(ORIGIN), selection, { now: () => 2_000 });
        expect(again.done, JSON.stringify(selection)).toBe(false);
        expect(again.stored!.equals(before), JSON.stringify(selection)).toBe(true);
      }
    });
  }

  it("there is no setup without a mode selection: the type requires it, and a caller that omits it gets an error before anything is read or written", async () => {
    const lines: string[] = [];
    let fetches = 0;
    const counting: typeof fetch = (async () => {
      fetches += 1;
      return new Response(JSON.stringify(described(ORIGIN, "1")), { status: 200 });
    }) as typeof fetch;
    const complete = { ...inputs(), fetch: counting, print: (line: string) => void lines.push(line) };
    // The type: an input without `selection` is not a SetupInput (this line fails `npm run types` if it ever is).
    // @ts-expect-error selection is required
    const missing: Parameters<typeof setup>[0] = complete;
    for (const selection of [undefined, null, "witness-executor", true, []]) {
      await expect(setup({ ...missing, selection: selection as never }), JSON.stringify(selection)).rejects.toThrow("setup needs a mode selection");
    }
    await expect(setup(missing)).rejects.toThrow("it never runs without one");
    expect(lines).toEqual([]);
    expect(fetches).toBe(0);
    expect(existsSync(dataDir)).toBe(false);
    // Also over an existing configuration: untouched.
    expect((await run(described(ORIGIN, "1"), {})).done).toBe(true);
    const before = readFileSync(configFile(dataDir));
    await expect(setup(missing)).rejects.toThrow("setup needs a mode selection");
    expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
  });

  it("without the two explicit flags no setup ever writes a witness-executor configuration, whatever the description says (new and existing)", async () => {
    const shapes: readonly { readonly name: string; readonly body: unknown | "unreachable" }[] = [
      ...UNAVAILABLE.map((c) => ({ name: c.name, body: c.body(ORIGIN) })),
      { name: "unreachable", body: "unreachable" },
      { name: "restricted, own payer listed", body: described(ORIGIN, "restricted", { payers: [PAYER] }) },
      { name: "restricted parts that disagree", body: { ...described(ORIGIN, "restricted", { payers: [PAYER] }), modesRestricted: [] } },
      { name: "modes null", body: { ...described(ORIGIN, "1"), modes: null } },
      { name: "modes empty", body: { ...described(ORIGIN, "1"), modes: [] } },
      { name: "only witness-executor, no session limits", body: without(described(ORIGIN, "0"), "verifierSessions") },
      { name: "session limits malformed", body: { ...described(ORIGIN, "1"), verifierSessions: { ...LIMITS, upgrade: "websocket" } } },
      { name: "a catalogue mark without a restricted statement", body: { ...described(ORIGIN, "1"), catalogue: { version: "c", profiles: [ENTRY, MARKED_ENTRY] } } },
    ];
    // Every selection that is not exactly "--mode witness-executor --acknowledge-executor-plaintext", non-interactive
    // and interactive with every answer but the mode's name.
    const selections: ModeSelection[] = [
      {},
      { mode: WE },
      { acknowledgeExecutorPlaintext: true },
      { acceptance: true },
      { mode: RE },
      { mode: RE, acceptance: true },
      { mode: RE, acknowledgeExecutorPlaintext: true },
      { mode: WE, acceptance: true },
      { acknowledgeExecutorPlaintext: true, acceptance: true },
      ...["", "y", "yes", "requester-executor", "WITNESS-EXECUTOR"].flatMap((answer) => [{ ask: async () => answer }, { mode: WE, ask: async () => answer }, { mode: RE, ask: async () => answer }] satisfies ModeSelection[]),
    ];
    const modeOnDisk = (): unknown => (existsSync(configFile(dataDir)) ? (JSON.parse(readFileSync(configFile(dataDir), "utf8")) as Record<string, unknown>)["executionMode"] : "no file");
    let runs = 0;
    for (const shape of shapes) {
      // A new configuration: none may appear that says witness-executor (the only one that may appear at all is the
      // listed payer's acceptance of requester-executor).
      for (const selection of selections) {
        rmSync(dataDir, { recursive: true, force: true });
        const result = await run(shape.body, selection);
        runs += 1;
        const mode = modeOnDisk();
        expect(mode, `${shape.name} / ${JSON.stringify(selection)} (new)`).not.toBe(WE);
        expect(mode, `${shape.name} / ${JSON.stringify(selection)} (new)`).toBe(result.done ? RE : "no file");
        if (result.done) expect(readConfig(dataDir), shape.name).toMatchObject({ executionMode: RE, acceptance: true });
      }
      // An existing requester-executor configuration: it never becomes witness-executor.
      rmSync(dataDir, { recursive: true, force: true });
      expect((await run(described(ORIGIN, "1"), {})).done).toBe(true);
      for (const selection of selections) {
        await run(shape.body, selection, { now: () => 2_000 });
        runs += 1;
        expect(modeOnDisk(), `${shape.name} / ${JSON.stringify(selection)} (existing)`).toBe(RE);
      }
    }
    expect(runs).toBe(shapes.length * selections.length * 2);
    // Control: with the two flags the same shapes do write witness-executor (where the description can be read at all).
    for (const shape of shapes.filter((entry) => entry.body !== "unreachable")) {
      rmSync(dataDir, { recursive: true, force: true });
      expect((await run(shape.body, BOTH_FLAGS)).done, shape.name).toBe(true);
      expect(modeOnDisk(), shape.name).toBe(WE);
    }
  }, 120_000);

  it("a setup that stops for the mode leaves a configuration written before the modes existed byte-identical too", async () => {
    // What 0.1.2 wrote: the same configuration without a mode field (this setup cannot write one: it is made by hand).
    expect((await run(described(ORIGIN, "0"), BOTH_FLAGS)).done).toBe(true);
    const { executionMode: _mode, ...older } = JSON.parse(readFileSync(configFile(dataDir), "utf8")) as Record<string, unknown>;
    writePrivateJson(configFile(dataDir), older);
    const before = readFileSync(configFile(dataDir));
    const legacy = parseConfig(JSON.parse(before.toString("utf8")))!;
    expect(Object.hasOwn(legacy, "executionMode")).toBe(false);
    expect(executionModeOf(legacy)).toBe(WE);
    // Run again as the command does (a selection, no flags) against a witness without the mode: it stops.
    const again = await run(described(ORIGIN, "0"), {});
    expect(again.done).toBe(false);
    expect(again.stored!.equals(before)).toBe(true);
    // Running it again where the mode is offered is what changes the selection, and says so.
    const offered = await run(described(ORIGIN, "1"), {});
    expect(offered.done).toBe(true);
    expect(offered.output).toContain("the execution mode changes from witness-executor to requester-executor for tasks created from now on");
    expect(readConfig(dataDir)).toMatchObject({ executionMode: RE });
  });

  it("witness-executor is selected by the two flags even where requester-executor is offered, and never by anything else", async () => {
    const offered = described(ORIGIN, "1");
    expect((await run(offered, { mode: WE })).done).toBe(false);
    expect((await run(offered, { mode: WE, acceptance: true, acknowledgeExecutorPlaintext: true })).done).toBe(false);
    const alone = await run(offered, { mode: WE });
    expect(alone.output).toContain(`✗ --mode witness-executor needs --acknowledge-executor-plaintext: ${EXECUTOR_PLAINTEXT_NOTICE}`);
    expect(existsSync(configFile(dataDir))).toBe(false);
    expect((await run(offered, BOTH_FLAGS)).done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WE });
    // The acknowledgement without that mode is refused rather than ignored.
    const stray = await run(offered, { acknowledgeExecutorPlaintext: true });
    expect(stray.done).toBe(false);
    expect(stray.output).toContain("✗ --acknowledge-executor-plaintext goes with --mode witness-executor only");
  });

  it("restricted acceptance: --acceptance is required, and is refused for an address the witness does not list", async () => {
    const listed = described(ORIGIN, "restricted", { payers: [OTHER_PAYER, PAYER] });
    const unlisted = described(ORIGIN, "restricted", { payers: [OTHER_PAYER] });
    // Without the option the mode is never selected, listed or not; a listed payer is told how.
    const plain = await run(listed, { mode: RE });
    expect(plain.done).toBe(false);
    expect(plain.output).toContain("run setup again with --mode requester-executor --acceptance");
    expect((await run(listed, {})).done).toBe(false);
    expect(existsSync(configFile(dataDir))).toBe(false);
    // The option for an address that is not on the list: refused before anything is written.
    const refused = await run(unlisted, { mode: RE, acceptance: true });
    expect(refused.done).toBe(false);
    expect(refused.output).toContain(`✗ --acceptance refused: ${ACCEPTANCE_REFUSAL}`);
    expect(ACCEPTANCE_REFUSAL).toBe("this address is not on the witness's acceptance list");
    expect(existsSync(configFile(dataDir))).toBe(false);
    // The option needs the mode named.
    expect((await run(listed, { acceptance: true })).output).toContain("✗ --acceptance needs --mode requester-executor");
    // A listed payer with the option: selected, and recorded as acceptance.
    const accepted = await run(listed, { mode: RE, acceptance: true });
    expect(accepted.done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: RE, acceptance: true });
    expect(accepted.output).toContain("restricted acceptance: your payer address is on the witness's published list");
    // The option is refused for an unlisted address whatever the stage: also where the mode is generally available.
    const before = readFileSync(configFile(dataDir));
    for (const body of [described(ORIGIN, "1"), described(ORIGIN, "1", { payers: [OTHER_PAYER], restrictedProfile: true }), unlisted]) {
      const again = await run(body, { mode: RE, acceptance: true });
      expect(again.done).toBe(false);
      expect(again.output).toContain(ACCEPTANCE_REFUSAL);
      expect(readFileSync(configFile(dataDir)).equals(before)).toBe(true);
    }
    // Acceptance is never a default: a later plain setup where the mode is general records none.
    expect((await run(described(ORIGIN, "1"), {})).done).toBe(true);
    expect(readConfig(dataDir)!.acceptance).toBeUndefined();
  });

  it("interactive: only the mode's name typed after the notice selects witness-executor", async () => {
    const asked: string[] = [];
    const shown: string[][] = [];
    const typing = (answer: string) => async (body: unknown, selection: ModeSelection) => {
      const lines: string[] = [];
      const done = await setup({
        ...inputs(),
        fetch: fetchOf(body),
        selection: {
          ...selection,
          ask: async (question) => {
            asked.push(question);
            shown.push([...lines]);
            return answer;
          },
        },
        print: (line) => void lines.push(line),
      });
      return { done, output: lines.join("\n") };
    };
    // Anything but the name stops, and nothing is written.
    for (const answer of ["", "y", "yes", "requester-executor", "Witness-Executor"]) {
      expect((await typing(answer)(described(ORIGIN, "0"), {})).done, answer).toBe(false);
      expect(existsSync(configFile(dataDir))).toBe(false);
    }
    // The notice was on the screen before each question.
    expect(asked).toHaveLength(5);
    for (const lines of shown) expect(lines[lines.length - 1]).toBe(`  ${EXECUTOR_PLAINTEXT_NOTICE}.`);
    const chosen = await typing(" witness-executor ")(described(ORIGIN, "0"), {});
    expect(chosen.done).toBe(true);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: WE });
    // Where the mode is offered nothing is asked; a named requester-executor that is unavailable is not turned into a question.
    asked.length = 0;
    expect((await typing("witness-executor")(described(ORIGIN, "1"), {})).done).toBe(true);
    expect((await typing("witness-executor")(described(ORIGIN, "0"), { mode: RE })).done).toBe(false);
    expect(asked).toEqual([]);
    expect(readConfig(dataDir)).toMatchObject({ executionMode: RE });
  });

  it("refuses requester-executor with a delivery binary whose path contains '=' (the supervisor could not start it)", async () => {
    const odd = standInDelivery("delivery=odd");
    const result = await run(described(ORIGIN, "1"), {}, { deliveryBin: odd });
    expect(result.done).toBe(false);
    expect(result.output).toContain("✗ requester-executor mode cannot run a delivery binary whose path contains '='");
    expect(existsSync(configFile(dataDir))).toBe(false);
    // The other mode does not use the supervisor.
    expect((await run(described(ORIGIN, "1"), BOTH_FLAGS, { deliveryBin: odd })).done).toBe(true);
  });

  it("the command line: --mode, --acknowledge-executor-plaintext and --acceptance, and always a selection", async () => {
    const parsed = parseArgs(["setup", "--witness", ORIGIN, "--mode", "witness-executor", "--acknowledge-executor-plaintext"]);
    if (!parsed.ok) throw new Error(parsed.message);
    expect(setupSelection(parsed.values, parsed.flags)).toEqual({ ok: true, selection: { mode: WE, acknowledgeExecutorPlaintext: true, acceptance: false } });
    const acceptance = parseArgs(["setup", "--mode", "requester-executor", "--acceptance"]);
    if (!acceptance.ok) throw new Error(acceptance.message);
    expect(setupSelection(acceptance.values, acceptance.flags)).toEqual({ ok: true, selection: { mode: RE, acknowledgeExecutorPlaintext: false, acceptance: true } });
    // No mode flag is still a selection: setup applies its rule instead of skipping it. Non-interactive: no `ask`.
    const plain = parseArgs(["setup", "--witness", ORIGIN]);
    if (!plain.ok) throw new Error(plain.message);
    const selection = setupSelection(plain.values, plain.flags);
    expect(selection).toEqual({ ok: true, selection: { acknowledgeExecutorPlaintext: false, acceptance: false } });
    if (!selection.ok) throw new Error("no selection");
    // That selection, as the command passes it, against a witness without the mode: stops, nothing written.
    const stopped = await run(without(described(ORIGIN, "1"), "modes"), selection.selection);
    expect(stopped.done).toBe(false);
    expect(stopped.stored).toBeUndefined();
    // The flags belong to setup only, and a mode that is not one of the two is a usage error (exit code 2).
    expect(parseArgs(["mcp", "--mode", "witness-executor"]).ok).toBe(false);
    expect(parseArgs(["mcp", "--acceptance"]).ok).toBe(false);
    expect(parseArgs(["setup", "--mode"]).ok).toBe(false);
    expect(setupSelection({ mode: "local" }, new Set())).toEqual({ ok: false, message: "poc setup: --mode must be requester-executor or witness-executor" });
    expect(await main(["setup", "--mode", "local", "--data-dir", dataDir], {})).toBe(2);
    expect(existsSync(dataDir)).toBe(false);
    expect(USAGE).toContain("--mode witness-executor --acknowledge-executor-plaintext");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The per-task record and the transport of a home (E-9; RT-12, inheritance)
// ---------------------------------------------------------------------------------------------------------------

const PROVIDER: Provider = { id: "eth-price", description: "Reference ETH price in USDC", method: "GET", host: TARGET.host, path: TARGET.path, profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };
const recordOf = (mode: ExecutionMode): string => `${JSON.stringify({ version: TASK_MODE_VERSION, mode }, null, 2)}\n`;

/** The toolkit's `transportFor` against a witness origin, with a stand-in binary and SRS. */
function toolkitDeps(origin: string, overrides: Partial<ModeDeps> & { readonly acceptance?: true; readonly payer?: string } = {}): ModeDeps & { readonly logged: string[] } {
  const logged: string[] = [];
  const deliveryBin = existsSync(path.join(scratch, "delivery")) ? path.join(scratch, "delivery") : standInDelivery();
  const srsFile = existsSync(path.join(scratch, "control.json")) ? path.join(scratch, "control.json") : file("control.json", JSON.stringify({ counterFile: path.join(scratch, "starts.txt"), marker: "PLAINTEXT-MARKER-c3" }), 0o644);
  const { acceptance, payer, ...rest } = overrides;
  return {
    config: { witnessOrigin: origin, payerAddress: payer ?? world?.payer ?? PAYER, deliveryBin, deliverySha256: sha256(readFileSync(deliveryBin)), srsFile, ...(acceptance === undefined ? {} : { acceptance }) },
    access: ACCESS,
    signText: async (text) => signPersonalWithKey(world!.fundingKey, text),
    platform: "darwin-arm64",
    srsPin: { sha256: sha256(readFileSync(srsFile)), bytes: statSync(srsFile).size },
    log: (line) => void logged.push(line),
    logged,
    ...rest,
  };
}

describe("mode.json: written once per task, read by transportFor", () => {
  it("a home's transport is the one of its recorded mode; no record is witness-executor; an unreadable record is neither", async () => {
    world = newWorld();
    witness = await startWitnessDouble();
    witness.body = described(witness.origin, "1");
    const transportFor = transportForHome(toolkitDeps(witness.origin, { now: world.now }));
    const home = (name: string): string => privateDir(path.join(world!.root, name));

    // No record (a task created before modes existed): the witness transport, as before.
    const legacy = transportFor(home("legacy"));
    expect(legacy).toBeInstanceOf(WitnessTransport);
    expect(legacy.kind).toBe("witness");

    const witnessHome = home("we");
    expect(writeTaskModeOnce(witnessHome, WE)).toEqual({ state: "recorded", mode: WE });
    expect(transportFor(witnessHome)).toBeInstanceOf(WitnessTransport);

    const requesterHome = home("re");
    writeTaskModeOnce(requesterHome, RE);
    const own = transportFor(requesterHome);
    expect(own).toBeInstanceOf(RequesterExecutorTransport);
    expect(own).not.toBeInstanceOf(WitnessTransport);
    expect(own.kind).toBe("requester-executor");
    expect(own.witnessOrigin).toBe(witness.origin);

    // The record: exact content, private, and never rewritten.
    const recordFile = path.join(requesterHome, TASK_MODE_FILE);
    expect(readFileSync(recordFile, "utf8")).toBe(recordOf(RE));
    expect(statSync(recordFile).mode & 0o777).toBe(0o600);
    const written = statSync(recordFile);
    expect(writeTaskModeOnce(requesterHome, WE)).toEqual({ state: "recorded", mode: RE });
    expect(readFileSync(recordFile, "utf8")).toBe(recordOf(RE));
    expect(statSync(recordFile).ino).toBe(written.ino);

    // Anything at that name that is not exactly a mode record is read as neither mode, and is left as it is.
    const broken: [string, string][] = [
      ["empty", ""],
      ["not json", "{"],
      ["another version", JSON.stringify({ version: "subetha-task-mode-v2", mode: RE })],
      ["another mode", JSON.stringify({ version: TASK_MODE_VERSION, mode: "local" })],
      ["an extra member", JSON.stringify({ version: TASK_MODE_VERSION, mode: WE, note: "x" })],
      ["an array", "[]"],
    ];
    const slotsBefore = witness.counts.slots;
    for (const [name, content] of broken) {
      const dir = home(`broken-${name.replace(/ /g, "-")}`);
      writeFileSync(path.join(dir, TASK_MODE_FILE), content);
      expect(readTaskMode(dir), name).toEqual({ state: "unreadable" });
      expect(writeTaskModeOnce(dir, RE), name).toEqual({ state: "unreadable" });
      expect(readFileSync(path.join(dir, TASK_MODE_FILE), "utf8"), name).toBe(content);
      const neither = transportFor(dir);
      expect(neither, name).not.toBeInstanceOf(WitnessTransport);
      expect(neither, name).not.toBeInstanceOf(RequesterExecutorTransport);
      expect(await neither.reserve({ profileId: "p", requestId: "r" }), name).toEqual({ ok: false, reason: MODE_UNREADABLE });
      expect(await neither.collect({} as never, { ownerKey: "k" }), name).toEqual({ earlyReason: "execution_unreachable", detail: MODE_UNREADABLE });
    }
    const directory = home("broken-directory");
    mkdirSync(path.join(directory, TASK_MODE_FILE));
    expect(readTaskMode(directory)).toEqual({ state: "unreadable" });
    // None of them asked the witness for anything.
    expect(witness.requests).toEqual([]);
    expect(witness.counts.slots).toBe(slotsBefore);
    // Control: the double does count a slot request, and the witness transport of a recorded witness-executor home sends one.
    expect(await transportFor(witnessHome).reserve({ profileId: "priv-a-x402-get", requestId: `dlg-task-1-1-${"a".repeat(32)}` })).toMatchObject({ ok: true });
    expect(witness.counts.slots).toBe(slotsBefore + 1);
  });

  it("the requester core records the configured mode with the mandate, once: a later configuration change affects new tasks only", async () => {
    world = newWorld();
    const baseDir = path.join(world.root, "tasks");
    const opened = HireBudget.open(baseDir);
    if (!opened.ok) throw new Error("budget");
    let configured: ExecutionMode = RE;
    let clock = 1_000_000;
    const deps = (extra: Partial<CoreDeps>): CoreDeps => ({
      router: world!.router,
      lab: world!.lab,
      providers: [PROVIDER],
      limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
      budget: opened.budget,
      baseDir,
      inbound: { network: "eip155:84532", asset: USDC },
      trust: "lab-fixture-ca",
      // A worker that is gone at once: the task ends without a call. Only the task's files matter here.
      startWorker: () => ({ done: Promise.resolve({ code: 0, cleanupConfirmed: true }), stop: async () => ({ code: 0, cleanupConfirmed: true }) }),
      secrets: [CANARY.fundingKey],
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      serve: { pollMs: 50, idleTimeoutMs: 2_000, resultTimeoutMs: 2_000 },
      ...extra,
    });
    const core = new RequesterCore(deps({ modeFor: () => configured }));
    const hire = (from: RequesterCore, tasks = baseDir): string => {
      const mandate = from.createMandate({ allowedApis: ["eth-price"], perCallMax: "12000", totalMax: "12000", maxCalls: 1, expiresInMinutes: 15 });
      if (!mandate.ok) throw new Error(mandate.error);
      const hired = from.hire({ mandateId: String(mandate.value["mandateId"]), task: "What is the ETH price?", worker: "scripted" });
      if (!hired.ok) throw new Error(`${hired.error}: ${hired.detail}`);
      return path.join(tasks, String(hired.value["taskId"]), "requester-home");
    };
    const first = hire(core);
    expect(readFileSync(path.join(first, TASK_MODE_FILE), "utf8")).toBe(recordOf(RE));
    expect(statSync(path.join(first, TASK_MODE_FILE)).mode & 0o777).toBe(0o600);
    expect(existsSync(path.join(first, "mandate.json"))).toBe(true);
    // The configuration changes (setup was run again): the existing task keeps its record, the next task gets the new mode.
    configured = WE;
    const second = hire(core);
    expect(readFileSync(path.join(second, TASK_MODE_FILE), "utf8")).toBe(recordOf(WE));
    expect(readFileSync(path.join(first, TASK_MODE_FILE), "utf8")).toBe(recordOf(RE));
    await core.shutdown();
    expect(readFileSync(path.join(first, TASK_MODE_FILE), "utf8")).toBe(recordOf(RE));

    // A core without the dependency (the local requester server) writes no record: its homes are as before.
    const other = path.join(world.root, "tasks-local");
    const otherBudget = HireBudget.open(other);
    if (!otherBudget.ok) throw new Error("budget");
    const local = new RequesterCore(deps({ baseDir: other, budget: otherBudget.budget }));
    const third = hire(local, other);
    expect(existsSync(path.join(third, "mandate.json"))).toBe(true);
    expect(existsSync(path.join(third, TASK_MODE_FILE))).toBe(false);
    await local.shutdown();
  });

  describe("a sub-worker's home inherits the root's mode (RT-12, inheritance)", () => {
    let d: DelegatedWorld;
    let root: DelegatingWorker;
    let child: DelegatingWorker;
    let ports: DoublePorts;
    const action = hireActionOf({ seq: 1 });
    const childTaskId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(action));
    beforeEach(async () => {
      d = await newDelegatedWorld();
      world = d.world;
      root = new DelegatingWorker(ROOT_NAME);
      child = new DelegatingWorker(CHILD_NAME);
      ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
      root.script = [{ hire: action }, "done"];
      child.script = ["done"];
    });

    it("the root's record is copied to the child before the child runs, byte for byte, and the child's transport is that mode's", async () => {
      writeTaskModeOnce(d.world.home, RE);
      const rootRecord = readFileSync(path.join(d.world.home, TASK_MODE_FILE));
      const childHome = childHomeOf(d.world.home, childTaskId);
      // What the toolkit would give the child's calls, read at the moment the child's hire starts.
      const transportFor = transportForHome(toolkitDeps("http://127.0.0.1:9", { now: d.world.now }));
      const seen: { home: string; record: string; kind: string }[] = [];
      const watching = new DoublePorts(
        {
          world: d.world,
          transportFor: (home) => {
            seen.push({ home, record: readFileSync(path.join(home, TASK_MODE_FILE), "utf8"), kind: transportFor(home).kind });
            return d.transportFor(home);
          },
        },
        new Map([[CHILD_NAME, child]]),
      );
      const { result } = await runRoot(d, root, watching);
      expect(result.ok && result.ended).toBe("done");
      expect(watching.runs).toEqual([childHome]);
      expect(seen).toEqual([{ home: childHome, record: recordOf(RE), kind: "requester-executor" }]);
      expect(readFileSync(path.join(childHome, TASK_MODE_FILE)).equals(rootRecord)).toBe(true);
      expect(statSync(path.join(childHome, TASK_MODE_FILE)).mode & 0o777).toBe(0o600);
      expect(transportFor(childHome)).toBeInstanceOf(RequesterExecutorTransport);
      // The root's own record was not touched.
      expect(readFileSync(path.join(d.world.home, TASK_MODE_FILE)).equals(rootRecord)).toBe(true);

    });

    it("a root without a record has children without one (the witness transport, as before)", async () => {
      const { result } = await runRoot(d, root, ports);
      expect(result.ok && result.ended).toBe("done");
      const childHome = childHomeOf(d.world.home, childTaskId);
      expect(existsSync(path.join(childHome, "mandate.json"))).toBe(true);
      expect(existsSync(path.join(childHome, TASK_MODE_FILE))).toBe(false);
      expect(transportForHome(toolkitDeps("http://127.0.0.1:9"))(childHome)).toBeInstanceOf(WitnessTransport);
    });

    const corrupt: [string, (childHome: string) => void, string][] = [
      ["a child record of the other mode", (childHome) => void writePrivateJson(path.join(childHome, TASK_MODE_FILE), { version: TASK_MODE_VERSION, mode: WE }), "child_mode_differs"],
      ["a child record that cannot be read", (childHome) => void writeFileSync(path.join(childHome, TASK_MODE_FILE), "{"), "child_mode_differs"],
      ["a child home that has a mandate but no record", (childHome) => void writeFileSync(path.join(childHome, "mandate.json"), "{}"), "child_mode_missing"],
    ];
    for (const [name, damage, code] of corrupt) {
      it(`${name} is a record R could not have written: ${code}, and the child is never run`, async () => {
        writeTaskModeOnce(d.world.home, RE);
        const childHome = privateDir(childHomeOf(d.world.home, childTaskId));
        damage(childHome);
        const before = existsSync(path.join(childHome, TASK_MODE_FILE)) ? readFileSync(path.join(childHome, TASK_MODE_FILE)) : undefined;
        const failure = await runRoot(d, root, ports).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(TreeCorruptError);
        expect((failure as TreeCorruptError).code).toBe(code);
        expect(ports.runs).toEqual([]);
        expect(d.world.router.counts.quote).toBe(0);
        // The record is not repaired or rewritten.
        expect(existsSync(path.join(childHome, TASK_MODE_FILE)) ? readFileSync(path.join(childHome, TASK_MODE_FILE)) : undefined).toEqual(before);
      });
    }

    it("a child record under a root that has none, and a root record that cannot be read, stop the hire too", async () => {
      const childHome = privateDir(childHomeOf(d.world.home, childTaskId));
      writeTaskModeOnce(childHome, RE);
      const stray = await runRoot(d, root, ports).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((stray as TreeCorruptError).code).toBe("child_mode_differs");
      writeFileSync(path.join(d.world.home, TASK_MODE_FILE), "not a record");
      const unreadable = await runRoot(d, root, ports).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((unreadable as TreeCorruptError).code).toBe("root_mode_unreadable");
      expect(ports.runs).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Run time (RT-25, run-time part; RT-10; RT-13: one origin)
// ---------------------------------------------------------------------------------------------------------------

describe("run time: a requester-executor home is never run in the other mode", () => {
  const plan = (transport: RequesterTransport) => planCall({ router: world!.router, lab: world!.lab, now: world!.now, transport }, { home: world!.home, handoffDir: world!.handoff, target: TARGET, trust: "lab-fixture-ca" });
  const bought = (): Record<string, number> => ({ quote: world!.router.counts.quote, sign: world!.router.counts.sign, purchase: world!.router.counts.purchase });
  const NOTHING = { quote: 0, sign: 0, purchase: 0 };

  beforeEach(async () => {
    world = newWorld();
    witness = await startWitnessDouble();
    expect(writeTaskModeOnce(world.home, RE)).toEqual({ state: "recorded", mode: RE });
  });

  const cases: readonly { readonly name: string; readonly arrange: (w: WitnessDouble) => void | Promise<void>; readonly acceptance?: true; readonly detail: keyof typeof MODE_DETAIL_TEXT }[] = [
    ...UNAVAILABLE.map((c) => ({ name: c.name, arrange: (w: WitnessDouble) => void (w.body = c.body(w.origin)), detail: c.detail })),
    { name: "restricted, acceptance selected, own payer not listed", arrange: (w) => void (w.body = described(w.origin, "restricted", { payers: [OTHER_PAYER] })), acceptance: true, detail: "mode_restricted_payer_not_listed" },
    { name: "restricted parts that disagree", arrange: (w) => void (w.body = { ...described(w.origin, "restricted", { payers: [OTHER_PAYER] }), modesRestricted: [] }), acceptance: true, detail: "restricted_malformed" },
    { name: "a description for another origin", arrange: (w) => void (w.body = described("https://other-witness.example", "1")), detail: "description_unreadable" },
    { name: "the description answers 500", arrange: (w) => void ((w.body = described(w.origin, "1")), (w.answer = "http_500")), detail: "description_unreadable" },
    { name: "the description is not JSON", arrange: (w) => void (w.answer = "garbage"), detail: "description_unreadable" },
    { name: "the connection is dropped", arrange: (w) => void (w.answer = "drop"), detail: "description_unreadable" },
    { name: "the witness is unreachable", arrange: (w) => w.close(), detail: "description_unreadable" },
  ];
  for (const c of cases) {
    it(`${c.name}: mode_unavailable before any quote, nothing sent to POST /v1/executions, mode.json unchanged`, async () => {
      const w = witness!;
      await c.arrange(w);
      const configPath = file("config.json", "the configuration file is not this code's to touch");
      const deps = toolkitDeps(w.origin, { now: world!.now, ...(c.acceptance === undefined ? {} : { acceptance: c.acceptance }) });
      const transport = transportForHome(deps)(world!.home);
      expect(transport).toBeInstanceOf(RequesterExecutorTransport);
      const record = readFileSync(path.join(world!.home, TASK_MODE_FILE));

      const planned = await plan(transport);
      expect(planned).toEqual({ ok: false, stage: "capacity", reason: "execution_capacity:mode_unavailable", signed: false });
      // Nothing was quoted, signed or bought.
      expect(bought()).toEqual(NOTHING);
      expect(existsSync(path.join(world!.home, "calls", "1", "call.json"))).toBe(false);
      // The witness was asked for its description at most, and never for an execution, a slot or a session.
      expect(w.counts.executions).toBe(0);
      expect(w.counts.slots).toBe(0);
      expect(w.counts.upgrades).toBe(0);
      expect(w.counts.other).toBe(0);
      expect(w.requests.every((line) => line === "GET /v1/witness")).toBe(true);
      // The user is told why, and that the other mode is not used.
      expect(deps.logged).toEqual([modeUnavailableLine(c.detail)]);
      expect(deps.logged[0]).toContain("mode_unavailable");
      expect(deps.logged[0]).toContain("it is never run through SubEtha's executor instead");
      // Neither the task's record nor the configuration changed, and the home's transport is still that mode's.
      expect(readFileSync(path.join(world!.home, TASK_MODE_FILE)).equals(record)).toBe(true);
      expect(readFileSync(configPath, "utf8")).toBe("the configuration file is not this code's to touch");
      expect(transportForHome(deps)(world!.home)).toBeInstanceOf(RequesterExecutorTransport);
      // A second attempt is refused the same way: the description is read afresh before every paid call.
      expect(await plan(transportForHome(deps)(world!.home))).toMatchObject({ ok: false, reason: "execution_capacity:mode_unavailable" });
      expect(bought()).toEqual(NOTHING);
      expect(w.counts.executions).toBe(0);
    });
  }

  it("the mode offered (generally, or restricted to a listed payer with acceptance): the preflight passes and asks only for the description", async () => {
    const w = witness!;
    w.body = described(w.origin, "1");
    const general = toolkitDeps(w.origin, { now: world!.now });
    expect(await transportForHome(general)(world!.home).reserve({ profileId: "p", requestId: "r" })).toEqual({ ok: true });
    w.body = described(w.origin, "restricted", { payers: [world!.payer] });
    expect(await transportForHome(toolkitDeps(w.origin, { now: world!.now, acceptance: true }))(world!.home).reserve({ profileId: "p", requestId: "r" })).toEqual({ ok: true });
    // The same restricted description without the configuration's acceptance is not enough.
    expect(await transportForHome(general)(world!.home).reserve({ profileId: "p", requestId: "r" })).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(general.logged).toEqual([modeUnavailableLine("mode_restricted_acceptance_not_selected")]);
    expect(w.requests).toEqual(["GET /v1/witness", "GET /v1/witness", "GET /v1/witness"]);
    expect(bought()).toEqual(NOTHING);
  });

  describe("the preflight's local checks (RT-10)", () => {
    it("a changed delivery binary: refused before any quote, and the changed binary is not run", async () => {
      const w = witness!;
      w.body = described(w.origin, "1");
      const deps = toolkitDeps(w.origin, { now: world!.now });
      // Replaced after setup recorded its digest: it would leave a marker if anything ran it.
      const marker = path.join(scratch, "ran");
      standInDelivery("delivery", marker);
      expect(await plan(transportForHome(deps)(world!.home))).toEqual({ ok: false, stage: "capacity", reason: "execution_capacity:delivery_binary_changed", signed: false });
      expect(existsSync(marker)).toBe(false);
      expect(bought()).toEqual(NOTHING);
      // The witness was not even asked: the local checks come first.
      expect(w.requests).toEqual([]);
      expect(deps.logged).toHaveLength(1);
      expect(deps.logged[0]).toContain("the delivery binary changed since setup");
    });

    it("a binary that does not offer the proxy TLS mode, or is gone", async () => {
      const w = witness!;
      w.body = described(w.origin, "1");
      const noProxy = file("delivery-mpc", `#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"tls_modes":["mpc"]}'; exit 0; fi\nexit 2\n`, 0o755);
      const base = toolkitDeps(w.origin, { now: world!.now });
      const withBinary = (deliveryBin: string, deliverySha256: string): ModeDeps => ({ ...base, config: { ...base.config, deliveryBin, deliverySha256 } });
      expect(await plan(transportForHome(withBinary(noProxy, await sha256File(noProxy)))(world!.home))).toMatchObject({ ok: false, reason: "execution_capacity:delivery_binary_unusable" });
      expect(await plan(transportForHome(withBinary(path.join(scratch, "no-such-binary"), "0".repeat(64)))(world!.home))).toMatchObject({ ok: false, reason: "execution_capacity:delivery_binary_unusable" });
      // A path the gated supervisor cannot take.
      const odd = standInDelivery("delivery=odd");
      expect(await plan(transportForHome(withBinary(odd, await sha256File(odd)))(world!.home))).toMatchObject({ ok: false, reason: "execution_capacity:delivery_path_unsupported" });
      expect(bought()).toEqual(NOTHING);
      expect(w.requests).toEqual([]);
    });

    it("a missing SRS file, or one with other content", async () => {
      const w = witness!;
      w.body = described(w.origin, "1");
      const deps = toolkitDeps(w.origin, { now: world!.now });
      writeFileSync(deps.config.srsFile, "other content, same place");
      expect(await plan(transportForHome(deps)(world!.home))).toEqual({ ok: false, stage: "capacity", reason: "execution_capacity:srs_unusable", signed: false });
      rmSync(deps.config.srsFile);
      expect(await plan(transportForHome(deps)(world!.home))).toEqual({ ok: false, stage: "capacity", reason: "execution_capacity:srs_unusable", signed: false });
      expect(bought()).toEqual(NOTHING);
      expect(w.requests).toEqual([]);
      expect(deps.logged).toHaveLength(2);
    });
  });

  it("a recorded witness-executor home, and a home without a record, are unchanged: reserve is the slot request; no description read, no session", async () => {
    const w = witness!;
    // Whatever the witness says about modes: such a home is not refused for it and never attaches a session.
    w.body = without(described(w.origin, "1"), "modes");
    for (const record of [WE, undefined] as const) {
      const home = privateDir(path.join(world!.root, record ?? "legacy"));
      if (record !== undefined) writeTaskModeOnce(home, record);
      const transport = transportForHome(toolkitDeps(w.origin, { now: world!.now }))(home);
      expect(transport).toBeInstanceOf(WitnessTransport);
      expect(await transport.reserve({ profileId: "priv-a-x402-get", requestId: `dlg-task-1-1-${"b".repeat(32)}` })).toMatchObject({ ok: true });
    }
    expect(w.requests).toEqual(["POST /v1/execution-slots", "POST /v1/execution-slots"]);
    expect(w.counts.describe).toBe(0);
    expect(w.counts.upgrades).toBe(0);
  });
});

describe("run time: one origin, and what still runs when the mode is withdrawn", () => {
  /**
   * A requester-executor home whose witness is the front double, with the toolkit's own transport: the description is
   * served for the front's origin (the front double has no description route of its own), and every description
   * read, every request of the transport and every text the funding key signs is recorded. `paid()`: a paid,
   * finalized call of that home (the Router and lab doubles) whose session has not been touched.
   */
  async function arrange() {
    const w = (world = newWorld());
    const f = (front = await startFrontDouble());
    f.now = w.now;
    writeTaskModeOnce(w.home, RE);
    const state = { body: described(f.origin, "1") as unknown, fetched: [] as string[], requested: [] as string[], signed: [] as string[] };
    const describe: typeof fetch = (async (input: Parameters<typeof fetch>[0]) => {
      state.fetched.push(String(input));
      return new Response(JSON.stringify(state.body), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const request = ((...args: Parameters<typeof httpRequest>) => {
      state.requested.push(new URL(String(args[0])).origin);
      return httpRequest(...args);
    }) as unknown as typeof httpsRequest;
    const deps: ModeDeps = {
      ...toolkitDeps(f.origin, { now: w.now, fetch: describe, request }),
      signText: async (text) => {
        state.signed.push(text);
        return signPersonalWithKey(w.fundingKey, text);
      },
    };
    const transportFor = (): RequesterExecutorTransport => {
      const transport = transportForHome(deps)(w.home);
      if (!(transport instanceof RequesterExecutorTransport)) throw new Error("not the requester-executor transport");
      return transport;
    };
    const paid = async () => {
      const holding: RequesterTransport = { kind: "requester-executor", witnessOrigin: f.origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) };
      expect(await planCall({ router: w.router, lab: w.lab, now: w.now, transport: holding }, { home: w.home, handoffDir: w.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: true });
      const loaded = loadCall(w.home, 1)!;
      const canonical = canonicalFinalOrder(readFileSync(path.join(loaded.dir, "order_final.json")), "lab");
      if (!canonical.ok) throw new Error(canonical.reason);
      return { loaded, finalOrder: canonical.value.bytes, nonce: readExecution(loaded.dir)!.idempotencyKey };
    };
    return { w, f, state, transportFor, paid };
  }

  it("a payment id the session route cannot carry is refused before any attach, and nothing is started (RT-10)", async () => {
    const { f, state, transportFor, paid } = await arrange();
    const { loaded, finalOrder, nonce } = await paid();
    expect(await transportFor().start({ ...loaded.call, paymentId: ".hidden" }, { ownerKey: loaded.ownerKey, finalOrder, idempotencyKey: nonce })).toEqual({ outcome: "refused", reason: "payment_id_unroutable" });
    expect(f.counts.attaches).toBe(0);
    expect(f.requests).toEqual([]);
    expect(state.requested).toEqual([]);
    expect(state.signed).toEqual([]);
    expect(existsSync(path.join(scratch, "starts.txt"))).toBe(false);
  });

  it("everything a requester-executor home sends goes to the configured origin, and a finished session is still proved after the mode is withdrawn (RT-13, C-2)", async () => {
    const { w, f, state, transportFor, paid } = await arrange();
    const { fetched, requested, signed } = state;
    const world = w;
    const front = f;
    const transport = transportFor();
    // Before the quote: the description, from the configured origin, and nothing else.
    expect(await transport.reserve()).toEqual({ ok: true });
    expect(fetched).toEqual([`${front.origin}/v1/witness`]);
    expect(front.requests).toEqual([]);

    const { loaded, finalOrder, nonce } = await paid();
    const started = await transport.start(loaded.call, { ownerKey: loaded.ownerKey, finalOrder, idempotencyKey: nonce });
    const session = readExecution(loaded.dir)!.session;
    for (const identity of [session?.supervisor, session?.prove?.supervisor]) if (identity !== undefined) groups.push(identity.pgid);
    expect(started).toEqual({ outcome: "started" });
    // One attach, to the session route of the configured origin, and the stand-in binary ran once (through the
    // toolkit's `delivery` settings: the configured file, its SRS path, the supervisor found next to its module).
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
    expect(front.requests.map((entry) => entry.url)).toEqual([`${SESSION_PATH_PREFIX}${loaded.call.paymentId}`]);
    expect(requested).toEqual([front.origin]);
    expect(fetched).toEqual([`${front.origin}/v1/witness`]);
    expect(readFileSync(path.join(scratch, "starts.txt"), "utf8").trim().split("\n")).toHaveLength(1);
    // The funding key signed exactly one text: the session request R built from its own record, naming that origin.
    const record = readExecution(loaded.dir)!;
    expect(signed).toEqual([sessionRequestText({ witnessOrigin: front.origin, paymentId: loaded.call.paymentId, orderId: loaded.call.orderId, intentSha256: loaded.call.intentSha256, finalOrderSha256: loaded.call.finalOrderSha256!, nonce, expiresAtMs: record.expiresAtMs! })]);
    // The payment header and the Router token went nowhere but where the protocol puts them.
    expect(JSON.stringify(front.requests.map((entry) => entry.url))).not.toContain(CANARY.bearer);

    // The witness withdraws the mode. Existing calls are still recovered and proved, here, without asking it anything.
    state.body = described(front.origin, "0");
    const later = transportFor();
    expect(await resumeSession(world.home, 1, later)).toBe("verify");
    const collected = await later.collect(loaded.call, { ownerKey: loaded.ownerKey });
    const after = readExecution(loaded.dir)!.session;
    if (after?.prove?.supervisor !== undefined) groups.push(after.prove.supervisor.pgid);
    expect("bundle" in collected).toBe(true);
    expect(after).toMatchObject({ state: "bundle_ready" });
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
    expect(fetched).toHaveLength(1);
    // A NEW paid call of the same home is refused, before any quote; the home is still a requester-executor home.
    const quotes = world.router.counts.quote;
    expect(await planCall({ router: world.router, lab: world.lab, now: world.now, transport: later }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:mode_unavailable", signed: false });
    expect(world.router.counts.quote).toBe(quotes);
    expect(readFileSync(path.join(world.home, TASK_MODE_FILE), "utf8")).toBe(recordOf(RE));
    expect(new Set(requested)).toEqual(new Set([front.origin]));
    expect(new Set(fetched)).toEqual(new Set([`${front.origin}/v1/witness`]));
  });

  it("the description is read from the configured origin with no credential", async () => {
    witness = await startWitnessDouble();
    witness.body = described(witness.origin, "1");
    const seen: { url: string; headers: Record<string, string>; redirect: unknown }[] = [];
    const recording: typeof fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      seen.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) }, redirect: init?.redirect });
      return fetch(input, init);
    }) as typeof fetch;
    const read = await fetchWitnessDescription(witness.origin, recording);
    expect(read.ok && read.value.executionModes).toEqual({ ok: true, modes: [WE, RE], verifierSessions: LIMITS });
    expect(seen).toEqual([{ url: `${witness.origin}/v1/witness`, headers: { accept: "application/json" }, redirect: "error" }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The published bundle ships the supervisor (C1's carry-over)
// ---------------------------------------------------------------------------------------------------------------

describe("the built toolkit", () => {
  it("ships gated-supervise.mjs beside poc.mjs, where the bundle looks for it, and that copy starts a tool", async () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO, "packages/toolkit/package.json"), "utf8")) as { files: string[]; version: string };
    expect(pkg.files).toContain("dist/poc.mjs");
    expect(pkg.files).toContain("dist/gated-supervise.mjs");
    // Built into a directory of its own under the (ignored) dist directory, so the bundle resolves its dependencies
    // as an installed one does; removed afterwards.
    const dist = path.join(REPO, "packages/toolkit/dist");
    const distExisted = existsSync(dist);
    mkdirSync(dist, { recursive: true });
    const out = mkdtempSync(path.join(dist, "c3-test-"));
    try {
      execFileSync(process.execPath, [path.join(REPO, "packages/toolkit/build.mjs"), out], { cwd: REPO, stdio: "pipe", timeout: 120_000 });
      const bundle = path.join(out, "poc.mjs");
      const shipped = path.join(out, "gated-supervise.mjs");
      expect(existsSync(bundle)).toBe(true);
      // The copy is the source, unchanged.
      expect(readFileSync(shipped).equals(readFileSync(path.join(REPO, "packages/runtime/src/gated-supervise.mjs")))).toBe(true);
      // The bundle resolves the supervisor relative to itself, and that is where the copy is.
      const text = readFileSync(bundle, "utf8");
      const references = text.match(/new URL\("\.\/gated-supervise\.mjs", import\.meta\.url\)/g) ?? [];
      expect(references).toHaveLength(1);
      expect(fileURLToPath(new URL("./gated-supervise.mjs", pathToFileURL(bundle)))).toBe(shipped);
      // No absolute path of this machine in the bundle (the supervisor beside it is the source file, byte for byte).
      expect(text).not.toContain(REPO);
      // The bundle loads and answers (its imports resolve, the supervisor reference included in the module graph).
      expect(execFileSync(process.execPath, [bundle, "--version"], { cwd: out, encoding: "utf8", timeout: 60_000 }).trim()).toBe(pkg.version);
      // The shipped copy, started the way the transport starts it, runs a tool to its end and confirms the group empty.
      const run = await startGated(process.execPath, ["-e", "process.exit(0)"], { cwd: out, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 20_000, supervisorFile: shipped });
      groups.push(run.identity.pgid);
      run.openGate();
      expect(await run.done).toEqual({ code: 0, groupConfirmedEmpty: true });
    } finally {
      rmSync(out, { recursive: true, force: true });
      // A dist directory this test created is removed again when nothing else is in it.
      if (!distExisted && readdirSync(dist).length === 0) rmdirSync(dist);
    }
  }, 180_000);
});

// ---------------------------------------------------------------------------------------------------------------
// poc mcp / poc serve: what `prepareRequester` hands the requester core
// ---------------------------------------------------------------------------------------------------------------

describe("poc mcp and poc serve: the wiring of the mode", () => {
  // `prepareRequester` refuses to start on a platform without a delivery binary; there this is reported as skipped.
  it.skipIf(platformRefusal() !== undefined)("starts whatever the witness says, creates new tasks in the configured mode, and gives each home the transport of its recorded mode", async () => {
    world = newWorld();
    const w = (witness = await startWitnessDouble());
    const dataDir = privateDir(path.join(scratch, "data"));
    const deliveryBin = standInDelivery();
    const base: PocConfig = {
      version: CONFIG_VERSION,
      witnessOrigin: w.origin,
      routerUrl: w.origin,
      fundingKeyFile: file("key", KEY),
      payerAddress: PAYER,
      routerAccessFile: file("access", JSON.stringify(ACCESS)),
      deliveryBin,
      deliverySha256: await sha256File(deliveryBin),
      deliverySource: "own",
      srsFile: file("srs.dat", "srs-stand-in", 0o644),
      witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "catalogue-1", seenAtMs: 1 },
    };
    const prepare = (config: PocConfig) => {
      writePrivateJson(configFile(dataDir), config);
      return prepareRequester(dataDir, { PATH: process.env["PATH"] }, (reason) => {
        throw new Error(`refused to start: ${reason}`);
      });
    };
    const requesterHome = privateDir(path.join(world.root, "re"));
    writeTaskModeOnce(requesterHome, RE);
    const legacyHome = privateDir(path.join(world.root, "legacy"));

    // A requester-executor configuration while the witness does not offer the mode: it starts, and says what such
    // tasks will meet. Nothing is changed and nothing but the description is asked.
    w.body = described(w.origin, "0");
    const before = JSON.stringify({ ...base, executionMode: RE }, null, 2);
    const withdrawn = await prepare({ ...base, executionMode: RE });
    expect(withdrawn.deps.modeFor?.()).toBe(RE);
    expect(withdrawn.summary).toContain(`new tasks in requester-executor mode (${MODE_DETAIL_TEXT.mode_not_offered}: paid calls of such tasks are refused mode_unavailable until that changes; they are never run in the other mode)`);
    expect(readFileSync(configFile(dataDir), "utf8")).toBe(`${before}\n`);
    expect(w.requests).toEqual(["GET /v1/witness"]);
    // Each home gets the transport of its own record, whatever the configuration says now.
    expect(withdrawn.deps.transportFor!(requesterHome)).toBeInstanceOf(RequesterExecutorTransport);
    expect(withdrawn.deps.transportFor!(legacyHome)).toBeInstanceOf(WitnessTransport);

    // The same configuration while the mode is offered.
    w.body = described(w.origin, "1");
    expect((await prepare({ ...base, executionMode: RE })).summary).toMatch(/new tasks in requester-executor mode$/);

    // A configuration written before the modes existed: witness-executor, and an existing requester-executor task
    // still gets its own transport.
    const legacy = await prepare(base);
    expect(legacy.deps.modeFor?.()).toBe(WE);
    expect(legacy.summary).toMatch(/new tasks in witness-executor mode$/);
    expect(legacy.deps.transportFor!(requesterHome)).toBeInstanceOf(RequesterExecutorTransport);
    expect(legacy.deps.transportFor!(legacyHome)).toBeInstanceOf(WitnessTransport);
    expect(w.counts).toMatchObject({ describe: 3, executions: 0, slots: 0, upgrades: 0, other: 0 });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review 1: a mode record that cannot be read, a record that is gone, and a start without the description
// ---------------------------------------------------------------------------------------------------------------

describe("a mode record that fails to read is `unreadable`, never an exception and never `absent`", () => {
  const notRoot = typeof process.getuid === "function" && process.getuid() !== 0;

  it.skipIf(!notRoot)("no permission to read it: the refusing transport, nothing asked of the witness", async () => {
    world = newWorld();
    const w = (witness = await startWitnessDouble());
    w.body = described(w.origin, "1");
    writeTaskModeOnce(world.home, RE);
    const record = path.join(world.home, TASK_MODE_FILE);
    chmodSync(record, 0o000);
    try {
      expect(readTaskMode(world.home)).toEqual({ state: "unreadable" });
      expect(writeTaskModeOnce(world.home, WE)).toEqual({ state: "unreadable" });
      const deps = toolkitDeps(w.origin, { now: world.now });
      const transport = transportForHome(deps)(world.home);
      expect(transport).not.toBeInstanceOf(WitnessTransport);
      expect(transport).not.toBeInstanceOf(RequesterExecutorTransport);
      expect(await planCall({ router: world.router, lab: world.lab, now: world.now, transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toEqual({ ok: false, stage: "capacity", reason: `execution_capacity:${MODE_UNREADABLE}`, signed: false });
      expect(world.router.counts.quote).toBe(0);
      expect(w.requests).toEqual([]);
    } finally {
      chmodSync(record, 0o600);
    }
    expect(readFileSync(record, "utf8")).toBe(recordOf(RE));
  });

  it("gone, replaced or failing between the first look and the read: unreadable", () => {
    const home = privateDir(path.join(scratch, "home"));
    const record = path.join(home, TASK_MODE_FILE);
    writeTaskModeOnce(home, RE);
    expect(readTaskMode(home, () => rmSync(record))).toEqual({ state: "unreadable" });
    // Only a first look that finds nothing is `absent`.
    expect(readTaskMode(home)).toEqual({ state: "absent" });
    writeTaskModeOnce(home, RE);
    expect(
      readTaskMode(home, () => {
        rmSync(record);
        mkdirSync(record);
      }),
    ).toEqual({ state: "unreadable" });
    rmSync(record, { recursive: true });
    writeTaskModeOnce(home, RE);
    expect(
      readTaskMode(home, () => {
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      }),
    ).toEqual({ state: "unreadable" });
    expect(readTaskMode(home)).toEqual({ state: "recorded", mode: RE });
  });

  describe("child inheritance", () => {
    const action = hireActionOf({ seq: 1 });
    const childTaskId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(action));
    for (const which of ["root", "child"] as const) {
      it.skipIf(!notRoot)(`a ${which} record without read permission is a TreeCorruptError, and the child is never run`, async () => {
        const d = await newDelegatedWorld();
        world = d.world;
        const root = new DelegatingWorker(ROOT_NAME);
        const child = new DelegatingWorker(CHILD_NAME);
        const ports = new DoublePorts(d, new Map([[CHILD_NAME, child]]));
        root.script = [{ hire: action }, "done"];
        child.script = ["done"];
        writeTaskModeOnce(d.world.home, RE);
        const home = which === "root" ? d.world.home : privateDir(childHomeOf(d.world.home, childTaskId));
        if (which === "child") writeTaskModeOnce(home, RE);
        chmodSync(path.join(home, TASK_MODE_FILE), 0o000);
        try {
          const failure = await runRoot(d, root, ports).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(failure).toBeInstanceOf(TreeCorruptError);
          expect((failure as TreeCorruptError).code).toBe(which === "root" ? "root_mode_unreadable" : "child_mode_differs");
          expect(ports.runs).toEqual([]);
          expect(d.world.router.counts.quote).toBe(0);
        } finally {
          chmodSync(path.join(home, TASK_MODE_FILE), 0o600);
        }
      });
    }
  });
});

describe("a requester-executor home whose mode record is gone is not run through the witness's executor", () => {
  const callDir = (home: string): string => privateDir(path.join(privateDir(path.join(home, "calls")), "1"));
  const traces: [string, (home: string) => void][] = [
    ["the home's cleanup marker", (home) => void writeFileSync(path.join(home, CLEANUP_MARKER_FILE), "{}")],
    ["the home's prove lock", (home) => void writeFileSync(path.join(home, PROVE_LOCK_FILE), "{}")],
    ["a session lock in a call directory", (home) => void writeFileSync(path.join(callDir(home), SESSION_LOCK_FILE), "{}")],
    ["a locally proved bundle", (home) => void writeFileSync(path.join(callDir(home), LOCAL_BUNDLE_FILE), "{}")],
    ["a run directory", (home) => void mkdirSync(path.join(callDir(home), `executor-run-${"a".repeat(32)}`))],
    ["a call record naming the transport", (home) => void writePrivateJson(path.join(callDir(home), "call.json"), { callNumber: 1, execution: { transport: "requester-executor", idempotencyKey: "a".repeat(32) } })],
    ["an execution record naming the transport", (home) => void writePrivateJson(path.join(callDir(home), "execution.json"), { transport: "requester-executor", idempotencyKey: "a".repeat(32) })],
  ];

  it("every trace only that mode leaves behind refuses the home; a home without one is witness-executor as before", async () => {
    world = newWorld();
    const w = (witness = await startWitnessDouble());
    w.body = described(w.origin, "1");
    const deps = toolkitDeps(w.origin, { now: world.now });
    const transportFor = transportForHome(deps);
    for (const [name, leave] of traces) {
      const home = privateDir(path.join(world.root, `gone-${name.replace(/[^a-z]/g, "-")}`));
      leave(home);
      expect(readTaskMode(home), name).toEqual({ state: "absent" });
      expect(requesterExecutorTraces(home), name).toBe(true);
      const transport = transportFor(home);
      expect(transport, name).not.toBeInstanceOf(WitnessTransport);
      expect(transport, name).not.toBeInstanceOf(RequesterExecutorTransport);
      expect(await transport.reserve({ profileId: "priv-a-x402-get", requestId: `dlg-task-1-1-${"c".repeat(32)}` }), name).toEqual({ ok: false, reason: MODE_UNREADABLE });
      // With its record the same home is simply a requester-executor home.
      writeTaskModeOnce(home, RE);
      expect(transportFor(home), name).toBeInstanceOf(RequesterExecutorTransport);
    }
    expect(w.requests).toEqual([]);

    // The other direction: homes of the old mode, with and without calls, have no such trace.
    const empty = privateDir(path.join(world.root, "legacy-empty"));
    const used = privateDir(path.join(world.root, "legacy-used"));
    writePrivateJson(path.join(callDir(used), "call.json"), { callNumber: 1, execution: { transport: "witness", idempotencyKey: "a".repeat(32), witnessOrigin: w.origin } });
    writePrivateJson(path.join(callDir(used), "execution.json"), { transport: "witness", idempotencyKey: "a".repeat(32), witnessOrigin: w.origin, lastState: "bundle_ready" });
    writeFileSync(path.join(callDir(used), "bundle.json"), "{}");
    const local = privateDir(path.join(world.root, "legacy-local"));
    writePrivateJson(path.join(callDir(local), "call.json"), { callNumber: 1 });
    for (const home of [empty, used, local, world.home]) {
      expect(requesterExecutorTraces(home), home).toBe(false);
      expect(transportFor(home), home).toBeInstanceOf(WitnessTransport);
    }
  });

  it("a real paid call of the mode is such a trace: after the record is removed, no new call and no slot request", async () => {
    world = newWorld();
    const w = (witness = await startWitnessDouble());
    w.body = described(w.origin, "1");
    writeTaskModeOnce(world.home, RE);
    const holding: RequesterTransport = { kind: "requester-executor", witnessOrigin: w.origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) };
    expect(await planCall({ router: world.router, lab: world.lab, now: world.now, transport: holding }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: true });
    const quotes = world.router.counts.quote;
    rmSync(path.join(world.home, TASK_MODE_FILE));
    const deps = toolkitDeps(w.origin, { now: world.now });
    const transport = transportForHome(deps)(world.home);
    expect(transport).not.toBeInstanceOf(WitnessTransport);
    expect(await planCall({ router: world.router, lab: world.lab, now: world.now, transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: false, stage: "capacity", reason: `execution_capacity:${MODE_UNREADABLE}`, signed: false });
    expect(world.router.counts.quote).toBe(quotes);
    expect(w.requests).toEqual([]);
    expect(existsSync(path.join(world.home, TASK_MODE_FILE))).toBe(false);
  });

  it("a sub-worker's home without a record under a root of that mode is refused; under a root of the old mode it is not", async () => {
    world = newWorld();
    const transportFor = transportForHome(toolkitDeps("http://127.0.0.1:9", { now: world.now }));
    const rootOf = (name: string): string => privateDir(path.join(world!.root, name));
    const childId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(hireActionOf({ seq: 1 })));
    const childOf = (root: string): string => privateDir(path.join(privateDir(path.join(root, "children")), childId));
    const recorded = rootOf("root-recorded");
    writeTaskModeOnce(recorded, RE);
    const traced = rootOf("root-traced");
    writeFileSync(path.join(traced, CLEANUP_MARKER_FILE), "{}");
    const broken = rootOf("root-broken");
    writeFileSync(path.join(broken, TASK_MODE_FILE), "{");
    for (const root of [recorded, traced, broken]) {
      const child = childOf(root);
      expect(childHomeOf(root, childId)).toBe(child);
      expect(requesterExecutorTraces(child), root).toBe(true);
      expect(transportFor(child), root).not.toBeInstanceOf(WitnessTransport);
    }
    const oldRecorded = rootOf("root-we");
    writeTaskModeOnce(oldRecorded, WE);
    for (const root of [oldRecorded, rootOf("root-legacy")]) {
      expect(requesterExecutorTraces(childOf(root)), root).toBe(false);
      expect(transportFor(childOf(root)), root).toBeInstanceOf(WitnessTransport);
    }
  });
});

describe("poc serve / poc mcp start and recover while the witness description cannot be read", () => {
  it.skipIf(platformRefusal() !== undefined)("a finished session is still proved after a restart, new hires are refused with a reason, and they work again without a restart once the description is back", async () => {
    // A requester-executor home with a paid call whose session finished (real clock: the restarted process has no test clock).
    world = newWorld();
    const f = (front = await startFrontDouble());
    const w = world;
    w.clock = Date.now();
    f.now = w.now;
    const mandate = parseMandate(mandateDoc({ createdAtMs: w.clock - 1_000, expiresAtMs: w.clock + 3_600_000 }));
    if (!mandate.ok) throw new Error(mandate.reason);
    writePrivateJson(path.join(w.home, "mandate.json"), mandate.value);
    writeTaskModeOnce(w.home, RE);
    const state = { available: true, recipient: RECIPIENT, reads: 0 };
    const describe: typeof fetch = (async () => {
      state.reads += 1;
      if (!state.available) throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify({ ...described(f.origin, "1"), routerRecipient: state.recipient }), { status: 200 });
    }) as typeof fetch;
    const first = transportForHome(toolkitDeps(f.origin, { now: w.now, fetch: describe }))(w.home) as RequesterExecutorTransport;
    const holding: RequesterTransport = { kind: "requester-executor", witnessOrigin: f.origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) };
    expect(await planCall({ router: w.router, lab: w.lab, now: w.now, transport: holding }, { home: w.home, handoffDir: w.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: true });
    const loaded = loadCall(w.home, 1)!;
    const canonical = canonicalFinalOrder(readFileSync(path.join(loaded.dir, "order_final.json")), "lab");
    if (!canonical.ok) throw new Error(canonical.reason);
    expect(await first.start(loaded.call, { ownerKey: loaded.ownerKey, finalOrder: canonical.value.bytes, idempotencyKey: readExecution(loaded.dir)!.idempotencyKey })).toEqual({ outcome: "started" });
    const done = readExecution(loaded.dir)!.session!;
    if (done.supervisor !== undefined) groups.push(done.supervisor.pgid);
    expect(done.state).toBe("session_done");

    // The requester restarts while the description cannot be read.
    state.available = false;
    const dataDir = privateDir(path.join(scratch, "data"));
    const deliveryBin = path.join(scratch, "delivery");
    const config: PocConfig = {
      version: CONFIG_VERSION,
      witnessOrigin: f.origin,
      routerUrl: f.origin,
      fundingKeyFile: file("key", w.fundingKey),
      payerAddress: w.payer,
      routerAccessFile: file("access", JSON.stringify(ACCESS)),
      deliveryBin,
      deliverySha256: await sha256File(deliveryBin),
      deliverySource: "own",
      srsFile: path.join(scratch, "control.json"),
      witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "catalogue-1", seenAtMs: 1 },
      executionMode: RE,
    };
    writePrivateJson(configFile(dataDir), config);
    const logged: string[] = [];
    const die = (reason: string): never => {
      throw new Error(`refused to start: ${reason}`);
    };
    let gateClock = 1_000_000;
    const start = () => prepareRequester(dataDir, { PATH: process.env["PATH"] }, die, { fetch: describe, now: () => gateClock, log: (line) => void logged.push(line) });
    const prepared = await start();
    const readsAtStart = state.reads;
    expect(prepared.deps.providers).toEqual([]);
    expect(prepared.summary).toContain("no paid APIs yet: the witness description cannot be read (witness_unreachable). New hires are refused until the witness description can be read and used; tasks that already exist are still recovered, verified and audited.");
    const opened = HireBudget.open(path.join(dataDir, "tasks"));
    if (!opened.ok) throw new Error("budget");
    const core = new RequesterCore({ ...prepared.deps, budget: opened.budget, baseDir: path.join(dataDir, "tasks") });
    try {
      expect(core.resumeTasks()).toEqual([]);

      // Recovery: the home's transport is still its mode's, and the finished session is proved here, asking nothing.
      const attaches = f.counts.attaches;
      const recovered = prepared.deps.transportFor!(w.home);
      expect(recovered).toBeInstanceOf(RequesterExecutorTransport);
      expect(await resumeSession(w.home, 1, recovered as RequesterExecutorTransport)).toBe("verify");
      const collected = await recovered.collect(loaded.call, { ownerKey: loaded.ownerKey });
      const proved = readExecution(loaded.dir)!.session!;
      if (proved.prove?.supervisor !== undefined) groups.push(proved.prove.supervisor.pgid);
      expect("bundle" in collected).toBe(true);
      expect(proved.state).toBe("bundle_ready");
      expect(f.counts.attaches).toBe(attaches);
      // The same transport refuses a NEW paid call of that home: the gate is in front of every quote.
      expect(await recovered.reserve({ profileId: "priv-a-x402-get", requestId: "r" })).toEqual({ ok: false, reason: NEW_WORK_REFUSED });
      expect(w.router.counts.quote).toBe(1);

      // New work is refused, with the reason, through both front ends; questions about existing tasks are not gated.
      const gated = gatedCore(core, prepared.newWork);
      const terms = { allowedApis: ["eth-snapshot"], perCallMax: "12000", totalMax: "12000", maxCalls: 1, expiresInMinutes: 15 };
      const refusal = { ok: false, error: NEW_WORK_REFUSED, detail: newWorkRefusal("the witness description cannot be read (witness_unreachable)") };
      expect(NEW_WORK_REFUSED).toBe("witness_description_unavailable");
      expect(await gated.listProviders()).toEqual(refusal);
      expect(await gated.createMandate(terms)).toEqual(refusal);
      expect(await gated.hireEns({ mandateId: "mandate-x", task: "t", name: "research.subetha-agents.eth" })).toEqual(refusal);
      for (const op of ["list_providers", "create_mandate", "hire_worker", "submit"]) expect(await answer(core, undefined, op, terms, prepared.newWork), op).toEqual(refusal);
      expect(await answer(core, undefined, "task_status", { taskId: "task-none" }, prepared.newWork)).not.toMatchObject({ error: NEW_WORK_REFUSED });
      expect(await gated.getResult("task-none")).not.toMatchObject({ error: NEW_WORK_REFUSED });
      // Even ungated, the core knows no paid API: no mandate, so no hire and no purchase.
      expect(core.createMandate(terms)).toMatchObject({ ok: false, error: "unknown_provider" });
      // The cooldown: all of those refusals were answered from the one failed read of the start.
      expect(state.reads).toBe(readsAtStart);
      // The wait doubles per failed read, from 2 s to at most 30 s: one read each at +2 s, +4 s, +8 s, +16 s, then every 30 s.
      expect([DESCRIPTION_RETRY_MIN_MS, DESCRIPTION_RETRY_MAX_MS, DESCRIPTION_FRESH_MS]).toEqual([2_000, 30_000, 30_000]);
      for (const wait of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        gateClock += wait - 1;
        const before = state.reads;
        expect(await gated.listProviders()).toEqual(refusal);
        expect(state.reads, `no read ${wait - 1} ms after a failure`).toBe(before);
        gateClock += 1;
        expect(await Promise.all([gated.listProviders(), gated.listProviders(), gated.createMandate(terms)])).toEqual([refusal, refusal, refusal]);
        expect(state.reads, `one read ${wait} ms after a failure`).toBe(before + 1);
      }

      // A description that comes back naming another Router recipient is not used.
      state.available = true;
      state.recipient = OTHER_PAYER;
      gateClock += DESCRIPTION_RETRY_MAX_MS;
      expect(await gated.createMandate(terms)).toMatchObject({ ok: false, error: NEW_WORK_REFUSED, detail: expect.stringContaining("the witness's Router recipient differs from the one trusted at setup") });
      expect(prepared.deps.providers).toEqual([]);
      // At a start, that is still a refusal to serve anything (as before).
      await expect(start()).rejects.toThrow("refused to start: the witness's Router recipient differs from the one trusted at setup; nothing is served.");

      // The description is back: the same process takes new work, and stops asking once the catalogue is known.
      state.recipient = RECIPIENT;
      gateClock += DESCRIPTION_RETRY_MAX_MS;
      expect(await gated.listProviders()).toMatchObject({ ok: true });
      expect(prepared.deps.providers.map((provider) => provider.id)).toEqual(["eth-snapshot"]);
      expect(await gated.createMandate(terms)).toMatchObject({ ok: true });
      expect(logged.some((line) => line.includes("the witness description is usable again"))).toBe(true);
      // A good answer is used for 30 s, then the description is read again: it is not a snapshot kept for good.
      const reads = state.reads;
      gateClock += DESCRIPTION_FRESH_MS - 1;
      expect(await answer(core, undefined, "list_providers", {}, prepared.newWork)).toMatchObject({ ok: true });
      expect(state.reads).toBe(reads);
      gateClock += 1;
      state.recipient = OTHER_PAYER;
      expect(await gated.createMandate(terms)).toMatchObject({ ok: false, error: NEW_WORK_REFUSED, detail: expect.stringContaining("Router recipient differs") });
      expect(state.reads).toBe(reads + 1);
      // The catalogue that is no longer vouched for is withdrawn from the core as well.
      expect(prepared.deps.providers).toEqual([]);
    } finally {
      await core.shutdown();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review 2: the gate is in front of every NEW purchase, also of resumed tasks and of sub-workers
// ---------------------------------------------------------------------------------------------------------------

describe("no new purchase while the witness description is unavailable, unusable or names another Router recipient", () => {
  const supported = platformRefusal() === undefined;
  const NOTHING = { quote: 0, sign: 0, purchase: 0 };

  /** A restarted requester (`prepareRequester`) whose witness is the counting double and whose description is scripted. */
  async function restarted() {
    const w = world!;
    const double = (witness ??= await startWitnessDouble());
    const state = { answer: "down" as "down" | "ok" | "empty_catalogue" | "other_recipient", reads: 0, clock: 1_000_000 };
    const describe: typeof fetch = (async () => {
      state.reads += 1;
      if (state.answer === "down") return new Response("{}", { status: 500 });
      const body = described(double.origin, "1");
      if (state.answer === "empty_catalogue") return new Response(JSON.stringify({ ...body, catalogue: { version: "c", profiles: [] } }), { status: 200 });
      return new Response(JSON.stringify({ ...body, routerRecipient: state.answer === "other_recipient" ? OTHER_PAYER : RECIPIENT }), { status: 200 });
    }) as typeof fetch;
    const base = toolkitDeps(double.origin);
    const dataDir = privateDir(path.join(scratch, "data"));
    const config: PocConfig = {
      version: CONFIG_VERSION,
      witnessOrigin: double.origin,
      routerUrl: double.origin,
      fundingKeyFile: existsSync(path.join(scratch, "key")) ? path.join(scratch, "key") : file("key", w.fundingKey),
      payerAddress: w.payer,
      routerAccessFile: existsSync(path.join(scratch, "access")) ? path.join(scratch, "access") : file("access", JSON.stringify(ACCESS)),
      deliveryBin: base.config.deliveryBin,
      deliverySha256: base.config.deliverySha256,
      deliverySource: "own",
      srsFile: base.config.srsFile,
      witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "catalogue-1", seenAtMs: 1 },
      executionMode: RE,
    };
    writePrivateJson(configFile(dataDir), config);
    const logged: string[] = [];
    const start = () =>
      prepareRequester(
        dataDir,
        { PATH: process.env["PATH"] },
        (reason) => {
          throw new Error(`refused to start: ${reason}`);
        },
        { fetch: describe, now: () => state.clock, log: (line) => void logged.push(line), mode: { now: w.now, ...(base.srsPin === undefined ? {} : { srsPin: base.srsPin }) } },
      );
    return { w, double, state, start, logged };
  }
  const plan = (transport: RequesterTransport, home = world!.home) => planCall({ router: world!.router, lab: world!.lab, now: world!.now, transport }, { home, handoffDir: world!.handoff, target: TARGET, trust: "lab-fixture-ca" });
  const bought = (): Record<string, number> => ({ quote: world!.router.counts.quote, sign: world!.router.counts.sign, purchase: world!.router.counts.purchase });

  for (const mode of [WE, RE] as const) {
    it.skipIf(!supported)(`${mode}: a task restarted with a sequence in planning buys nothing while the description is down; that sequence ends failed, the task goes on, and the next paid call passes once the description is back`, async () => {
      world = newWorld();
      const w = world;
      if (mode === RE) writeTaskModeOnce(w.home, RE);
      const worker = new DelegatingWorker(ROOT_NAME);
      worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
      const hire = (transport: RequesterTransport, extra: { shouldStop?: () => boolean; beforeCall?: () => Promise<void> } = {}) =>
        hireWorker({ router: w.router, lab: w.lab, transport, worker, now: w.now, sleep: w.sleep, ...extra }, { home: w.home, handoffDir: w.handoff, trust: "lab-fixture-ca", worker: worker.snapshot(), requester: w.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 });
      const seqStates = (): string[] => readHire(w.home)!.seqs.flatMap((seq) => seq.history.map((entry) => entry.state));

      // Before the restart: the worker asked for a paid call and the requester stopped before planning it.
      const before = await restarted();
      before.state.answer = "ok";
      before.state.clock += DESCRIPTION_RETRY_MAX_MS;
      let stop = false;
      const first = await hire((await before.start()).deps.transportFor!(w.home), { shouldStop: () => stop, beforeCall: async () => void (stop = true) });
      expect(first).toEqual({ ok: false, reason: "requester_stopping" });
      expect(seqStates()).toEqual(["received", "planning"]);
      expect(existsSync(path.join(w.home, "ledger.jsonl")) ? readFileSync(path.join(w.home, "ledger.jsonl"), "utf8") : "").not.toContain("call_reserved");
      expect(bought()).toEqual(NOTHING);
      const asked = before.double.requests.length;

      // The restart, while the description answers 500. Slots and the Router double would work.
      const { double, state, start, logged } = await restarted();
      state.answer = "down";
      const prepared = await start();
      const transport = prepared.deps.transportFor!(w.home);
      expect(transport).toBeInstanceOf(mode === RE ? RequesterExecutorTransport : WitnessTransport);
      const resumed = await hire(transport);
      // Nothing was quoted, signed or bought, and the witness was asked for nothing: no slot, no execution, no session.
      expect(bought()).toEqual(NOTHING);
      expect(double.requests.length).toBe(asked);
      expect(double.counts).toMatchObject({ executions: 0, upgrades: 0 });
      expect(readFileSync(path.join(w.home, "ledger.jsonl"), "utf8")).not.toContain("call_reserved");
      expect(logged.some((line) => line.includes(`paid call refused before any quote: ${NEW_WORK_REFUSED}`))).toBe(true);
      // What it is left in: that one sequence is final, failed before any payment (as any refused capacity is), and
      // was supplied to the worker as such; the task itself went on to its end.
      expect(seqStates()).toEqual(["received", "planning", "refused", "supplying", "supplied"]);
      expect(JSON.stringify(readHire(w.home)!.seqs[0]!.history)).toContain(`failed:capacity:execution_capacity:${NEW_WORK_REFUSED}`);
      expect(worker.supplied).toMatchObject([{ seq: 1, outcome: "failed" }]);
      expect(resumed.ok && resumed.ended).toBe("done");

      // The description is back: the same process (no restart) lets the next paid call of this home through.
      state.answer = "ok";
      state.clock += DESCRIPTION_RETRY_MAX_MS;
      const slots = double.counts.slots;
      expect(await prepared.deps.transportFor!(w.home).reserve({ profileId: "priv-a-x402-get", requestId: `dlg-task-1-2-${"d".repeat(32)}` })).toMatchObject({ ok: true });
      expect(double.counts.slots).toBe(mode === WE ? slots + 1 : slots);
    });
  }

  it.skipIf(!supported)("both modes, roots and sub-workers: a readable description with an unusable catalogue, or one that later names another recipient, refuses the purchase too", async () => {
    world = newWorld();
    const w = world;
    const witnessHome = w.home;
    const requesterHome = privateDir(path.join(w.root, "re"));
    writePrivateJson(path.join(requesterHome, "mandate.json"), JSON.parse(readFileSync(path.join(w.home, "mandate.json"), "utf8")));
    writeTaskModeOnce(requesterHome, RE);
    const childId = childTaskIdOf("task-1", "task-1", 1, hireActionSha256(hireActionOf({ seq: 1 })));
    const childOf = (root: string): string => {
      const child = privateDir(childHomeOf(root, childId));
      if (!existsSync(path.join(child, "mandate.json"))) {
        const inherited = readTaskMode(root);
        if (inherited.state === "recorded") writeTaskModeOnce(child, inherited.mode);
        writePrivateJson(path.join(child, "mandate.json"), JSON.parse(readFileSync(path.join(w.home, "mandate.json"), "utf8")));
      }
      return child;
    };
    const homes = [witnessHome, requesterHome, childOf(witnessHome), childOf(requesterHome)];
    const { double, state, start } = await restarted();
    const refusedEverywhere = async (prepared: Awaited<ReturnType<typeof start>>, why: string) => {
      for (const home of homes) {
        const transport = prepared.deps.transportFor!(home);
        expect(await plan(transport, home), `${why}: ${home}`).toEqual({ ok: false, stage: "capacity", reason: `execution_capacity:${NEW_WORK_REFUSED}`, signed: false });
      }
      expect(bought(), why).toEqual(NOTHING);
      expect(double.requests, why).toEqual([]);
    };

    // The description parses and advertises the mode, but its catalogue is unusable: the start succeeds, nothing is bought.
    state.answer = "empty_catalogue";
    const unusable = await start();
    expect(unusable.summary).toContain("the witness catalogue cannot be used (witness_catalogue_empty)");
    await refusedEverywhere(unusable, "catalogue unusable");

    // Another Router recipient at the start: nothing is served at all.
    state.answer = "other_recipient";
    await expect(start()).rejects.toThrow("the witness's Router recipient differs from the one trusted at setup; nothing is served.");

    // A good start, then the description names another recipient: the good answer is not kept for good.
    state.answer = "ok";
    const good = await start();
    expect(await good.deps.transportFor!(witnessHome).reserve({ profileId: "priv-a-x402-get", requestId: `dlg-task-1-1-${"e".repeat(32)}` })).toMatchObject({ ok: true });
    expect(double.requests).toEqual(["POST /v1/execution-slots"]);
    double.requests.length = 0;
    state.answer = "other_recipient";
    state.clock += DESCRIPTION_FRESH_MS;
    await refusedEverywhere(good, "recipient changed later");
    // And down again afterwards, then back: spending follows the description without a restart.
    state.answer = "down";
    state.clock += DESCRIPTION_RETRY_MAX_MS;
    await refusedEverywhere(good, "down later");
    state.answer = "ok";
    state.clock += DESCRIPTION_RETRY_MAX_MS;
    expect(await good.deps.transportFor!(childOf(witnessHome)).reserve({ profileId: "priv-a-x402-get", requestId: `dlg-task-1-1-${"f".repeat(32)}` })).toMatchObject({ ok: true });
    expect(await good.deps.transportFor!(childOf(requesterHome)).reserve({ profileId: "p", requestId: "r" })).toEqual({ ok: true });
  });
});

// A configuration with the mode fields is the same configuration to the reader (and one without them reads as before).
describe("the configuration's mode fields", () => {
  it("are optional, strictly typed, and absent means witness-executor", () => {
    const base = { version: CONFIG_VERSION, witnessOrigin: ORIGIN, routerUrl: ORIGIN, fundingKeyFile: "/k", payerAddress: PAYER, routerAccessFile: "/a", deliveryBin: "/d", deliverySha256: "0".repeat(64), srsFile: "/s", witness: { routerRecipient: RECIPIENT, executorVersion: "v", catalogueVersion: "c", seenAtMs: 1 } };
    expect(executionModeOf(parseConfig(base) as PocConfig)).toBe(WE);
    expect(parseConfig({ ...base, executionMode: RE })).toMatchObject({ executionMode: RE });
    expect(parseConfig({ ...base, executionMode: RE, acceptance: true })).toMatchObject({ acceptance: true });
    for (const bad of [{ executionMode: "local" }, { executionMode: "" }, { executionMode: null }, { acceptance: false }, { acceptance: "yes" }]) expect(parseConfig({ ...base, ...bad }), JSON.stringify(bad)).toBeUndefined();
  });
});

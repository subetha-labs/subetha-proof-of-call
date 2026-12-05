/**
 * E1 — integration on doubles (specs/requester-executor-tasks.md, section 5, E1; design 10).
 *
 * For the first time the pieces of lanes B and C run together (`requester-executor-harness.ts`): the real gateway and
 * Verifier front (B1, B2) behind a counting loopback relay, the real requester planning, transport, forwarder,
 * gated supervisor, verification and audit (C1, C2), the toolkit's mode selection and preflight (C3), with the
 * Router double, the B1 facts double, a counting Verifier double and the fake of the lab binary. Every counter the
 * tests assert on is kept outside the code under test.
 *
 *  - one verified call end to end, through the toolkit's transport of a requester-executor home;
 *  - RT-13 (end to end part): the description the REAL gateway serves at each stage is read by the 0.1.2 toolkit's
 *    reader and by today's; everything the requester sends goes to the one configured origin;
 *  - RT-22 end to end: replay after publication through the real front — the `101` lost on the way, a second delivery
 *    of the same request refused `rate_limited` (step 2) and `final_order_unavailable` (step 3) while the claim
 *    exists, and the control case (no claim: the view read answers 404 and the requester attaches again);
 *  - RT-26 end to end: the mode switched off during an attached session, a new attach refused, the view read served,
 *    the claim kept across a gateway restart and a re-enable; the stage sequence and `--acceptance` at `restricted`;
 *  - RT-12: a delegated child's call in this mode (the mode inherited), and a lost child session that stays charged.
 *
 * RT-8 with real process kills is `requester-executor-kill.test.ts`. RT-13's other part — the whole existing suite,
 * unchanged — is the full `npm test` run, not a test of this file.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, it } from "vitest";

import { auditCall } from "../../agents/requester/src/audit.js";
import { BudgetTree, CHILDREN_DIR, readTreeEvents, treeFile } from "../../agents/requester/src/budget-tree.js";
import { readTaskMode, TASK_MODE_FILE, writeTaskModeOnce, type ChildPorts } from "../../agents/requester/src/child-runner.js";
import { hireWorker, rootTermsOf, type HireDelegation, type HireResult } from "../../agents/requester/src/hire.js";
import { readLedger, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { callDirOf, loadMandate } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { LOCAL_BUNDLE_FILE, RequesterExecutorTransport } from "../../agents/requester/src/transport-requester-executor.js";
import { isChecksumAddress, isWitnessOrigin, sha256Hex, type TreeEvent } from "../../packages/protocol/src/index.js";
import { verdictNonClaims } from "../../agents/requester/src/verdict.js";
import { configFile } from "../../packages/toolkit/src/config.js";
import { transportForHome, type ModeDeps } from "../../packages/toolkit/src/mode.js";
import { ACCEPTANCE_REFUSAL, setup } from "../../packages/toolkit/src/setup.js";
import { parseWitnessDescription } from "../../packages/toolkit/src/witness-client.js";
import { CANARY } from "../fakes.js";
import { API, CHILD_NAME, DelegatingWorker, hireActionOf, ROOT_NAME } from "./delegated-helpers.js";
import { ACCESS, attachDiscipline, exchange, FAKE_EXECUTOR, gate, holdsMarker, MARKER, markerFiles, plaintextFiles, processesUnder, startWorld, waitFor, type E1World } from "./requester-executor-harness.js";

const RE = "requester-executor" as const;
const WE = "witness-executor" as const;
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

let w: E1World | undefined;
afterEach(async () => {
  await w?.close();
  w = undefined;
});

const verdicts = (world: E1World, home?: string): Extract<LedgerLine, { type: "call_verdict" }>[] => world.ledger(home).filter((line): line is Extract<LedgerLine, { type: "call_verdict" }> => line.type === "call_verdict");

/** A stand-in for the delivery binary: answers `capabilities`; everything else is the fake executor (C1's contract). */
function standInDelivery(world: E1World): string {
  const file = path.join(world.root, "delivery");
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"tls_modes":["proxy"]}'; exit 0; fi\nexec "${process.execPath}" "${FAKE_EXECUTOR}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** The toolkit's dependencies for the transport of a home, against this world's witness (stand-in binary and SRS pins). */
function toolkitDeps(world: E1World, logged: string[]): ModeDeps {
  const deliveryBin = standInDelivery(world);
  return {
    config: { witnessOrigin: world.origin, payerAddress: world.r.payer, deliveryBin, deliverySha256: sha256(readFileSync(deliveryBin)), srsFile: world.controlFile },
    access: ACCESS,
    signText: (text) => signPersonalWithKey(world.r.fundingKey, text),
    platform: "darwin-arm64",
    srsPin: { sha256: sha256(readFileSync(world.controlFile)), bytes: readFileSync(world.controlFile).length },
    log: (line) => void logged.push(line),
    now: world.r.now,
  };
}

/**
 * The reader of the toolkit released before this increment (0.1.2), as it was: named fields only. Copied from
 * `tests/requester-remote/requester-executor-toolkit.test.ts` (which copied `parseWitnessDescription` at 0.1.2).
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

/** What must hold after any call of this file: no process left, no plaintext or payment header on R or the witness. */
async function nothingLeft(world: E1World): Promise<void> {
  // E-4 on the wire, for every call of every home: its own nonce, and a retry only right after a `404 session_not_found`.
  for (const home of world.homes()) {
    const calls = path.join(home, "calls");
    if (!existsSync(calls)) continue;
    for (const entry of readdirSync(calls)) if (/^[0-9]+$/.test(entry)) attachDiscipline(world, Number(entry), home);
  }
  await waitFor(async () => (await processesUnder(world.root)).length === 0, "no supervisor or binary left", 30_000);
  // Every file under the world's root (homes, hand-off directory, the witness's data and run directories), except the
  // fake executor's control file, which carries the marker by design.
  expect(plaintextFiles(world)).toEqual([]);
  // The witness keeps no plaintext and no payment header in its records, its run directory or its log.
  expect(markerFiles([world.dataDir, path.join(world.root, "witness-run")], [CANARY.bearer])).toEqual([]);
  expect(world.logs.filter((line) => holdsMarker(line, [MARKER, CANARY.bearer]))).toEqual([]);
}

// ---------------------------------------------------------------------------------------------------------------
// One verified call
// ---------------------------------------------------------------------------------------------------------------

describe("one call in requester-executor mode, end to end (real gateway and front, real requester and toolkit)", () => {
  it("is bought once, attached once, run here, proved here, bound to the Router's attested digest, verified, and audits clean", async () => {
    w = await startWorld();
    expect(writeTaskModeOnce(w.home, RE)).toEqual({ state: "recorded", mode: RE });
    const logged: string[] = [];
    const transport = transportForHome(toolkitDeps(w, logged))(w.home);
    expect(transport).toBeInstanceOf(RequesterExecutorTransport);

    expect(await w.plan(transport)).toMatchObject({ ok: true, execution: "started" });
    const verified = await w.verify(transport);
    expect(verified).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true, unverifiedReason: null, proofCheck: { by: "requester", verifiedBundleBeforeDecrypt: true } } });
    if (!verified.ok) return;
    expect(verified.verdict.nonClaims).toEqual([...verdictNonClaims("requester-executor")]);
    expect(logged).toEqual([]);

    // Money: one quote, one inbound payment signed, one purchase.
    expect(w.purchased).toEqual(["pay-1"]);
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1, attest: 1 });
    // The witness: the toolkit read the description (preflight), then exactly one attach; nothing else, and no execution.
    expect(w.relay.kinds()).toEqual(["describe", "attach"]);
    expect(w.dials).toEqual([w.verifier.address]);
    // The Verifier: one accept; what reached it is exactly what the binary sent, and the witness's record says so.
    expect(w.verifier.accepts).toBe(1);
    expect(w.verifier.received).toEqual([`HELLO ${MARKER}\n`]);
    expect(w.verifier.bytesToVerifier).toBe(Buffer.byteLength(`HELLO ${MARKER}\n`));
    expect(w.record("pay-1")).toMatchObject({ state: "closed", bytes: { toVerifier: w.verifier.bytesToVerifier, fromVerifier: w.verifier.bytesFromVerifier } });
    // The binary: one session, one proof.
    expect(w.starts("executor-session")).toHaveLength(1);
    expect(w.starts("executor-prove")).toHaveLength(1);
    // The bundle R published is the one the Router attested.
    const published = readFileSync(path.join(callDirOf(w.home, 1), LOCAL_BUNDLE_FILE));
    expect(w.r.router.attested.get("pay-1")).toBe(sha256Hex(published));
    expect(w.session()).toMatchObject({ state: "bundle_ready", attachAttempts: 1, bundleSha256: sha256Hex(published) });
    expect(w.runDirs()).toEqual([]);

    // The authenticated view read through the real front.
    const view = await w.view();
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ paymentId: "pay-1", state: "closed", witness: { origin: w.origin } });

    // E-8: the read-only audit, from R's records alone.
    const reservation = w.ledger().find((line): line is Extract<LedgerLine, { type: "call_reserved" }> => line.type === "call_reserved")!;
    const audited = await auditCall(w.r.lab, w.home, reservation, w.ledger());
    expect(audited.audit).toMatchObject({ derivedVerified: true, savedVerified: true, ledgerVerified: true, disagreements: [] });

    await nothingLeft(w);
  });
});

describe("a session longer than Node's 30 s HTTP request timeout (B1's carry-over to E1)", () => {
  it(
    "an upgraded stream is not ended by the listener's request timeout: the session of more than 30 s of real time completes and is verified",
    async () => {
      w = await startWorld();
      // Traffic every 5 s keeps the front's idle timer (30 s) from ending it; WELCOME only after 35 s of real time.
      w.verifier.trickle = { everyMs: 5_000, forMs: 35_000 };
      const started = Date.now();
      expect(await w.plan(w.transport())).toMatchObject({ ok: true, execution: "started" });
      // A lower bound only: the session cannot have ended before the Verifier's WELCOME.
      expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
      expect(await w.verify(w.transport())).toMatchObject({ ok: true, verdict: { verified: true } });
      expect(w.record("pay-1")).toMatchObject({ state: "closed", bytes: { toVerifier: w.verifier.bytesToVerifier, fromVerifier: w.verifier.bytesFromVerifier } });
      expect(w.verifier.bytesFromVerifier).toBeGreaterThan("WELCOME\n".length);
      expect(w.verifier.accepts).toBe(1);
      await nothingLeft(w);
    },
    120_000,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// RT-13: the description the real gateway serves, and one origin
// ---------------------------------------------------------------------------------------------------------------

describe("RT-13 (end to end): the real gateway's description at every stage", () => {
  it("is read by the 0.1.2 reader with the same named fields, and by today's reader with the stage's modes", async () => {
    const listed = privateKeyToAccount(generatePrivateKey()).address;
    w = await startWorld({ stage: "off", payers: [listed] });
    const expected: Record<"off" | "restricted" | "on", { modes: string[]; restricted?: { modes: string[]; profiles: string[]; payers: string[] } }> = {
      off: { modes: [WE] },
      restricted: { modes: [WE], restricted: { modes: [RE], profiles: [], payers: [listed] } },
      on: { modes: [WE, RE] },
    };
    let named: Record<string, unknown> | undefined;
    for (const stage of ["off", "restricted", "on"] as const) {
      w.setStage(stage);
      const described = await w.http("GET", "/v1/witness", {});
      expect(described.status).toBe(200);
      const old = parse012(described.body, w.origin);
      expect(old.ok, stage).toBe(true);
      if (!old.ok) return;
      // The named fields are the same at every stage: what changed is invisible to the 0.1.2 reader.
      if (named === undefined) named = old.value;
      else expect(old.value).toEqual(named);
      const body = described.body as Record<string, unknown>;
      // Witness design 4.7 (amended 2026-12-06): the real gateway's retention members, the same at every stage.
      expect(body["retention"], stage).toEqual({ bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, recordDays: 90, recordMinDays: 90, recordsEvicted: false, nonTerminalRecordsEvicted: false });
      expect(body["modes"], stage).toEqual(expected[stage].modes);
      expect("modesRestricted" in body, stage).toBe(stage === "restricted");
      expect("restricted" in body, stage).toBe(stage === "restricted");
      const parsed = parseWitnessDescription(described.body, w.origin);
      expect(parsed.ok, stage).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.executionModes, stage).toMatchObject({ ok: true, modes: expected[stage].modes, ...(expected[stage].restricted === undefined ? {} : { restricted: expected[stage].restricted }) });
    }
    // The test's reads went to the listener directly; nothing else was sent to the witness origin.
    expect(w.relay.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-22 end to end: replay after publication
// ---------------------------------------------------------------------------------------------------------------

describe("RT-22 (end to end): replay after publication, through the real front", () => {
  it("the 101 lost on the way: the claim and the accept are consumed, the view read finds the record, nothing is attached again", async () => {
    w = await startWorld();
    w.relay.plans.push({ kind: "drop_answer" });
    expect(await w.plan(w.transport())).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:session_exists", signed: true });
    // The witness answered 101 (the relay saw it); the requester never did.
    expect(w.relay.requests[0]!.answers).toEqual([expect.stringMatching(/^HTTP\/1\.1 101 /)]);
    expect(w.relay.kinds()).toEqual(["attach", "view"]);
    expect(w.session()).toMatchObject({ state: "failed:session_exists", attachAttempts: 1, lastView: { paymentId: "pay-1" } });
    expect(await w.verify(w.transport())).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_exists" } });
    expect(w.verifier.accepts).toBe(1);
    expect(w.verifier.bytesToVerifier).toBe(0);
    expect(w.starts()).toEqual([]);
    expect(await w.resume(w.transport())).toEqual({ action: "decided" });
    expect(w.relay.count("attach")).toBe(1);
    expect(w.purchased).toEqual(["pay-1"]);
    await nothingLeft(w);
  });

  for (const code of ["rate_limited", "final_order_unavailable"] as const) {
    it(`a second delivery of the same request is refused ${code} while the claim exists: the requester reads the view, finds the record, attaches no more`, async () => {
      w = await startWorld();
      const world = w;
      const replays: string[] = [];
      world.relay.plans.push({
        kind: "duplicate",
        between: async (head) => {
          if (code === "rate_limited") {
            // The same signed request, replayed by the network until the address limit (step 2) answers for it.
            for (let attempt = 0; attempt < 12 && replays.at(-1) !== "rate_limited"; attempt += 1) {
              const replayed = await exchange(world.relay.backendPort(), head);
              replays.push(String((replayed.body as { error?: unknown } | undefined)?.error));
            }
            expect(replays.at(-1)).toBe("rate_limited");
            // Every replay before the limit met the claim; none reached the Verifier.
            expect(new Set(replays.slice(0, -1))).toEqual(new Set(["session_exists"]));
          } else {
            // The Router's facts cannot be read now (step 3).
            world.facts.unreachable = true;
          }
        },
        beforeAnswer: () => {
          world.facts.unreachable = false;
        },
      });
      expect(await world.plan(world.transport())).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:session_exists", signed: true });
      expect(world.relay.requests[0]!.answers).toEqual([expect.stringMatching(/^HTTP\/1\.1 101 /), expect.stringMatching(code === "rate_limited" ? /^HTTP\/1\.1 429 / : /^HTTP\/1\.1 503 /)]);
      // R: one attach (its refusal was attempt-neutral), then the view read; never another attach.
      expect(world.relay.kinds()).toEqual(["attach", "view"]);
      expect(world.session()).toMatchObject({ state: "failed:session_exists", attachAttempts: 1, lastView: { paymentId: "pay-1" } });
      expect(await world.verify(world.transport())).toMatchObject({ ok: true, verdict: { verified: false, unverifiedReason: "execution_failed:session_exists" } });
      expect(world.verifier.accepts).toBe(1);
      expect(world.starts()).toEqual([]);
      expect(world.purchased).toEqual(["pay-1"]);
      await nothingLeft(world);
    });
  }

  it("control: the request lost before it arrived (no claim): the view read answers 404 and the same nonce is attached again, once", async () => {
    w = await startWorld();
    w.relay.plans.push({ kind: "drop_request" });
    expect(await w.plan(w.transport())).toMatchObject({ ok: true, execution: "started" });
    expect(w.relay.kinds()).toEqual(["attach", "view", "attach"]);
    expect(w.session()).toMatchObject({ state: "session_done", attachAttempts: 2 });
    expect(await w.verify(w.transport())).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(w.verifier.accepts).toBe(1);
    expect(w.starts("executor-session")).toHaveLength(1);
    expect(w.purchased).toEqual(["pay-1"]);
    await nothingLeft(w);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-26 end to end: rollback during a session
// ---------------------------------------------------------------------------------------------------------------

describe("RT-26 (end to end): the mode switched off during an attached session", () => {
  it("the session finishes and is verified; a new attach gets 503 mode_off; the view read answers; the claim survives a restart and a re-enable", async () => {
    w = await startWorld({ stage: "on" });
    const world = w;
    const welcome = gate();
    world.verifier.holdWelcome = welcome.wait;
    const transport = world.transport();
    const first = world.plan(transport);
    // The session is attached and the binary's first line reached the Verifier.
    await waitFor(() => world.verifier.received[0]?.includes("\n") === true, "the attached session's first line", 30_000);
    expect(world.record("pay-1")?.state).toBe("attached");

    // Off, with the session attached.
    world.setStage("off");
    const described = await world.http("GET", "/v1/witness", {});
    expect((described.body as { modes: unknown }).modes).toEqual([WE]);
    // The view read is still served.
    expect(await world.view()).toMatchObject({ status: 200, body: { paymentId: "pay-1", state: "attached" } });
    // A new attach (another task's purchase, the same payer): refused `mode_off`, three times at most, each after a
    // view read that found no claim; nothing reaches the Verifier.
    const other = world.addHome("task-b");
    const before = world.relay.requests.length;
    expect(await world.plan(world.transport(other), other)).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:attach_attempts_exhausted", signed: true });
    expect(world.relay.kinds().slice(before)).toEqual(["attach", "view", "attach", "view", "attach", "view"]);
    // The gateway's own log: each of the three was refused `mode_off`.
    expect(world.logs.filter((line) => line.includes("\"session_refused\"")).map((line) => (JSON.parse(line) as { code: string }).code)).toEqual(["mode_off", "mode_off", "mode_off"]);
    expect(world.session(1, other)).toMatchObject({ state: "refused:attach_attempts_exhausted", attachAttempts: 3 });
    expect(world.record("pay-2")).toBeUndefined();
    expect(world.verifier.accepts).toBe(1);

    // The attached session finishes and is recorded.
    welcome.open();
    expect(await first).toMatchObject({ ok: true, execution: "started" });
    expect(await world.verify(transport)).toMatchObject({ ok: true, verdict: { verified: true } });
    expect(world.record("pay-1")).toMatchObject({ state: "closed", end: { reason: "peer_closed" } });

    // A restart of the gateway (still off), then the mode enabled again: the claim is kept.
    await world.restartGateway("off");
    expect(await world.view()).toMatchObject({ status: 200, body: { paymentId: "pay-1", state: "closed" } });
    world.setStage("on");
    const later = await exchange(world.relay.backendPort(), await world.attachHead(1));
    expect(later).toMatchObject({ status: 409, body: { error: "session_exists", view: { paymentId: "pay-1", state: "closed" } } });
    expect(await world.postExecution(1)).toMatchObject({ status: 409, body: { error: "session_exists" } });
    expect(await world.resume(transport)).toEqual({ action: "decided" });
    expect(world.verifier.accepts).toBe(1);
    expect(world.starts("executor-session")).toHaveLength(1);
    expect(world.purchased).toEqual(["pay-1", "pay-2"]);
    await nothingLeft(world);
  });

  it("stages 0 → restricted → 1 → 0: the description's restriction keys exactly when a restriction applies; setup refuses --acceptance for an unlisted payer", async () => {
    const listed = privateKeyToAccount(generatePrivateKey()).address;
    w = await startWorld({ stage: "off", payers: [listed] });
    const world = w;
    for (const stage of ["off", "restricted", "on", "off"] as const) {
      world.setStage(stage);
      const body = (await world.http("GET", "/v1/witness", {})).body as Record<string, unknown>;
      expect(body["modes"], stage).toEqual(stage === "on" ? [WE, RE] : [WE]);
      if (stage === "restricted") {
        expect(body["modesRestricted"]).toEqual([RE]);
        expect(body["restricted"]).toEqual({ modes: [RE], profiles: [], payers: [listed] });
      } else {
        expect(body).not.toHaveProperty("modesRestricted");
        expect(body).not.toHaveProperty("restricted");
      }
    }

    // At `restricted`, setup with --acceptance for this requester's payer (not on the list) is refused and writes nothing.
    world.setStage("restricted");
    const dataDir = path.join(world.root, "toolkit-data");
    const keyFile = path.join(world.root, "funding.key");
    writeFileSync(keyFile, world.r.fundingKey, { mode: 0o600 });
    const accessFile = path.join(world.root, "access.json");
    writeFileSync(accessFile, JSON.stringify(ACCESS), { mode: 0o600 });
    const srs = readFileSync(world.controlFile);
    const lines: string[] = [];
    const done = await setup({
      dataDir,
      dataDirGiven: true,
      requirePinned: false,
      platform: "darwin-arm64",
      nodeVersion: "v22.12.0",
      now: world.r.now,
      packagedDelivery: () => undefined,
      witnessOrigin: world.origin,
      fundingKeyFile: keyFile,
      routerAccessFile: accessFile,
      deliveryBin: standInDelivery(world),
      srsFile: world.controlFile,
      srsPin: { sha256: sha256(srs), bytes: srs.length },
      fetch: globalThis.fetch,
      selection: { mode: RE, acceptance: true },
      print: (line) => void lines.push(line),
    });
    expect(done).toBe(false);
    expect(lines.join("\n")).toContain(ACCEPTANCE_REFUSAL);
    expect(existsSync(configFile(dataDir))).toBe(false);
    expect(lines.join("\n")).not.toContain(world.r.fundingKey.slice(2));
    // Setup read the description from the configured origin.
    expect(world.relay.count("describe")).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-12: a delegated child call in this mode
// ---------------------------------------------------------------------------------------------------------------

/** Child ports over in-process worker doubles; a child's transport is the one of the mode its home records. */
class ModePorts implements ChildPorts {
  readonly runs: { readonly home: string; readonly record: string }[] = [];
  constructor(
    readonly world: E1World,
    readonly workers: Map<string, DelegatingWorker>,
  ) {}
  async resolve(name: string): ReturnType<ChildPorts["resolve"]> {
    const worker = this.workers.get(name);
    return worker === undefined ? { ok: false, reason: "ens_no_address" } : { ok: true, worker: worker.snapshot() };
  }
  async run(run: Parameters<ChildPorts["run"]>[0]): Promise<HireResult> {
    const mode = readTaskMode(run.home);
    if (mode.state !== "recorded" || mode.mode !== RE) throw new Error("the child's home does not record requester-executor mode");
    this.runs.push({ home: run.home, record: readFileSync(path.join(run.home, TASK_MODE_FILE), "utf8") });
    const { r } = this.world;
    return hireWorker(
      { router: r.router, lab: r.lab, transport: this.world.transport(run.home), worker: this.workers.get(run.worker.ensName)!, now: r.now, sleep: r.sleep, ...(run.shouldStop === undefined ? {} : { shouldStop: run.shouldStop }), ...(run.onAccepted === undefined ? {} : { onAccepted: run.onAccepted }) },
      { home: run.home, handoffDir: run.handoffDir, trust: "lab-fixture-ca", worker: run.worker, requester: r.payer, instruction: run.instruction, apis: run.apis, idleTimeoutMs: 120_000, delegation: run.delegation },
    );
  }
}

async function runDelegated(world: E1World): Promise<{ result: HireResult; ports: ModePorts; child: DelegatingWorker; childHome: string; events: TreeEvent[] }> {
  writeTaskModeOnce(world.home, RE);
  const root = new DelegatingWorker(ROOT_NAME);
  const child = new DelegatingWorker(CHILD_NAME);
  root.script = [{ hire: hireActionOf({ seq: 1 }) }, "done"];
  child.script = [{ seq: 1, apiId: API.id }, "done"];
  const ports = new ModePorts(world, new Map([[CHILD_NAME, child]]));
  const { r } = world;
  const delegation: HireDelegation = { terms: rootTermsOf(loadMandate(world.home)!, { maxChildren: 2, childNames: [CHILD_NAME] }), tree: BudgetTree.open(world.home, r.now), allowedNames: [CHILD_NAME], children: ports };
  const result = await hireWorker(
    { router: r.router, lab: r.lab, transport: world.transport(world.home), worker: root, now: r.now, sleep: r.sleep },
    { home: world.home, handoffDir: r.handoff, trust: "lab-fixture-ca", worker: root.snapshot(), requester: r.payer, instruction: "Report the ETH reference price, using a sub-worker.", apis: [API], idleTimeoutMs: 120_000, delegation },
  );
  const children = readdirSync(path.join(world.home, CHILDREN_DIR));
  expect(children).toHaveLength(1);
  return { result, ports, child, childHome: path.join(world.home, CHILDREN_DIR, children[0]!), events: readTreeEvents(treeFile(world.home)) };
}

/** The journal and the child's ledger agree on the one charged call; it is charged at every node of its path. */
function chargedOnce(world: E1World, childHome: string, events: readonly TreeEvent[]): void {
  const reserved = events.filter((event): event is Extract<TreeEvent, { type: "tree_reserved" }> => event.type === "tree_reserved");
  expect(reserved).toHaveLength(1);
  const line = reserved[0]!;
  const rootTaskId = (events[0] as Extract<TreeEvent, { type: "tree_root" }>).node.taskId;
  expect(line.path).toEqual([rootTaskId, path.basename(childHome)]);
  expect(line).toMatchObject({ paymentId: "pay-1", total: "11000" });
  const childLedger = readLedger(path.join(childHome, "ledger.jsonl"));
  const calls = childLedger.filter((entry): entry is Extract<LedgerLine, { type: "call_reserved" }> => entry.type === "call_reserved");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ callNumber: line.callNumber, orderId: line.orderId, quoteId: line.quoteId, paymentId: line.paymentId, intentSha256: line.intentSha256, total: line.total });
  // The root made no call of its own.
  expect(world.ledger().filter((entry) => entry.type === "call_reserved")).toEqual([]);
  const usage = BudgetTree.open(world.home, world.r.now).state.usage;
  expect(usage.get(rootTaskId)?.consumed).toBe(11_000n);
  expect(usage.get(path.basename(childHome))?.consumed).toBe(11_000n);
  expect(world.purchased).toEqual(["pay-1"]);
}

describe("RT-12: a delegated child's call in requester-executor mode", () => {
  it("the child's home inherits the root's mode record; its call is attached, run and proved here, and verified; journal and ledgers agree", async () => {
    w = await startWorld();
    const { result, ports, child, childHome, events } = await runDelegated(w);
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(ports.runs).toEqual([{ home: childHome, record: readFileSync(path.join(w.home, TASK_MODE_FILE), "utf8") }]);
    const childVerdicts = verdicts(w, childHome);
    expect(childVerdicts).toEqual([expect.objectContaining({ verified: true })]);
    expect(readFileSync(path.join(callDirOf(childHome, 1), "call.json"), "utf8")).toContain("\"transport\": \"requester-executor\"");
    expect(child.supplied).toHaveLength(1);
    chargedOnce(w, childHome, events);
    expect(w.relay.count("attach")).toBe(1);
    expect(w.verifier.accepts).toBe(1);
    expect(w.starts("executor-session")).toHaveLength(1);
    expect(w.starts("executor-prove")).toHaveLength(1);
    await nothingLeft(w);
  });

  it("a lost child session: not verified, never run again, and the call stays charged at the child and at the root", async () => {
    w = await startWorld();
    w.verifier.dropAfterHello = 1;
    const { result, child, childHome, events } = await runDelegated(w);
    expect(result).toMatchObject({ ok: true, ended: "done" });
    const childVerdicts = verdicts(w, childHome);
    expect(childVerdicts).toHaveLength(1);
    expect(childVerdicts[0]).toMatchObject({ verified: false });
    expect(childVerdicts[0]!.unverifiedReason).toMatch(/^execution_failed:/);
    expect(child.supplied).toHaveLength(1);
    chargedOnce(w, childHome, events);
    // One attach, one accept, one session start; nothing proved, nothing attested, nothing attached again.
    expect(w.relay.count("attach")).toBe(1);
    expect(w.verifier.accepts).toBe(1);
    expect(w.starts("executor-session")).toHaveLength(1);
    expect(w.starts("executor-prove")).toEqual([]);
    expect(w.r.router.counts.attest).toBe(0);
    expect(w.record("pay-1")?.state).toBe("closed");
    await nothingLeft(w);
  });
});

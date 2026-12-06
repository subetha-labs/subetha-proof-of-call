/**
 * WE1 — WET-20 and WET-15: inherited properties with worker-executor mode ON (specs/worker-executor-tasks.md, WE1;
 * design 13, the table "Inherited tests re-run in this mode"; requirements WU-1…WU-3).
 *
 * Part 1 — the inherited END-TO-END tests of the other modes, with this mode enabled at the witness: the whole of
 * `requester-executor-e2e.test.ts` (task E1: the real gateway and front, the requester-executor and witness-executor
 * paths, the stage sequence, delegated children) is imported here and run unchanged, with one difference: every
 * `WitnessGateway` built in this file's module graph whose configuration does not name the worker-executor stage
 * gets `workerExecutor: "restricted"` (today's highest stage; its default grant store). Its tests assert their own
 * modes' behaviour, so they show that switching this mode on changes nothing for them — with the exceptions listed at
 * `EXPECTED_TO_DIFFER` (a test that asserts the exact list of advertised modes sees the new entry, as designed; its
 * other assertions are covered by running it with the mode off, which is the full `npm test`).
 *
 * Part 2 — design 13's table "Inherited tests re-run in this mode", every row THROUGH this mode (the WE1 harness: the
 * real requester hire with `WorkerExecutorTransport`, the real worker service, executor and runner, the real witness):
 *
 * | Row | Where it is shown in this mode |
 * |---|---|
 * | Mandate, policy, quote check, budgets, ledger order, charged calls | here: a quote over the per-call maximum; another upstream recipient; a worker failing every call exhausts at most the mandate's budget (two paid at 11000 each, the third refused `total_cap_exceeded` before signing). `worker-executor-kill.test.ts`: the ledger order and one charge per call across every real kill. Another inbound asset and a target outside the mandate, refused before signing with this transport kind: the existing `tests/requester-remote/worker-executor-plan.test.ts` cases of "a quote … the policy must refuse" (WR2) |
 * | One session per purchase; claim durable before the dial; lapse; restart recovery of the session store | `worker-executor-e2e.test.ts` "one claim per purchase…" (second grantee attach, payer attach, witness execution after the claim; the uniform 404). Here: the claim durable before the dial; a lapse (the grant expires before the hand-over); a gateway restart between registration and attach (`final_order_unavailable`, no second registration); a gateway restart after a grantee session (registration, claim, session record and both views survive; a new attach refused) |
 * | Stream limits, destroy-on-end, idle and byte caps | here: the idle cap; the byte cap (`byte_cap`). `worker-executor-e2e.test.ts` first case: destroy-on-end (the Verifier's leg closed, the record `closed` / `peer_closed` with the bytes). Retained buffering above 256 KiB on the GRANTEE path: the existing `tests/witness/grant-admission.test.ts` "a direction found retaining more than 256 KiB ends a grantee's session" (WS1, the same front in this mode) |
 * | Supervisor containment, gate, environment allow-list, discarded output | here: a session descendant that ignores SIGTERM (failed `group_unconfirmed`, no proof, the group confirmed gone) and a proof descendant (ended with its group). `worker-executor-e2e.test.ts` first case: the binary's environment exactly PATH and DELIVERY_SRS_DAT, core limit 0, its output (which carries the marker) in no log. The gate (the binary never runs before the durable `gate_opened`; no gate with less than T_gate left): the existing `tests/worker-service/executor-run.test.ts` cases "each durable write precedes the action it guards…", "less than T_gate left when the 101 has arrived…", "exactly T_gate left…" (WK3, this mode's real runner) |
 * | R's independent verification, bundle binding, payer-decrypt before acceptance | `worker-executor-e2e.test.ts`: a bundle the Router does not attest (not verified, never attributed). Here: a failed proof; a failed decryption on the requester |
 * | Worker answer signature, transcript binding, supply timeout, restart answer | here: the answer v2 checked; the worker's supply timeout (its held response dropped, the task closed, the v2 answer signed without the late call; the call itself verified from the retained bundle); a worker restart during the call (the executor recovers the finished call, the fixed restart answer signed over acceptance v2 and the supplied row). The binding of supply v2 to the worker's own response (`responseSha256`) and of the v2 answer to the outcome rows: the existing `tests/worker-service/executor-tools.test.ts` "supply v2 and the CallPort" cases (WK2) |
 * | No downgrade, mode recorded per task | `worker-executor-old-worker.test.ts`; `worker-executor-e2e.test.ts` (stages, pause file, the description withdrawn, WT1's reconstruction and per-hire mode) |
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isChecksumAddress, isWitnessOrigin } from "../../packages/protocol/src/index.js";
import { readJson } from "../../packages/runtime/src/fsutil.js";
import { configFile } from "../../packages/toolkit/src/config.js";
import { ACCEPTANCE_REFUSAL, setup } from "../../packages/toolkit/src/setup.js";
import { parseWitnessDescription } from "../../packages/toolkit/src/witness-client.js";
import { ACCESS as E1_ACCESS, FAKE_EXECUTOR, startWorld, type E1World } from "./requester-executor-harness.js";
import { processesInGroups, processesUnder, startWeWorld, waitFor, type WeWorld } from "./worker-executor-harness.js";

vi.mock("../../witness/src/gateway.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../witness/src/gateway.js")>();
  class WithWorkerExecutor extends original.WitnessGateway {
    constructor(deps: ConstructorParameters<typeof original.WitnessGateway>[0]) {
      super(deps.config.workerExecutor === undefined ? { ...deps, config: { ...deps.config, workerExecutor: "restricted" } } : deps);
    }
  }
  return { ...original, WitnessGateway: WithWorkerExecutor };
});

/**
 * The inherited tests that assert the EXACT list of advertised modes at each requester-executor stage: with this mode
 * on, the description lists `worker-executor` too (in `modesRestricted` / `restricted.modes`), as designed (design 12;
 * WS2). They are skipped AS IMPORTED — reported as skipped — and run unchanged with the mode off in the full suite.
 * Every one of their assertions is restated below against the mode-enabled description, with only the expected mode
 * lists adapted ("RT-13 and RT-26, restated with worker-executor mode on"); the test "the description of the other
 * modes is unchanged" shows that the description differs from the mode-off one by exactly the worker-executor entries.
 */
export const EXPECTED_TO_DIFFER: readonly string[] = [
  "is read by the 0.1.2 reader with the same named fields, and by today's reader with the stage's modes",
  "stages 0 → restricted → 1 → 0: the description's restriction keys exactly when a restriction applies; setup refuses --acceptance for an unlisted payer",
];
beforeEach((context) => {
  if (EXPECTED_TO_DIFFER.includes(context.task.name)) context.skip();
});

// Part 1: the inherited end-to-end suite, registered in this file.
await import("./requester-executor-e2e.test.js");

// ---------------------------------------------------------------------------------------------------------------
// Part 2
// ---------------------------------------------------------------------------------------------------------------

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  const failures: unknown[] = [];
  for (const step of cleanups.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
});

// ---------------------------------------------------------------------------------------------------------------
// RT-13 and RT-26, restated with worker-executor mode on (the two skipped imported tests; only mode lists adapted)
// ---------------------------------------------------------------------------------------------------------------

const RE = "requester-executor" as const;
const WE = "witness-executor" as const;
const WX = "worker-executor" as const;
const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** E1's copy of the 0.1.2 reader (named fields only), as `requester-executor-e2e.test.ts` has it. */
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

/** E1's stand-in for the delivery binary: answers `capabilities`; everything else is the fake executor. */
function standInDelivery(world: E1World): string {
  const file = path.join(world.root, "delivery");
  writeFileSync(file, `#!/bin/sh\nif [ "$1" = capabilities ]; then echo '{"tls_modes":["proxy"]}'; exit 0; fi\nexec "${process.execPath}" "${FAKE_EXECUTOR}" "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("RT-13 and RT-26, restated with worker-executor mode on (only the expected mode lists adapted)", () => {
  /** What each requester-executor stage advertises with worker-executor at `restricted` for the same allow-list. */
  const expectedAt = (stage: "off" | "restricted" | "on", listed: string) => ({
    modes: stage === "on" ? [WE, RE] : [WE],
    modesRestricted: stage === "restricted" ? [RE, WX] : [WX],
    restricted: { modes: stage === "restricted" ? [RE, WX] : [WX], profiles: [], payers: [listed] },
  });

  it("RT-13: the real gateway's description at every stage is read by the 0.1.2 reader with the same named fields, and by today's reader with the stage's modes", async () => {
    const listed = privateKeyToAccount(generatePrivateKey()).address;
    const w = await startWorld({ stage: "off", payers: [listed] });
    cleanups.push(() => w.close());
    let named: Record<string, unknown> | undefined;
    for (const stage of ["off", "restricted", "on"] as const) {
      w.setStage(stage);
      const described = await w.http("GET", "/v1/witness", {});
      expect(described.status).toBe(200);
      const old = parse012(described.body, w.origin);
      expect(old.ok, stage).toBe(true);
      if (!old.ok) return;
      if (named === undefined) named = old.value;
      else expect(old.value).toEqual(named);
      const body = described.body as Record<string, unknown>;
      expect(body["retention"], stage).toEqual({ bundleDays: 7, bundleMaxBytes: 500 * 1024 * 1024, recordDays: 90, recordMinDays: 90, recordsEvicted: false, nonTerminalRecordsEvicted: false });
      const expected = expectedAt(stage, listed);
      expect(body["modes"], stage).toEqual(expected.modes);
      expect(body["modesRestricted"], stage).toEqual(expected.modesRestricted);
      expect(body["restricted"], stage).toEqual(expected.restricted);
      const parsed = parseWitnessDescription(described.body, w.origin);
      expect(parsed.ok, stage).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.value.executionModes, stage).toMatchObject({ ok: true, modes: expected.modes, restricted: expected.restricted });
    }
    expect(w.relay.requests).toEqual([]);
  });

  it("RT-26: stages 0 → restricted → 1 → 0, the restriction keys as each stage applies them; setup refuses --acceptance for an unlisted payer", async () => {
    const listed = privateKeyToAccount(generatePrivateKey()).address;
    const world = await startWorld({ stage: "off", payers: [listed] });
    cleanups.push(() => world.close());
    for (const stage of ["off", "restricted", "on", "off"] as const) {
      world.setStage(stage);
      const body = (await world.http("GET", "/v1/witness", {})).body as Record<string, unknown>;
      const expected = expectedAt(stage, listed);
      expect(body["modes"], stage).toEqual(expected.modes);
      expect(body["modesRestricted"], stage).toEqual(expected.modesRestricted);
      expect(body["restricted"], stage).toEqual(expected.restricted);
    }
    world.setStage("restricted");
    const dataDir = path.join(world.root, "toolkit-data");
    const keyFile = path.join(world.root, "funding.key");
    writeFileSync(keyFile, world.r.fundingKey, { mode: 0o600 });
    const accessFile = path.join(world.root, "access.json");
    writeFileSync(accessFile, JSON.stringify(E1_ACCESS), { mode: 0o600 });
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
    expect(world.relay.count("describe")).toBeGreaterThanOrEqual(1);
  });
});

async function world(options: Parameters<typeof startWeWorld>[0] = {}): Promise<WeWorld> {
  const w = await startWeWorld(options);
  cleanups.push(() => w.close());
  return w;
}

const verdictOf = (w: WeWorld): Record<string, unknown> | undefined => readJson(path.join(w.home, "calls", "1", "verdict.json")) as Record<string, unknown> | undefined;
const tools = (w: WeWorld, tool: string): number => w.worker!.calls.filter((call) => call.tool === tool).length;

describe("WET-20, mandate and quote checks through this transport: refused before signing exactly as in the other modes", () => {
  it("a quote over the per-call maximum: not signed, not bought, nothing registered or handed over", async () => {
    const w = await world();
    w.r.router.total = "20000";
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(w.registrations).toEqual([]);
    expect(tools(w, "execute_call")).toBe(0);
    expect(w.ledger().filter((line) => line.type === "call_reserved")).toEqual([]);
  }, 120_000);

  it("a quote paying another upstream recipient: not signed, not bought, nothing registered or handed over", async () => {
    const w = await world();
    w.r.router.tamperQuote = (quote) => {
      quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
      quote["private"]["outbound"]["payTo"] = "0x0000000000000000000000000000000000000bad";
    };
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 0, purchase: 0 });
    expect(w.registrations).toEqual([]);
    expect(tools(w, "execute_call")).toBe(0);
  }, 120_000);
});

describe("WET-20, one session per purchase with a grantee attach as the admitted request", () => {
  it("the claim is durable (the session record, grantee path) before the Verifier dial completes; one accept; verified", async () => {
    const w = await world();
    let release!: () => void;
    w.dialHold = new Promise<void>((resolve) => (release = resolve));
    const hire = w.hire();
    await waitFor(() => w.dials.length === 1, "the gateway's dial");
    // The dial is held: the record of the claim is already on disk, naming the grantee path and the worker's key.
    expect(w.record("pay-1")).toMatchObject({ path: "grantee", attachedBy: w.worker!.address });
    expect(w.verifier.accepts).toBeLessThanOrEqual(1);
    release();
    expect(await hire).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: true, attribution: { attributed: true } });
    expect(w.verifier.accepts).toBe(1);
    expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: true }]);
  }, 120_000);
});

describe("WET-20, stream limits on the grant stream path: the idle cap", () => {
  it("a session that goes idle is ended by the front; the worker's call fails, is cleaned up, and ends paid, not verified, never attributed, never repeated", async () => {
    const w = await world({ sessionIdleMs: 300 });
    // The Verifier never answers: the stream idles after the binary's first line.
    w.verifier.holdWelcome = new Promise<void>(() => undefined);
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(w.r.router.counts).toMatchObject({ purchase: 1 });
    expect(w.verifier.accepts).toBe(1);
    expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: true }]);
    expect(w.worker!.attaches).toHaveLength(1);
    expect(w.worker!.standIn.starts("executor-session")).toHaveLength(1);
    expect(w.worker!.standIn.starts("executor-prove")).toEqual([]);
    expect(w.record("pay-1")?.state).not.toBe("attached");
    expect(JSON.stringify(w.record("pay-1"))).toContain("idle");
  }, 120_000);
});

describe("WET-12 / WET-20, money: a worker that fails its call", () => {
  it("the binary's session fails: the call is paid once, not verified, never attributed, and not run again; the worker cleans up", async () => {
    const w = await world();
    w.worker!.standIn.control({ responseHex: Buffer.from("x").toString("hex"), session: { exit: 1 } });
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(w.r.router.counts).toMatchObject({ quote: 1, sign: 1, purchase: 1 });
    expect(w.ledger().filter((line) => line.type === "call_verdict")).toHaveLength(1);
    expect(tools(w, "execute_call")).toBe(1);
    expect(w.worker!.standIn.starts("executor-session")).toHaveLength(1);
    expect(w.registrations.filter((entry) => entry.status === 201)).toHaveLength(1);
  }, 120_000);
});

describe("WET-20, the worker's answer v2", () => {
  it("the requester checks the worker's signed answer over acceptance v2 and the outcome-only supplied rows", async () => {
    const w = await world();
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    if (!result.ok) throw new Error(result.reason);
    expect(result.verdict?.worker).toMatchObject({ address: w.worker!.address, acceptanceValid: true, answerSignatureValid: true });
    expect(readJson(path.join(w.home, "task-verdict.json"))).toMatchObject({ worker: { address: w.worker!.address, acceptanceValid: true, answerSignatureValid: true } });
    // What the worker signed over: its acceptance v2 and the outcome-only supplied rows (no response text).
    const stored = w.worker!.taskStore.all()[0]!;
    expect(stored.acceptance.text.startsWith("SubEtha Proof of Call - task acceptance v2\n")).toBe(true);
    expect(JSON.stringify(stored.supplied)).not.toContain("priceUsdcPerWeth");
  }, 120_000);
});

describe("WU-1…WU-3: the description of the other modes is unchanged with this mode on", () => {
  /** The description without what this mode adds (its mode entries); the origin differs per world. */
  const withoutThisMode = (body: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...body, origin: "<origin>" };
    const strip = (list: unknown): unknown => (Array.isArray(list) ? list.filter((mode) => mode !== "worker-executor") : list);
    out["modes"] = strip(out["modes"]);
    if ("modesRestricted" in out) {
      const left = strip(out["modesRestricted"]) as unknown[];
      if (left.length === 0) delete out["modesRestricted"];
      else out["modesRestricted"] = left;
    }
    if (typeof out["restricted"] === "object" && out["restricted"] !== null) {
      const restricted = { ...(out["restricted"] as Record<string, unknown>) };
      restricted["modes"] = strip(restricted["modes"]);
      if ((restricted["modes"] as unknown[]).length === 0) delete out["restricted"];
      else out["restricted"] = restricted;
    }
    return out;
  };
  for (const stage of ["off", "restricted", "on"] as const) {
    it(`requester-executor stage ${stage}: the description with worker-executor at restricted equals the one with it off, but for its own entries`, async () => {
      // One allow-list for both witnesses (each world has its own requester).
      const payers = [privateKeyToAccount(generatePrivateKey()).address];
      const off = await world({ worker: false, requesterStage: stage, workerStage: "off", payers });
      const on = await world({ worker: false, requesterStage: stage, workerStage: "restricted", payers });
      const a = (await off.http("GET", "/v1/witness", {})).body as Record<string, unknown>;
      const b = (await on.http("GET", "/v1/witness", {})).body as Record<string, unknown>;
      expect(JSON.stringify(b)).toContain("worker-executor");
      expect(withoutThisMode(b)).toEqual(withoutThisMode(a));
    }, 60_000);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// WET-20 rows through WorkerExecutorTransport (review round 1, MUST 1)
// ---------------------------------------------------------------------------------------------------------------

const RESPONSE_HEX = Buffer.from('{"data":{"priceUsdcPerWeth":"3120.55"}}', "utf8").toString("hex");
const ledgerOf = (w: WeWorld) => w.ledger();

describe("WET-20, budgets and charged calls: a worker that fails every call exhausts at most the mandate's budget", () => {
  it("three requests, every session failing: two calls paid (charged once each, not verified, never attributed); the third refused before signing by the budget; the total charged never exceeds the mandate", async () => {
    const w = await world({ brainCalls: 3 });
    w.worker!.standIn.control({ responseHex: RESPONSE_HEX, session: { exit: 1 } });
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    const reserved = ledgerOf(w).filter((line) => line.type === "call_reserved") as unknown as { total: string; paymentId?: string }[];
    const charged = reserved.reduce((sum, line) => sum + BigInt(line.total), 0n);
    // The mandate (tests/helpers.ts): totalMax 30000, perCallMaxTotal 12000, maxCalls 3; each call costs 11000.
    expect(charged).toBeLessThanOrEqual(30_000n);
    expect(reserved).toHaveLength(2);
    expect(w.r.router.counts).toMatchObject({ sign: 2, purchase: 2 });
    expect(new Set(w.purchased).size).toBe(w.purchased.length);
    const verdicts = ledgerOf(w).filter((line) => line.type === "call_verdict");
    expect(verdicts).toHaveLength(2);
    for (const line of verdicts) expect(line).toMatchObject({ verified: false, attributed: false });
    // The third request: refused before anything was signed (no reservation line, no inbound signature for it).
    expect(reserved.map((line) => line.total)).toEqual(["11000", "11000"]);
    expect(ledgerOf(w).filter((line) => line.type === "call_refused").map((line) => (line as { reason?: string }).reason)).toEqual(["total_cap_exceeded"]);
    // Every paid call ran once at the worker.
    expect(w.worker!.calls.filter((call) => call.tool === "execute_call")).toHaveLength(2);
    expect(w.worker!.standIn.starts("executor-session")).toHaveLength(2);
    expect(w.registrations.map((entry) => entry.status)).toEqual([201, 201]);
  }, 180_000);
});

describe("WET-20, one session per purchase: lapse and restart recovery on the grant path", () => {
  it("lapse: a registration answered too late for the hand-over — nothing handed over, the credential never leaves the requester, the grant lapses at the witness", async () => {
    const w = await world();
    let release!: () => void;
    w.registrationHold = new Promise<void>((resolve) => (release = resolve));
    const hire = w.hire();
    await waitFor(() => w.registrations.length === 1, "the registration made and its answer held");
    // The answer arrives after the grant's whole lifetime (at most 60 s, design 4).
    w.r.clock += 61_000;
    release();
    expect(await hire).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(String(verdictOf(w)?.["unverifiedReason"])).toContain("handover_deadline");
    expect(tools(w, "execute_call")).toBe(0);
    expect(w.granteeAttaches).toEqual([]);
    expect(w.verifier.accepts).toBe(0);
    expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
    const view = await w.http("GET", `/v1/verifier-grants/pay-1`, { "x-router-principal": "witness-judge", authorization: "Bearer witness-token", "x-router-owner-key": "CANARY-OWNER-KEY-91bc" });
    expect(view.body).toMatchObject({ status: "lapsed" });
  }, 120_000);

  it("gateway restart between registration and attach: the registration is kept, the owner's credentials are not — the grantee's attach gets final_order_unavailable, the call ends not verified, and nothing is registered again", async () => {
    const w = await world();
    let release!: () => void;
    w.registrationHold = new Promise<void>((resolve) => (release = resolve));
    const hire = w.hire();
    await waitFor(() => w.registrations.length === 1, "the registration made and its answer held");
    await w.restartGateway();
    release();
    expect(await hire).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(w.registrations.map((entry) => entry.status)).toEqual([201]);
    expect(w.granteeAttaches).toEqual([{ paymentId: "pay-1", ok: false, code: "final_order_unavailable" }]);
    expect(w.worker!.attaches).toEqual([{ paymentId: "pay-1", result: "final_order_unavailable" }]);
    expect(w.verifier.accepts).toBe(0);
    expect(w.worker!.standIn.starts("executor-session")).toEqual([]);
    expect(w.grants.read("pay-1")).toBeDefined();
  }, 120_000);

  it("gateway restart after a grantee session: the registration, the claim and the session record survive; the views read the same; a new attach is still refused", async () => {
    const w = await world();
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    const owner = { "x-router-principal": "witness-judge", authorization: "Bearer witness-token", "x-router-owner-key": "CANARY-OWNER-KEY-91bc" };
    const grantView = (await w.http("GET", "/v1/verifier-grants/pay-1", owner)).body;
    const sessionView = (await w.http("GET", "/v1/verifier-sessions/pay-1", owner)).body;
    const record = w.record("pay-1");
    await w.restartGateway();
    expect((await w.http("GET", "/v1/verifier-grants/pay-1", owner)).body).toEqual(grantView);
    expect((await w.http("GET", "/v1/verifier-sessions/pay-1", owner)).body).toEqual(sessionView);
    expect(w.record("pay-1")).toEqual(record);
    expect(grantView).toMatchObject({ status: "claimed", claim: { path: "grantee", attachedBy: w.worker!.address } });
    // The one claim stays consumed: the worker's key presenting the grant again is refused (no 101, nothing dialed).
    const accepts = w.verifier.accepts;
    const { encodeGranteeRequest, granteeSessionText, GRANTEE_REQUEST_VERSION } = await import("../../packages/protocol/src/index.js");
    const grantSha256 = w.grants.read("pay-1")!.grantSha256;
    const fields = { witnessOrigin: w.origin, paymentId: "pay-1", grantSha256, nonce: "f".repeat(32), expiresAtMs: w.r.now() + 30_000 };
    const header = encodeGranteeRequest({ version: GRANTEE_REQUEST_VERSION, paymentId: "pay-1", grantSha256, nonce: fields.nonce, expiresAtMs: fields.expiresAtMs, granteeSignature: await w.worker!.signer.signText(granteeSessionText(fields)) });
    const answer = await w.http("GET", "/v1/verifier-grants/pay-1/session", { connection: "Upgrade", upgrade: "subetha-verifier-grant-stream/1", "x-subetha-grant-session-request": header });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(w.verifier.accepts).toBe(accepts);
  }, 120_000);
});

describe("WET-20, stream limits on the grant stream path: the byte cap", () => {
  it("a session that forwards more than the cap is ended by the front (byte_cap); the call fails, is cleaned up, and ends not verified, never attributed", async () => {
    const w = await world({ sessionMaxBytesEachWay: 4 });
    const result = await w.hire();
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(w.record("pay-1")).toMatchObject({ end: { reason: "byte_cap" } });
    expect(w.worker!.standIn.starts("executor-prove")).toEqual([]);
    expect(w.r.router.counts).toMatchObject({ purchase: 1 });
    await waitFor(() => processesUnder(w.root).length === 0, "no process of the call");
  }, 120_000);
});

describe("WET-20, supervisor containment from the worker's executor (adversarial)", () => {
  it("the binary's session leaves a descendant that ignores SIGTERM: the session is failed (group_unconfirmed), no proof is started, the group is ended and confirmed gone before cleanup completes; not verified, never attributed", async () => {
    const w = await world();
    w.worker!.standIn.control({ responseHex: RESPONSE_HEX, session: { childSleepMs: 120_000, childIgnoresTerm: true } });
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    const record = w.worker!.executionStore.list().records[0]!;
    expect(record).toMatchObject({ state: "failed", failure: { stage: "session", reason: "group_unconfirmed" }, cleanup: "done" });
    expect(w.worker!.standIn.starts("executor-prove")).toEqual([]);
    // Containment: no member of the session's group is alive (the descendant included), and the slot is free.
    const groups = w.worker!.supervisors.map((entry) => entry.identity.pgid);
    expect(groups).toHaveLength(1);
    expect(processesInGroups(groups)).toEqual([]);
    expect(w.worker!.executionStore.slotHolder()).toBeUndefined();
  }, 120_000);

  it("the proof leaves a descendant (ordinary): ended with its group; the call is verified and attributed, and no member of either group is alive", async () => {
    const w = await world();
    w.worker!.standIn.control({ responseHex: RESPONSE_HEX, prove: { childSleepMs: 120_000 } });
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    const groups = w.worker!.supervisors.map((entry) => entry.identity.pgid);
    expect(groups).toHaveLength(2);
    expect(processesInGroups(groups)).toEqual([]);
    const record = w.worker!.executionStore.list().records[0]!;
    // The descendant ends with its group (it does not ignore the stop): the bundle stands and is verified.
    expect(record).toMatchObject({ state: "bundle_ready", cleanup: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: true, attribution: { attributed: true } });
  }, 120_000);
});

describe("WET-20, R's independent verification with a bundle returned by a worker", () => {
  it("a failed proof: the worker reports the failure; not verified, never attributed, charged once, no proof started again", async () => {
    const w = await world();
    w.worker!.standIn.control({ responseHex: RESPONSE_HEX, prove: { exit: 1 } });
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(w.worker!.standIn.starts("executor-prove")).toHaveLength(1);
    expect(w.r.router.counts).toMatchObject({ purchase: 1 });
    expect(existsSync(path.join(w.home, "calls", "1", "bundle.json"))).toBe(false);
  }, 120_000);

  it("a failed decryption on the requester: the worker's bundle is collected, the call is not verified and never attributed", async () => {
    const w = await world();
    w.r.lab.failOn = "payer-decrypt";
    expect(await w.hire()).toMatchObject({ ok: true, ended: "done" });
    expect(existsSync(path.join(w.home, "calls", "1", "bundle.json"))).toBe(true);
    expect(verdictOf(w)).toMatchObject({ verified: false, attribution: { attributed: false } });
    expect(existsSync(path.join(w.home, "calls", "1", "response.bin"))).toBe(false);
  }, 120_000);
});

describe("WET-20, the worker's supply timeout and restart answer, with acceptance, supply and answer v2", () => {
  it("supply timeout: the requester's supply comes after the worker's timeout — the worker drops its held response, closes the task and signs its v2 answer without that call; the call itself stays verified", async () => {
    // The worker's own supply timeout is a real timer: 8 s here (15 min by default).
    const w = await world({ supplyTimeoutMs: 8_000 });
    // Installed BEFORE the hire starts: the transport's pause between two polls of the call waits for this gate, so
    // the requester cannot collect (or supply) until the test releases it. The hire's own pauses are not held.
    let release!: () => void;
    const collectHold = new Promise<void>((resolve) => (release = resolve));
    const transportSleep = async (ms: number): Promise<void> => {
      await collectHold;
      await w.sleep(ms);
    };
    const hire = w.hire(w.modeDeps(transportSleep));
    const task = (): { closing?: string; result?: unknown } | undefined => w.worker!.taskStore.all()[0] as { closing?: string; result?: unknown } | undefined;
    // Readiness: the call was handed over and its execution has COMPLETED at the worker (the bundle recorded), so the
    // worker holds the response in memory — before its supply timeout fires.
    await waitFor(() => tools(w, "execute_call") === 1 && w.worker!.executionStore.list().records[0]?.state === "bundle_ready", "the completed execution", 60_000);
    expect(task()?.closing).toBeUndefined();
    expect(verdictOf(w)).toBeUndefined();
    // Expiry: the worker's timeout closes the task while the requester is held.
    await waitFor(() => task()?.closing === "supply_timeout" || task()?.result !== undefined, "the worker's supply timeout", 60_000);
    // The response the worker held for this call is gone from its memory.
    expect(w.worker!.executor.takeResponse("task-1", 1)).toBeUndefined();
    expect(verdictOf(w)).toBeUndefined();
    release();
    const result = await hire;
    if (!result.ok) throw new Error(result.reason);
    // The call itself: the bundle is still served after the task closed (retained), and it is verified and attributed.
    expect(verdictOf(w)).toMatchObject({ verified: true, attribution: { attributed: true } });
    await waitFor(() => task()?.result !== undefined, "the worker's signed result");
    // The worker's v2 answer was signed without the late call: no supplied row; the requester checked it.
    expect(w.worker!.taskStore.all()[0]!.supplied).toEqual([]);
    expect(result.verdict).toBeDefined();
    expect(result.verdict!.worker).toMatchObject({ acceptanceValid: true, answerSignatureValid: true });
  }, 180_000);

  it("restart answer: the worker restarts during the call; its executor recovers the finished call, the bundle is collected, and once supplied the task gets the fixed restart answer, signed over acceptance v2 and the supplied rows", async () => {
    const w = await world();
    let release!: () => void;
    w.worker!.executeHold = new Promise<void>((resolve) => (release = resolve));
    const hire = w.hire();
    await waitFor(() => tools(w, "execute_call") === 1, "the hand-over admitted");
    await w.worker!.executor.idle();
    await w.worker!.restart();
    w.worker!.executeHold = undefined;
    release();
    const result = await hire;
    expect(result).toMatchObject({ ok: true, ended: "done" });
    expect(verdictOf(w)).toMatchObject({ verified: true, attribution: { attributed: true } });
    const stored = w.worker!.taskStore.all()[0] as unknown as { result?: { answer?: string }; supplied: unknown[] };
    expect(stored.result?.answer).toContain("The worker restarted and could not finish the task.");
    expect(stored.supplied).toHaveLength(1);
    if (result.ok) expect(result.verdict?.worker).toMatchObject({ acceptanceValid: true, answerSignatureValid: true });
    expect(w.worker!.standIn.starts("executor-session")).toHaveLength(1);
    expect(w.worker!.standIn.starts("executor-prove")).toHaveLength(1);
  }, 180_000);
});

/**
 * WR1: the predicate "worker attributed" (design 8.3; WM-6; WET-11's predicate table, WA-2's cases) and the reason a
 * call ends without a bundle (design 8.1). Every case starts from the files a real run of the transport against the
 * doubles left in R's home; one piece of evidence is then removed or altered. Nothing here uses the network.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { attributionMissing, computeAttribution, noBundleReason, type Attribution } from "../../agents/requester/src/attribution.js";
import { executionFile } from "../../agents/requester/src/transport-local.js";
import { GRANT_VIEW_FILE, readWorkerExecution, WORKER_BUNDLE_FILE } from "../../agents/requester/src/worker-execution-port.js";
import { attributionLine, executionStatementText, grantViewBody, sha256Hex, WORKER_EXECUTOR_FORBIDDEN_PHRASES, type GrantView } from "../../packages/protocol/src/index.js";
import { readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { ACCEPTANCE_SHA256, granteeClaim, newBench, ORIGIN, ROUTER_RECIPIENT, TASK_ID, type Bench, type PreparedCall } from "./worker-executor-doubles.js";

const BUNDLE = Buffer.from('{"proof":"the-bundle-R-verified"}');
const OTHER_ADDRESS = getAddress("0x00000000000000000000000000000000000000aa");

let bench: Bench;
let prepared: PreparedCall;
let grantSha: string;
beforeEach(() => {
  bench = newBench();
});
afterEach(() => {
  bench.cleanup();
});

/**
 * One honest call: reserved, registered, handed over, a bundle and a statement returned, the witness's record of the
 * grantee's attach read and saved. `claim`: what the witness recorded (default: a session that closed).
 */
async function honestRun(options: { readonly claim?: (grantSha: string) => NonNullable<GrantView["claim"]> | undefined; readonly finish?: Parameters<Bench["worker"]["finish"]>[2] } = {}): Promise<void> {
  const transport = bench.transport();
  const reserved = await transport.reserve({ profileId: "profile-1", requestId: "request-1", worker: { seq: 1 } });
  if (!reserved.ok || reserved.slotId === undefined) throw new Error("reserve failed");
  prepared = bench.prepare({ slotId: reserved.slotId });
  const started = await transport.start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: prepared.finalOrder, idempotencyKey: prepared.idempotencyKey, slotId: reserved.slotId });
  if (started.outcome !== "started") throw new Error(`start: ${JSON.stringify(started)}`);
  grantSha = readWorkerExecution(prepared.callDir)!.grant!.sha256;
  await bench.worker.finish(1, BUNDLE, options.finish);
  const claim = options.claim === undefined ? granteeClaim(grantSha, bench.worker.address, bench.clock.ms) : options.claim(grantSha);
  if (claim !== undefined) bench.witness.claim(prepared.call.paymentId, claim);
  const collected = await transport.collect(prepared.call, { ownerKey: prepared.ownerKey });
  if (!("bundle" in collected) || !collected.bundle.equals(BUNDLE)) throw new Error("collect returned no bundle");
}
function attribution(overrides: Partial<Parameters<typeof computeAttribution>[0]> = {}): Attribution {
  return computeAttribution({ verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1, bundleSha256: sha256Hex(BUNDLE), ...overrides });
}
function editExecution(change: (raw: Record<string, any>) => void): void {
  const raw = readJson(executionFile(prepared.callDir)) as Record<string, any>;
  change(raw);
  writePrivateJson(executionFile(prepared.callDir), raw);
}
function savedView(): GrantView {
  return JSON.parse(readFileSync(path.join(prepared.callDir, GRANT_VIEW_FILE), "utf8")) as GrantView;
}
function saveView(view: GrantView): void {
  writeFileSync(path.join(prepared.callDir, GRANT_VIEW_FILE), grantViewBody(view));
}
const ATTRIBUTED: Attribution = { attributed: true, grant: true, sessionRecord: true, statement: true };
const not = (evidence: "grant" | "sessionRecord" | "statement", reason: string): Attribution => ({ ...ATTRIBUTED, attributed: false, [evidence]: false, reason });

describe("worker attributed: the case table (WA-2, WET-11)", () => {
  it("honest worker: verified and attributed, from the saved files alone", async () => {
    await honestRun();
    const asked = { worker: bench.worker.counts.asked, witness: bench.witness.counts.asked };
    expect(attribution()).toEqual(ATTRIBUTED);
    // Without the digest given, the saved bundle bytes are hashed.
    expect(computeAttribution({ verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1 })).toEqual(ATTRIBUTED);
    expect(attributionMissing(attribution())).toEqual([]);
    expect(attributionLine({ verified: true, attributed: true })).toBe("verified; worker attributed");
    // No network: nothing was asked of anyone.
    expect({ worker: bench.worker.counts.asked, witness: bench.witness.counts.asked }).toEqual(asked);
  });

  it("a call that is not verified is never attributed, whatever evidence is on disk", async () => {
    await honestRun();
    const result = attribution({ verified: false });
    expect(result).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" });
    // Not even a non-boolean truthy value passes for "verified".
    expect(attribution({ verified: "yes" as unknown as boolean }).attributed).toBe(false);
    expect(attribution({ verified: 1 as unknown as boolean }).reason).toBe("not_verified");
    expect(attributionLine({ verified: false, attributed: result.attributed })).toBe("not verified");
    // The protocol's line cannot be produced for "attributed" without "verified" either.
    expect(() => attributionLine({ verified: false, attributed: true })).toThrow();
  });

  it("never executed, withheld, restarted, a wrong or foreign bundle: not verified → not attributed (no evidence is consulted)", async () => {
    await honestRun();
    // Whatever made the call not verified (no bundle, another purchase's, a modified or re-serialized one, a failed
    // proof or decryption, a wrong Router digest or status), the verdict's `verified` is false and nothing else matters.
    rmSync(path.join(prepared.callDir, WORKER_BUNDLE_FILE));
    for (const bundleSha256 of [undefined, sha256Hex("another purchase's bundle"), sha256Hex(BUNDLE)]) {
      const input = { verified: false, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1, ...(bundleSha256 === undefined ? {} : { bundleSha256 }) };
      expect(computeAttribution(input)).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "not_verified" });
    }
  });
});

describe("evidence (c): the worker's statement", () => {
  it("missing from the record → statement_missing", async () => {
    await honestRun();
    editExecution((raw) => void delete raw["statement"]);
    const result = attribution();
    expect(result).toEqual(not("statement", "statement_missing"));
    expect(attributionLine({ verified: true, attributed: false, missing: attributionMissing(result) })).toBe("verified; worker not attributed (missing: statement)");
  });

  it("signed by another key (its own signer named, or the worker's address claimed) → statement_signer", async () => {
    await honestRun();
    const other = privateKeyToAccount(generatePrivateKey());
    const saved = readWorkerExecution(prepared.callDir)!.statement!;
    // The record holds the statement as structured evidence, never W's text: R rebuilds the 7.7 text itself.
    expect(saved).toEqual({ signer: bench.worker.address, signature: expect.stringMatching(/^0x[0-9a-f]{130}$/), acceptanceSha256: ACCEPTANCE_SHA256, bundleSha256: sha256Hex(BUNDLE) });
    const text = executionStatementText({ acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1, paymentId: prepared.call.paymentId, grantSha256: grantSha, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) });
    const signature = await other.signMessage({ message: text });
    editExecution((raw) => void (raw["statement"] = { ...saved, signer: other.address, signature }));
    expect(attribution()).toEqual(not("statement", "statement_signer"));
    editExecution((raw) => void (raw["statement"] = { ...saved, signature }));
    expect(attribution()).toEqual(not("statement", "statement_signer"));
    // The worker's own signature, over another text: not a signature of this statement.
    const elsewhere = await bench.worker.sign(`${text}\n`);
    editExecution((raw) => void (raw["statement"] = { ...saved, signature: elsewhere }));
    expect(attribution()).toEqual(not("statement", "statement_signer"));
    editExecution((raw) => void (raw["statement"] = saved));
    expect(attribution()).toEqual(ATTRIBUTED);
  });

  it("a damaged statement member fails the statement only: the intact grant and session record still count", async () => {
    await honestRun();
    const saved = readWorkerExecution(prepared.callDir)!.statement!;
    for (const damaged of [{ ...saved, signature: `0x${"00".repeat(64)}1b` }, { ...saved, signature: "not a signature" }, { ...saved, signer: "0xnot-an-address" }, { ...saved, bundleSha256: "zz" }, { ...saved, extra: 1 }, { text: "SubEtha Proof of Call - execution statement v1", signer: saved.signer, signature: saved.signature }, "a string", null]) {
      editExecution((raw) => void (raw["statement"] = damaged));
      // The transport's own reader still fails closed as a whole: it never acts on such a record.
      expect(readWorkerExecution(prepared.callDir)).toBeUndefined();
      expect(attribution(), JSON.stringify(damaged).slice(0, 60)).toEqual(not("statement", "statement_missing"));
    }
    // The same the other way round: a damaged grant member leaves a valid statement's own checks to the statement.
    editExecution((raw) => {
      raw["statement"] = saved;
      raw["grant"]["signature"] = "not a signature";
    });
    const result = attribution();
    expect(result.grant).toBe(false);
    expect(result.reason?.split(",")[0]).toBe("grant_missing");
  });

  it("naming another bundle digest → statement_digest, also when the worker signed that other text validly", async () => {
    await honestRun();
    const saved = readWorkerExecution(prepared.callDir)!.statement!;
    const other = sha256Hex("a bundle R did not verify");
    editExecution((raw) => void (raw["statement"] = { ...saved, bundleSha256: other }));
    expect(attribution()).toEqual(not("statement", "statement_digest"));
    const text = executionStatementText({ acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1, paymentId: prepared.call.paymentId, grantSha256: grantSha, outcome: "bundle", bundleSha256: other });
    const signature = await bench.worker.sign(text);
    editExecution((raw) => void (raw["statement"] = { ...saved, bundleSha256: other, signature }));
    expect(attribution()).toEqual(not("statement", "statement_digest"));
    // The same statement IS R's text when R verified that other bundle: the digest is the only difference.
    expect(attribution({ bundleSha256: other })).toEqual(ATTRIBUTED);
  });

  it("a statement bound to another task, seq or acceptance than the one asked about → statement_mismatch", async () => {
    await honestRun();
    expect(attribution({ taskId: "task-other" })).toEqual(not("statement", "statement_mismatch"));
    expect(attribution({ seq: 2 })).toEqual(not("statement", "statement_mismatch"));
    expect(attribution({ acceptanceSha256: "bd".repeat(32) })).toEqual(not("statement", "statement_mismatch"));
    expect(attribution({ acceptanceSha256: "not a digest" })).toEqual(not("statement", "statement_mismatch"));
    // A statement the transport rejected at collection is reported by its fixed code.
    editExecution((raw) => {
      delete raw["statement"];
      raw["statementRejected"] = "statement_other_call";
    });
    expect(attribution()).toEqual(not("statement", "statement_other_call"));
  });

  it("the saved bundle changed by one byte (no digest given) → the statement no longer names it; removed → bundle_missing", async () => {
    await honestRun();
    const file = path.join(prepared.callDir, WORKER_BUNDLE_FILE);
    const input = { verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1 };
    const bytes = readFileSync(file);
    bytes[3] = bytes[3]! ^ 1;
    writeFileSync(file, bytes);
    expect(computeAttribution(input)).toEqual(not("statement", "statement_digest"));
    rmSync(file);
    expect(computeAttribution(input)).toEqual(not("statement", "bundle_missing"));
  });
});

describe("evidence (b): the witness's session record, as R saved the view", () => {
  it("unreadable: no file, not JSON, a duplicated key, not a view → grant_view_unavailable", async () => {
    await honestRun();
    const file = path.join(prepared.callDir, GRANT_VIEW_FILE);
    const good = readFileSync(file, "utf8");
    for (const content of ["not json", good.replace('"status":"claimed"', '"status":"registered","status":"claimed"'), '{"status":"claimed"}', good.replace("subetha-grant-view-v1", "subetha-grant-view-v2"), `${good.slice(0, -1)},"extra":1}`]) {
      writeFileSync(file, content);
      expect(attribution(), content.slice(0, 40)).toEqual(not("sessionRecord", "grant_view_unavailable"));
    }
    rmSync(file);
    const result = attribution();
    expect(result).toEqual(not("sessionRecord", "grant_view_unavailable"));
    expect(attributionLine({ verified: true, attributed: false, missing: attributionMissing(result) })).toBe("verified; worker not attributed (missing: session record)");
  });

  it("the view could not be read when the bundle was collected → not attributed until a later read saves it", async () => {
    const transport = bench.transport();
    const reserved = await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } });
    const slotId = (reserved as { slotId: string }).slotId;
    prepared = bench.prepare({ slotId });
    await transport.start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: prepared.finalOrder, idempotencyKey: prepared.idempotencyKey, slotId });
    grantSha = readWorkerExecution(prepared.callDir)!.grant!.sha256;
    await bench.worker.finish(1, BUNDLE);
    bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms));
    // The registration's answer (status `registered`) is what is on disk; the view read at collection fails.
    bench.witness.lose.view.push("before");
    expect("bundle" in (await transport.collect(prepared.call, { ownerKey: prepared.ownerKey }))).toBe(true);
    expect(attribution()).toEqual(not("sessionRecord", "not_claimed"));
    // A later collect (the bundle is on disk; W is not asked) reads the view; the attribution then holds.
    const asked = bench.worker.counts.asked;
    expect("bundle" in (await bench.transport().collect(prepared.call, { ownerKey: prepared.ownerKey }))).toBe(true);
    expect(bench.worker.counts.asked).toBe(asked);
    expect(attribution()).toEqual(ATTRIBUTED);
  });

  it.each([
    ["a view from another origin", (view: GrantView): GrantView => ({ ...view, witness: { ...view.witness, origin: "https://other.example" } }), "grant_view_origin"],
    ["a view of another payment", (view: GrantView): GrantView => ({ ...view, paymentId: "pay_other" }), "grant_view_payment"],
    ["registered, never claimed", ({ claim: _claim, ...view }: GrantView): GrantView => ({ ...view, status: "registered" }), "not_claimed"],
    ["lapsed", ({ claim: _claim, ...view }: GrantView): GrantView => ({ ...view, status: "lapsed" }), "not_claimed"],
    ["the payer's own attach took the claim", (view: GrantView): GrantView => ({ ...view, claim: { path: "payer", state: "attached", attachedAtMs: view.registeredAtMs + 1 } }), "claim_path_payer"],
    ["a witness execution took the claim", (view: GrantView): GrantView => ({ ...view, claim: { path: "witness-executor" } }), "claim_path_witness_executor"],
    ["a grantee session under another grant digest", (view: GrantView): GrantView => ({ ...view, claim: { ...view.claim!, grantSha256: "99".repeat(32) } }), "claim_grant_digest"],
    ["attached by another key", (view: GrantView): GrantView => ({ ...view, claim: { ...view.claim!, attachedBy: OTHER_ADDRESS } }), "attached_by_other"],
    ["a grantee claim that failed before the dial (no attachedAtMs)", (view: GrantView): GrantView => ({ ...view, claim: granteeClaim(view.claim!.grantSha256!, view.claim!.attachedBy!, view.registeredAtMs + 1, "failed_before_dial") }), "not_attached"],
    ["a grantee claim still attaching", (view: GrantView): GrantView => ({ ...view, claim: { path: "grantee", grantSha256: view.claim!.grantSha256!, attachedBy: view.claim!.attachedBy!, nonce: "ab".repeat(16), state: "attaching" } }), "not_attached"],
  ])("verified, not attributed: %s", async (_name, change, reason) => {
    await honestRun();
    saveView(change(savedView()));
    const result = attribution();
    expect(result).toEqual(not("sessionRecord", reason));
    expect(attributionMissing(result)).toEqual(["session_record"]);
  });

  it("the registration's digest does not stand in for the session's: only the claim's own binding counts", async () => {
    await honestRun();
    const view = savedView();
    // The registration names R's grant, the session record names another: not attributed.
    saveView({ ...view, claim: { ...view.claim!, grantSha256: "99".repeat(32) } });
    expect(attribution().reason).toBe("claim_grant_digest");
    // The registration names another digest and grantee, the session record names R's grant and W: (b) holds.
    saveView({ ...view, grantSha256: "99".repeat(32), grantee: OTHER_ADDRESS });
    expect(attribution()).toEqual(ATTRIBUTED);
  });

  it.each(["attached", "closed", "peer_closed", "interrupted_after_dial"] as const)("the positive boundary: a grantee claim with attachedAtMs satisfies the predicate whatever came after (%s)", async (shape) => {
    await honestRun({ claim: (digest) => granteeClaim(digest, bench.worker.address, bench.clock.ms, shape) });
    expect(savedView().claim?.attachedAtMs).toBeDefined();
    expect(attribution()).toEqual(ATTRIBUTED);
  });
});

describe("evidence (a): the grant R recorded", () => {
  it("names a key other than the one pinned for the hire → grant_grantee (and the session record names another key too)", async () => {
    await honestRun();
    // The hire's pinned address is another one than the grant's grantee.
    const result = attribution({ workerAddress: OTHER_ADDRESS });
    expect(result.attributed).toBe(false);
    expect(result.grant).toBe(false);
    expect(result.reason?.split(",")[0]).toBe("grant_grantee");
    expect(attributionMissing(result)).toEqual(["grant", "session_record", "statement"]);
    // Only the grant differs (the record's grantee was changed; view and statement still name the pinned key).
    editExecution((raw) => void (raw["grant"]["grantee"] = ROUTER_RECIPIENT));
    const onlyGrant = attribution();
    expect(onlyGrant).toEqual(not("grant", "grant_grantee"));
    expect(attributionLine({ verified: true, attributed: false, missing: attributionMissing(onlyGrant) })).toBe("verified; worker not attributed (missing: grant)");
    expect(attribution({ workerAddress: "0xnot-an-address" })).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "worker_address_invalid,worker_address_invalid,worker_address_invalid" });
  });

  it("the grant text, its digest, or what it binds differs from call.json → grant_mismatch; the grant removed → grant_missing", async () => {
    await honestRun();
    const original = readJson(executionFile(prepared.callDir)) as Record<string, any>;
    const restore = (): void => writePrivateJson(executionFile(prepared.callDir), original);
    // One byte of the text (another payment): R's rebuilt text differs.
    editExecution((raw) => void (raw["grant"]["text"] = String(raw["grant"]["text"]).replace(prepared.call.paymentId, "pay_other")));
    expect(attribution().grant).toBe(false);
    expect(attribution().reason?.split(",")[0]).toBe("grant_mismatch");
    restore();
    editExecution((raw) => void (raw["grant"]["sha256"] = "ee".repeat(32)));
    expect(attribution().reason?.split(",")[0]).toBe("grant_mismatch");
    restore();
    editExecution((raw) => void (raw["grant"]["expiresAtMs"] = raw["grant"]["expiresAtMs"] + 1));
    expect(attribution().reason?.split(",")[0]).toBe("grant_mismatch");
    restore();
    // call.json no longer names the purchase the grant binds (each bound field in turn).
    const callFile = path.join(prepared.callDir, "call.json");
    const call = readJson(callFile) as Record<string, unknown>;
    for (const [field, value] of [["orderId", `${"0".repeat(32)}${"ff".repeat(16)}`], ["intentSha256", "aa".repeat(32)], ["finalOrderSha256", "bb".repeat(32)], ["paymentId", "pay_other"]] as const) {
      writePrivateJson(callFile, { ...call, [field]: value });
      expect(attribution().grant, field).toBe(false);
      expect(attribution().attributed, field).toBe(false);
    }
    writePrivateJson(callFile, call);
    expect(attribution({ witnessOrigin: "https://other.example" }).grant).toBe(false);
    expect(attribution()).toEqual(ATTRIBUTED);
    editExecution((raw) => void delete raw["grant"]);
    const missing = attribution();
    expect(missing.attributed).toBe(false);
    expect(missing.grant).toBe(false);
    expect(missing.reason?.split(",")[0]).toBe("grant_missing");
  });

  it("an unreadable execution record or call record fails every piece that rests on it, never throws", async () => {
    await honestRun();
    writeFileSync(executionFile(prepared.callDir), "{ not json");
    expect(attribution()).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_missing,claim_grant_digest,statement_missing" });
    rmSync(path.join(prepared.callDir, "call.json"));
    expect(attribution().attributed).toBe(false);
    expect(computeAttribution({ verified: true, callDir: path.join(bench.root, "nowhere"), workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: ACCEPTANCE_SHA256, taskId: TASK_ID, seq: 1 })).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_missing,grant_view_unavailable,statement_missing" });
  });
});

describe("what the result says and does not say (WD-3, WT-6)", () => {
  it("colluding workers: W's signatures on another executor's work still read 'attributed' — and no text says more than that", async () => {
    // Another machine ran the session; W's key signed the attach request and the statement. The evidence is the same.
    await honestRun();
    const result = attribution();
    expect(result).toEqual(ATTRIBUTED);
    const line = attributionLine({ verified: true, attributed: result.attributed, missing: attributionMissing(result) });
    expect(line).toBe("verified; worker attributed");
    const said = [line, JSON.stringify(result)].join("\n").toLowerCase();
    for (const phrase of [...WORKER_EXECUTOR_FORBIDDEN_PHRASES, "ran the session", "opened the session", "received", "executed", "machine"]) expect(said.includes(phrase), phrase).toBe(false);
  });

  it("every combination of missing evidence maps to its names, in the protocol's order", async () => {
    await honestRun();
    editExecution((raw) => {
      delete raw["statement"];
      raw["grant"]["grantee"] = ROUTER_RECIPIENT;
    });
    rmSync(path.join(prepared.callDir, GRANT_VIEW_FILE));
    const result = attribution();
    expect(result).toEqual({ attributed: false, grant: false, sessionRecord: false, statement: false, reason: "grant_grantee,grant_view_unavailable,statement_missing" });
    expect(attributionLine({ verified: true, attributed: false, missing: attributionMissing(result) })).toBe("verified; worker not attributed (missing: grant, session record, statement)");
  });
});

describe("noBundleReason (design 8.1): the claim's fate is the witness's to say", () => {
  const base: GrantView = { version: "subetha-grant-view-v1", paymentId: "pay_1_we", grantSha256: "11".repeat(32), grantee: OTHER_ADDRESS, expiresAtMs: 2_000, status: "registered", registeredAtMs: 1_000, witness: { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT } };
  it("maps every view, and the absence of one", () => {
    expect(noBundleReason(undefined)).toBe("attach_outcome_unknown");
    expect(noBundleReason(base)).toBe("no_session");
    expect(noBundleReason({ ...base, status: "lapsed" })).toBe("no_session");
    const claimed = (shape: Parameters<typeof granteeClaim>[3]): GrantView => ({ ...base, status: "claimed", claim: granteeClaim(base.grantSha256, OTHER_ADDRESS, 1_500, shape) });
    expect(noBundleReason(claimed("closed"))).toBe("no_bundle");
    expect(noBundleReason(claimed("peer_closed"))).toBe("no_bundle");
    expect(noBundleReason(claimed("attached"))).toBe("session_interrupted");
    expect(noBundleReason(claimed("interrupted_after_dial"))).toBe("session_interrupted");
    expect(noBundleReason(claimed("failed_before_dial"))).toBe("session_interrupted");
    expect(noBundleReason({ ...base, status: "claimed", claim: { path: "payer", state: "attaching" } })).toBe("claimed_by_other_path");
    expect(noBundleReason({ ...base, status: "claimed", claim: { path: "witness-executor" } })).toBe("claimed_by_other_path");
  });
});

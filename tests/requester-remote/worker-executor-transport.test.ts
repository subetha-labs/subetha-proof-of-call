/**
 * WR1: the worker-executor transport against scripted doubles of the worker and the witness (in-process; an injected
 * clock; no sleeps). WET-8 (requester side), WET-12 (the transport's latches, in-process; a restart is a NEW transport
 * instance over the same home, a crash between two durable steps an edited record), the reserve checks of design 9,
 * and WM-5 (no attach and no witness execution by R). Requests, registrations, hand-overs and admissions are counted
 * in the doubles, outside the code under test.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { recoverMessageAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A seam for one thing only: making time pass WHILE R reads its own order file (a slow disk), which no injected
 * dependency of the transport can do. Every other file read passes straight through.
 */
const slowDisk = vi.hoisted(() => ({ onOrderRead: undefined as undefined | (() => void) }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = (...args: Parameters<typeof actual.readFileSync>): ReturnType<typeof actual.readFileSync> => {
    if (typeof args[0] === "string" && args[0].endsWith("order_final.json")) slowDisk.onOrderRead?.();
    return actual.readFileSync(...args);
  };
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

import { executionFile, type RequesterTransport, type TransportCall } from "../../agents/requester/src/transport-local.js";
import { HANDOVER_LOCK_FILE, WorkerExecutorTransport } from "../../agents/requester/src/transport-worker-executor.js";
import { GRANT_VIEW_FILE, httpGrantWitnessAccess, readExecutionAnswer, readReservationNote, readReserveAnswer, reservationNoteHooks, writeReservationNote,readWorkerExecution, WORKER_BUNDLE_FILE, workerExecutionPortFrom, type WorkerExecutionRecord } from "../../agents/requester/src/worker-execution-port.js";
import { computeAttribution } from "../../agents/requester/src/attribution.js";
import {
  canonicalFinalOrder,
  EXECUTION_STATEMENT_TEXT_HEADER,
  executionStatementText,
  parseExecutionStateOutput,
  grantBody,
  grantErrorBody,
  grantSha256,
  grantText,
  grantViewBody,
  handoverOrderOf,
  handoverSha256,
  HEADER_AUTHORIZATION,
  HEADER_OWNER_KEY,
  HEADER_PRINCIPAL,
  MAX_SESSION_RESPONSE_BYTES,
  sha256Hex,
  WORKER_EXECUTOR_THRESHOLDS,
  type ExecuteCallInput,
  type ExecutionGrant,
  type ExecutionStateOk,
  type TransportCollectResult,
  type TransportReserveResult,
  type TransportStartResult,
} from "../../packages/protocol/src/index.js";
import { readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { filesContaining, granteeClaim, HEADER_MARKER, newBench, offeringDescription, ORIGIN, OWNER_KEY, ROUTER_RECIPIENT, TASK_ID, type Bench, type PreparedCall } from "./worker-executor-doubles.js";

const T = WORKER_EXECUTOR_THRESHOLDS;
const BUNDLE = Buffer.from('{"proof":"bundle-bytes-of-call-1"}');
const SOURCES = ["transport-worker-executor.ts", "worker-execution-port.ts", "attribution.ts"].map((name) => fileURLToPath(new URL(`../../agents/requester/src/${name}`, import.meta.url)));

let bench: Bench;
beforeEach(() => {
  bench = newBench();
});
afterEach(() => {
  slowDisk.onOrderRead = undefined;
  bench.cleanup();
});

async function reserve(transport: WorkerExecutorTransport, seq = 1): Promise<string> {
  const reserved = await transport.reserve({ profileId: "profile-1", requestId: "request-1", worker: { seq } });
  if (!reserved.ok || reserved.slotId === undefined) throw new Error(`reserve failed: ${JSON.stringify(reserved)}`);
  return reserved.slotId;
}
function start(transport: WorkerExecutorTransport, prepared: PreparedCall, slotId?: string): Promise<TransportStartResult> {
  return transport.start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: prepared.finalOrder, idempotencyKey: prepared.idempotencyKey, ...(slotId === undefined ? {} : { slotId }) });
}
function collect(transport: WorkerExecutorTransport, prepared: PreparedCall): Promise<TransportCollectResult> {
  return transport.collect(prepared.call, { ownerKey: prepared.ownerKey });
}
/** Reserve, then a paid and finalized call that names the reservation (as `plan-call` leaves it before `start`). */
async function begin(options: Parameters<Bench["prepare"]>[0] = {}): Promise<{ transport: WorkerExecutorTransport; slotId: string; prepared: PreparedCall }> {
  const transport = bench.transport();
  const slotId = await reserve(transport);
  return { transport, slotId, prepared: bench.prepare({ ...options, slotId }) };
}
function record(prepared: PreparedCall): WorkerExecutionRecord {
  const found = readWorkerExecution(prepared.callDir);
  if (found === undefined) throw new Error("execution record unreadable");
  return found;
}
/** Edits `execution.json` as a crash between two durable steps would have left it. */
function edit(prepared: PreparedCall, change: (raw: Record<string, unknown>) => void): void {
  const raw = readJson(executionFile(prepared.callDir)) as Record<string, unknown>;
  change(raw);
  writePrivateJson(executionFile(prepared.callDir), raw);
}
function digestOf(input: Omit<ExecuteCallInput, "taskId" | "taskSecret">): string {
  return handoverSha256({ ...input, taskId: TASK_ID, taskSecret: "00".repeat(32) });
}
function early(result: TransportCollectResult): string {
  if ("bundle" in result) throw new Error("a bundle was returned");
  return `${result.earlyReason}:${result.detail ?? ""}`;
}

describe("reserve: before any quote (design 9, 2; WR-8)", () => {
  it("requires the seq and asks nobody without it", async () => {
    const transport = bench.transport();
    expect(await transport.reserve({ profileId: "p", requestId: "r" })).toEqual({ ok: false, reason: "worker_seq_missing" });
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 0 } })).toEqual({ ok: false, reason: "worker_seq_missing" });
    expect(bench.witness.counts.asked).toBe(0);
    expect(bench.worker.counts.asked).toBe(0);
  });

  it("reads the witness's description fresh for every call and reserves at the worker only when the mode is offered", async () => {
    const transport = bench.transport();
    const first = await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } });
    expect(first).toEqual({ ok: true, slotId: expect.stringMatching(/^[A-Za-z0-9_-]{16,64}$/), expiresAtMs: bench.clock.ms + 120_000 });
    expect(bench.witness.counts.describes).toBe(1);
    expect(bench.worker.counts.reserve).toBe(1);
    // The durable note under the slot id: what `start` reads after a restart.
    expect(readReservationNote(bench.home, (first as { slotId: string }).slotId, { workerAddress: bench.worker.address, witnessOrigin: ORIGIN })).toEqual({ reservationId: (first as { slotId: string }).slotId, expiresAtMs: bench.clock.ms + 120_000, seq: 1 });
    // The description is withdrawn between two calls: the next reserve reads it again and asks nothing of W.
    bench.witness.description = { ...offeringDescription(), modes: ["witness-executor"] };
    expect(await transport.reserve({ profileId: "p", requestId: "r2", worker: { seq: 2 } })).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(bench.witness.counts.describes).toBe(2);
    expect(bench.worker.counts.asked).toBe(1);
  });

  it.each([
    ["another origin", { ...offeringDescription("https://other.example") }],
    ["the mode not listed", { ...offeringDescription(), modes: ["witness-executor", "requester-executor"] }],
    ["no verifierGrants", { version: "v", origin: ORIGIN, modes: ["worker-executor"] }],
    ["restricted, this payer not listed", { ...offeringDescription(), modes: ["witness-executor"], modesRestricted: ["worker-executor"], restricted: { payers: [ROUTER_RECIPIENT] } }],
    ["restricted without a payer list", { ...offeringDescription(), modes: ["witness-executor"], modesRestricted: ["worker-executor"] }],
    ["not an object", "worker-executor"],
  ])("mode_unavailable, nothing asked of W: %s", async (_name, description) => {
    bench.witness.description = description;
    expect(await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "mode_unavailable" });
    expect(bench.worker.counts.asked).toBe(0);
  });

  it("accepts the restricted stage for a listed payer, and reports an unreachable witness without asking W", async () => {
    bench.witness.description = { ...offeringDescription(), modes: ["witness-executor"], modesRestricted: ["worker-executor"], restricted: { payers: [bench.payer] } };
    expect((await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).ok).toBe(true);
    bench.witness.description = undefined;
    expect(await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 2 } })).toEqual({ ok: false, reason: "witness_unreachable" });
    expect(bench.worker.counts.asked).toBe(1);
  });

  it("network pre-check: each of the two exchanges may take at most maxPrecheckRoundTripMs (read from the constants)", async () => {
    expect(T.maxPrecheckRoundTripMs).toBe(2_000);
    // The witness exactly at the limit, the worker exactly at the limit: accepted.
    bench.witness.hooks.describe = () => void (bench.clock.ms += T.maxPrecheckRoundTripMs);
    bench.worker.hooks.reserve = () => void (bench.clock.ms += T.maxPrecheckRoundTripMs);
    expect((await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).ok).toBe(true);
    // The witness one millisecond over: refused before W is asked.
    bench.witness.hooks.describe = () => void (bench.clock.ms += T.maxPrecheckRoundTripMs + 1);
    const asked = bench.worker.counts.asked;
    expect(await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 2 } })).toEqual({ ok: false, reason: "network_out_of_scope" });
    expect(bench.worker.counts.asked).toBe(asked);
    // The worker one millisecond over: refused although W granted (that reservation is left to expire); no note is kept.
    delete bench.witness.hooks.describe;
    bench.worker.hooks.reserve = () => void (bench.clock.ms += T.maxPrecheckRoundTripMs + 1);
    expect(await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 3 } })).toEqual({ ok: false, reason: "network_out_of_scope" });
    expect(existsSync(path.join(bench.home, "worker-reservations", "reservation-000002-3.json"))).toBe(false);
    // An injected limit is the one applied.
    bench.worker.hooks.reserve = () => void (bench.clock.ms += 51);
    expect(await bench.transport({ thresholds: { ...T, maxPrecheckRoundTripMs: 50 } as unknown as typeof T }).reserve({ profileId: "p", requestId: "r", worker: { seq: 4 } })).toEqual({ ok: false, reason: "network_out_of_scope" });
  });

  it("passes W's refusal through, and treats a lost or malformed answer as no reservation", async () => {
    bench.worker.refuse.reserve.push({ reason: "no_capacity", retryAfterMs: 4_000 }, "executor_off", "seq_not_current");
    const transport = bench.transport();
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "no_capacity", retryAfterMs: 4_000 });
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "executor_off" });
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "seq_not_current" });
    bench.worker.lose.reserve.push("before", "after");
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "worker_unreachable" });
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "worker_unreachable" });
    // A port that returns something that is not exactly a reservation is not trusted for its shape.
    const sloppy = bench.transport({ port: { ...bench.worker.port, reserve: async () => ({ ok: true, reservationId: "short", expiresAtMs: bench.clock.ms + 1 }) } });
    expect(await sloppy.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "worker_unreachable" });
    // After the lost answer W still holds the reservation: the repeat gets the same id and expiry (never renewed).
    const again = await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } });
    expect(again).toEqual({ ok: true, slotId: "reservation-000001-1", expiresAtMs: bench.clock.ms + 120_000 });
  });
});

describe("start: the order of durable writes and sends (design 4, 9; WR-2, WG-1, WG-6)", () => {
  it("grant persisted, then registration; latch persisted, then execute_call — with the grant built from R's own records", async () => {
    const { transport, slotId, prepared } = await begin();
    const startedAt = bench.clock.ms;
    let atRegister: WorkerExecutionRecord | undefined;
    let atExecute: WorkerExecutionRecord | undefined;
    bench.witness.hooks.register = () => {
      atRegister = record(prepared);
    };
    bench.worker.hooks.execute = () => {
      atExecute = record(prepared);
    };
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });

    // At the moment the registration arrived: the signed grant and the note that it is being sent were on disk.
    expect(atRegister?.grant).toBeDefined();
    expect(atRegister?.grantRegistration).toEqual({ sentAtMs: startedAt, lastState: "sent" });
    expect(atRegister?.handover).toBeUndefined();
    // At the moment the hand-over arrived: the registration's answer and the latch were on disk.
    const sent = bench.worker.received[0]!;
    expect(atExecute?.grantRegistration?.lastState).toBe("registered");
    expect(atExecute?.handover).toEqual({ sentAtMs: startedAt, handoverSha256: digestOf(sent), lastState: "sent" });

    // The grant: text 7.5 from the call record, the pinned worker address, the execution record's key, this origin.
    const call = prepared.call;
    const expiresAtMs = Math.min(startedAt + 60_000, call.deadlines!.sessionBy, call.deadlines!.credentialExpiresAt);
    const text = grantText({ witnessOrigin: ORIGIN, paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256!, grantee: bench.worker.address, nonce: prepared.idempotencyKey, expiresAtMs });
    const saved = record(prepared);
    expect(saved.grant).toEqual({ text, signature: expect.stringMatching(/^0x[0-9a-f]{130}$/), grantee: bench.worker.address, expiresAtMs, sha256: grantSha256(text) });
    expect(bench.signedTexts).toEqual([text]);
    expect(await recoverMessageAddress({ message: text, signature: saved.grant!.signature as `0x${string}` })).toBe(bench.payer);
    expect(bench.witness.registered).toEqual([{ version: "subetha-execution-grant-v1", paymentId: call.paymentId, orderId: call.orderId, intentSha256: call.intentSha256, finalOrderSha256: call.finalOrderSha256, grantee: bench.worker.address, nonce: prepared.idempotencyKey, expiresAtMs, payerSignature: saved.grant!.signature }]);

    // The hand-over: the reservation, the same grant, the target and deadlines of the call record.
    expect(sent).toEqual({ seq: 1, reservationId: slotId, grant: bench.witness.registered[0], finalOrderB64: expect.any(String), target: { host: "api.example.com", port: 443, path: "/v1/price", method: "GET" }, deadlines: { credentialExpiresAt: call.deadlines!.credentialExpiresAt, sessionBy: call.deadlines!.sessionBy } });
    expect(saved.reservation).toEqual({ reservationId: slotId, expiresAtMs: startedAt + 120_000, seq: 1 });
    expect(saved.handover?.lastState).toBe("admitted");
    expect(saved.workerState?.state).toBe("admitted");
    expect(bench.worker.admitted).toBe(1);
    expect(bench.witness.ownerKeys).toEqual([OWNER_KEY]);
  });

  it("sends W the canonical final-order bytes, not the file's bytes, under the call record's digest (design 3.2)", async () => {
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    const file = readFileSync(path.join(prepared.callDir, "order_final.json"));
    const sent = Buffer.from(bench.worker.received[0]!.finalOrderB64, "base64");
    const canonical = canonicalFinalOrder(file, "lab");
    expect(canonical.ok && sent.equals(canonical.value.bytes)).toBe(true);
    expect(sent.equals(file)).toBe(false);
    // W's own check ("exact") accepts them and computes the digest the grant carries.
    const atWorker = handoverOrderOf({ ...bench.worker.received[0]!, taskId: TASK_ID, taskSecret: "00".repeat(32) });
    expect(atWorker.ok && atWorker.value.sha256).toBe(prepared.call.finalOrderSha256);
    expect(bench.worker.received[0]!.grant.finalOrderSha256).toBe(prepared.call.finalOrderSha256);
  });

  it("refuses final_order_digest_mismatch when the bytes given, or R's published file, are not the order the call record names", async () => {
    const first = await begin();
    const other = Buffer.from(first.prepared.finalOrder.toString("utf8").replace("/v1/price", "/v1/other"));
    expect(await first.transport.start(first.prepared.call, { ownerKey: OWNER_KEY, finalOrder: other, idempotencyKey: first.prepared.idempotencyKey, slotId: first.slotId })).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    // The file changed after finalize (another header value): nothing is signed, registered or handed over.
    const file = path.join(first.prepared.callDir, "order_final.json");
    writeFileSync(file, readFileSync(file, "utf8").replace(HEADER_MARKER, "ANOTHER-HEADER"));
    expect(await start(first.transport, first.prepared, first.slotId)).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    expect(bench.signedTexts).toEqual([]);
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.counts.execute).toBe(0);
  });

  it("refuses without a usable execution record, a reservation, or a call this mode can run", async () => {
    const { transport, slotId, prepared } = await begin();
    expect(await transport.start(prepared.call, { ownerKey: OWNER_KEY, finalOrder: prepared.finalOrder, idempotencyKey: "ff".repeat(16), slotId })).toEqual({ outcome: "refused", reason: "execution_record_missing" });
    // No reservation is known for this call: nothing is built.
    const second = bench.prepare({ callNumber: 2 });
    expect(await start(transport, second)).toEqual({ outcome: "refused", reason: "reservation_unknown" });
    expect(await start(transport, second, "reservation-unknown-000")).toEqual({ outcome: "refused", reason: "reservation_unknown" });
    // An MPC call is not this mode's.
    const third = bench.prepare({ callNumber: 3, slotId });
    expect(await transport.start({ ...third.call, tls: { mode: "mpc", trust: "mozilla" } }, { ownerKey: OWNER_KEY, finalOrder: third.finalOrder, idempotencyKey: third.idempotencyKey, slotId })).toEqual({ outcome: "refused", reason: "tls_mode_not_proxy" });
    // A record another transport kind wrote is not read as this one's.
    const fourth = bench.prepare({ callNumber: 4, slotId });
    edit(fourth, (raw) => void (raw["transport"] = "requester-executor"));
    expect(await start(transport, fourth, slotId)).toEqual({ outcome: "refused", reason: "execution_record_missing" });
    expect(bench.witness.counts.registers + bench.worker.counts.execute + bench.signedTexts.length).toBe(0);
  });
});

describe("the time checks before registering and before handing over (design 2; WR-6; WET-8 requester side)", () => {
  it("K_reg: exactly tRegisterMs left registers; one millisecond less registers nothing and signs nothing", async () => {
    expect(T.tRegisterMs).toBe(32_000);
    const passing = await begin({ credentialMs: T.tRegisterMs });
    expect((await start(passing.transport, passing.prepared, passing.slotId)).outcome).not.toBe("refused");
    expect(bench.witness.counts.registers).toBe(1);

    bench.cleanup();
    bench = newBench();
    const late = await begin({ credentialMs: T.tRegisterMs - 1 });
    expect(await start(late.transport, late.prepared, late.slotId)).toEqual({ outcome: "refused", reason: "credential_lifetime_too_short" });
    expect(bench.signedTexts).toEqual([]);
    expect(record(late.prepared).grant).toBeUndefined();
    expect(bench.witness.counts.asked).toBe(1); // the description read of `reserve`, nothing else
    expect(bench.worker.counts.execute).toBe(0);
    // Terminal: asked again (a resume), even with more time on the clock's side, nothing is sent.
    expect(await start(bench.transport(), late.prepared, late.slotId)).toEqual({ outcome: "refused", reason: "credential_lifetime_too_short" });
    expect(early(await collect(bench.transport(), late.prepared))).toBe("execution_failed:credential_lifetime_too_short");
    expect(bench.witness.counts.registers + bench.witness.counts.views).toBe(0);

    bench.cleanup();
    bench = newBench();
    const session = await begin({ sessionMs: T.tRegisterMs - 1 });
    expect(await start(session.transport, session.prepared, session.slotId)).toEqual({ outcome: "refused", reason: "session_deadline_passed" });
    expect(bench.witness.counts.registers).toBe(0);
  });

  it("the thresholds are the injected set, by default the published constants", async () => {
    const { slotId, prepared } = await begin({ credentialMs: 38_999 });
    const stricter = bench.transport({ thresholds: { ...T, tRegisterMs: 39_000 } as unknown as typeof T });
    expect(await start(stricter, prepared, slotId)).toEqual({ outcome: "refused", reason: "credential_lifetime_too_short" });
  });

  it("K_ho: a registration that leaves exactly tHandoverMs is handed over", async () => {
    expect(T.tHandoverMs).toBe(29_000);
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.witness.hooks.register = () => void (bench.clock.ms += 40_000 - T.tHandoverMs);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });
    expect(bench.worker.counts.execute).toBe(1);
  });

  it("K_ho: a delayed registration leaves less than tHandoverMs → nothing handed over; W receives no execute_call", async () => {
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.witness.hooks.register = () => void (bench.clock.ms += 40_000 - T.tHandoverMs + 1);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(bench.worker.counts.asked).toBe(1); // the reservation only
    expect(bench.worker.received).toEqual([]);
    const saved = record(prepared);
    expect(saved.grantRegistration?.lastState).toBe("registered");
    expect(saved.handover).toEqual({ lastState: "not_sent:handover_deadline" });
    // Terminal across restarts; the view is read for the record, and the reason stays R's own.
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(early(await collect(bench.transport(), prepared))).toBe("execution_failed:handover_deadline");
    expect(bench.worker.counts.asked).toBe(1);
    expect(bench.witness.counts.registers).toBe(1);
  });

  it("K_ho: the reservation expired while registering → nothing handed over", async () => {
    const transport = bench.transport();
    const slotId = await reserve(transport);
    bench.clock.ms += 119_000; // a slow quote and purchase: one second of the reservation is left
    const prepared = bench.prepare({ slotId });
    bench.witness.hooks.register = () => void (bench.clock.ms += 1_000);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(bench.worker.received).toEqual([]);
    expect(bench.witness.counts.registers).toBe(1);
  });
});

describe("refusals end the call: paid, not verified, nothing repeated (design 2 money table, 10)", () => {
  it.each(["deadline_too_close", "mode_off", "payer_mismatch", "rate_limited"] as const)("registration refused %s → grant_refused:<code>, nothing handed over, never sent again", async (code) => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.refuse.register.push(code);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: `grant_refused:${code}` });
    expect(record(prepared).grantRegistration?.lastState).toBe(`refused:${code}`);
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: `grant_refused:${code}` });
    expect(early(await collect(bench.transport(), prepared))).toBe(`execution_failed:grant_refused:${code}`);
    expect(bench.witness.counts.registers).toBe(1);
    expect(bench.worker.received).toEqual([]);
    expect(bench.signedTexts.length).toBe(1);
  });

  it.each(["deadline_too_close", "grant_signer", "order_digest", "reservation_expired", "target_mismatch", "binary_pin", "executor_off"] as const)("W refuses the hand-over %s → handover_refused:<code>, one hand-over, never sent again", async (code) => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.refuse.execute.push(code);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: `handover_refused:${code}` });
    expect(record(prepared).handover?.lastState).toBe(`refused:${code}`);
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: `handover_refused:${code}` });
    // The witness's view shows no claim: the reason stays W's refusal. Nothing more is asked of W.
    expect(early(await collect(bench.transport(), prepared))).toBe(`execution_failed:handover_refused:${code}`);
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.worker.counts.state).toBe(0);
    expect(bench.worker.admitted).toBe(0);
    expect(bench.witness.counts.registers).toBe(1);
  });

  it("a refused hand-over whose claim was consumed all the same is reported from the witness's view, not from W's word", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.refuse.execute.push("deadline_too_close");
    await start(transport, prepared, slotId);
    bench.witness.claim(prepared.call.paymentId, granteeClaim(record(prepared).grant!.sha256, bench.worker.address, bench.clock.ms, "interrupted_after_dial"));
    expect(early(await collect(bench.transport(), prepared))).toBe("no_bundle:session_interrupted");
  });
});

describe("lost answers: only the identical replay follows (design 8.1, 10; WR-2; WET-12)", () => {
  it("registration answer lost → the identical registration once more (a retrieval), then the hand-over", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("after");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });
    expect(bench.witness.counts.registers).toBe(2);
    expect(grantBody(bench.witness.registered[1]!)).toBe(grantBody(bench.witness.registered[0]!));
    expect(bench.signedTexts.length).toBe(1);
    expect(bench.worker.admitted).toBe(1);
  });

  it("registration unanswered twice → unknown; a later start or collect replays the same grant, never a new one", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("before", "after");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(record(prepared).grantRegistration?.lastState).toBe("unknown");
    expect(bench.worker.received).toEqual([]);
    // A restart: the same grant, registered (retrieved), then handed over because the margins still hold.
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "started" });
    expect(bench.signedTexts.length).toBe(1);
    expect(new Set(bench.witness.registered.map((grant) => grantBody(grant))).size).toBe(1);
    expect(bench.worker.admitted).toBe(1);
  });

  it("an unusable registration answer (unknown status, a view of another grant, a duplicated key, `internal`) is not an answer", async () => {
    const { transport, slotId, prepared } = await begin();
    const real = bench.witness.access.register.bind(bench.witness.access);
    const answers: { status: number; body: unknown }[] = [];
    const access = { ...bench.witness.access, register: async (grant: ExecutionGrant, ownerKey: string) => answers.shift() ?? real(grant, ownerKey) };
    const view = { version: "subetha-grant-view-v1", paymentId: prepared.call.paymentId, grantSha256: "11".repeat(32), grantee: bench.worker.address, expiresAtMs: bench.clock.ms + 60_000, status: "registered", registeredAtMs: bench.clock.ms, witness: { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT } } as const;
    answers.push({ status: 201, body: grantViewBody(view) }, { status: 500, body: grantErrorBody("internal") });
    const first = bench.transport({ witness: access });
    expect(await start(first, prepared, slotId)).toEqual({ outcome: "unknown" });
    answers.push({ status: 201, body: '{"error":"mode_off","error":"deadline_too_close"}' }, { status: 201, body: { parsed: "object" } });
    expect(await start(first, prepared, slotId)).toEqual({ outcome: "unknown" });
    answers.push({ status: 418, body: grantErrorBody("mode_off") });
    expect(await start(first, prepared, slotId)).toEqual({ outcome: "started" });
    expect(bench.worker.admitted).toBe(1);
  });

  it("a registration still unanswered when less than tHandoverMs is left is not replayed any further", async () => {
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.witness.lose.register.push("before", "before");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    bench.clock.ms += 40_000 - T.tHandoverMs + 1;
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.received).toEqual([]);
  });

  it("hand-over arrived, its answer lost → execution_state shows it admitted; no second execute_call", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("after");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "exists" });
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.worker.counts.state).toBe(1);
    expect(bench.worker.admitted).toBe(1);
    expect(record(prepared).handover?.lastState).toBe("admitted");
  });

  it("hand-over lost in transit → W has no execution → the IDENTICAL execute_call once, while the margins hold", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("before");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "exists" });
    expect(bench.worker.received.length).toBe(1);
    expect(digestOf(bench.worker.received[0]!)).toBe(record(prepared).handover?.handoverSha256);
    expect(bench.worker.admitted).toBe(1);
  });

  it("hand-over and its replay both unanswered → unknown; a restart replays the same bytes; W admits once", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("after", "after");
    bench.worker.lose.state.push("before");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(record(prepared).handover?.lastState).toBe("unknown");
    bench.worker.lose.state.push("before", "after");
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "exists" });
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.worker.admitted).toBe(1);
    expect(bench.signedTexts.length).toBe(1);
    expect(bench.witness.counts.registers).toBe(1);
  });

  it("a lost hand-over is NOT sent again once less than tHandoverMs is left, or the reservation expired", async () => {
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.worker.lose.execute.push("before", "before");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    bench.clock.ms += 40_000 - T.tHandoverMs + 1;
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_not_admitted" });
    expect(bench.worker.received).toEqual([]);
    expect(record(prepared).handover?.lastState).toBe("failed:handover_not_admitted");
    // The view shows the grant registered and unclaimed: nothing ran.
    expect(early(await collect(bench.transport(), prepared))).toBe("execution_failed:handover_not_admitted");
    expect(bench.worker.received).toEqual([]);
  });

  it("a replay is never built from changed inputs: a record that no longer gives the latched digest stops the call", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("before", "before");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    edit(prepared, (raw) => void ((raw["reservation"] as Record<string, unknown>)["reservationId"] = "reservation-forged-0001"));
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_not_reproducible" });
    expect(bench.worker.received).toEqual([]);
  });

  it("W answering for another hand-over, or refusing after the latch, is never taken as this hand-over admitted", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("after");
    const foreign: ExecutionStateOk = { ok: true, state: "admitted", handoverSha256: "77".repeat(32), recordRetainUntilMs: bench.clock.ms + 1_000 };
    bench.worker.override.state.push(foreign);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(record(prepared).handover?.lastState).toBe("unknown");
    expect(record(prepared).workerState).toBeUndefined();
  });
});

describe("restart at each boundary (WET-12, in-process): a new instance resumes from the record", () => {
  it("before the grant: registers and hands over if the margins hold, else stops with nothing sent", async () => {
    const { slotId, prepared } = await begin();
    // The process that reserved is gone; the call record carries the slot id, the note carries the seq.
    expect(await start(bench.transport(), prepared)).toEqual({ outcome: "started" });
    expect(bench.worker.received[0]?.seq).toBe(1);
    expect(bench.worker.received[0]?.reservationId).toBe(slotId);

    bench.cleanup();
    bench = newBench();
    const late = await begin();
    bench.clock.ms += 40_000 - T.tRegisterMs + 1;
    expect(await start(bench.transport(), late.prepared)).toEqual({ outcome: "refused", reason: "credential_lifetime_too_short" });
    expect(bench.witness.counts.registers).toBe(0);
  });

  it("after the grant was persisted, before the registration was sent: the SAME grant is registered; none is signed again", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("before", "before");
    await start(transport, prepared, slotId);
    const grant = record(prepared).grant!;
    edit(prepared, (raw) => void delete raw["grantRegistration"]);
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "started" });
    expect(bench.signedTexts.length).toBe(1);
    expect(record(prepared).grant).toEqual(grant);
    expect(bench.witness.registered[0]?.payerSignature).toBe(grant.signature);

    // The same crash point, resumed too late: the persisted grant is never registered.
    bench.cleanup();
    bench = newBench();
    const late = await begin();
    bench.witness.lose.register.push("before", "before");
    await start(late.transport, late.prepared, late.slotId);
    edit(late.prepared, (raw) => void delete raw["grantRegistration"]);
    bench.clock.ms += 40_000 - T.tRegisterMs + 1;
    expect(await start(bench.transport(), late.prepared, late.slotId)).toEqual({ outcome: "refused", reason: "credential_lifetime_too_short" });
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.signedTexts.length).toBe(1);
  });

  it("a persisted grant that is not this call's grant is never registered", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("before", "before");
    await start(transport, prepared, slotId);
    edit(prepared, (raw) => {
      delete raw["grantRegistration"];
      (raw["grant"] as Record<string, unknown>)["grantee"] = ROUTER_RECIPIENT;
    });
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "grant_record_mismatch" });
    expect(bench.witness.counts.registers).toBe(0);
  });

  it("after the registration was sent, answer unknown: the identical registration, then the hand-over", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("after", "after");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    edit(prepared, (raw) => void ((raw["grantRegistration"] as Record<string, unknown>)["lastState"] = "sent"));
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "started" });
    expect(new Set(bench.witness.registered.map((grant) => grantBody(grant))).size).toBe(1);
    expect(bench.signedTexts.length).toBe(1);
  });

  it("after the registration, before the latch: hands over if the margins hold, else handover_deadline", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("before", "before");
    await start(transport, prepared, slotId);
    edit(prepared, (raw) => void delete raw["handover"]);
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "started" });
    expect(bench.witness.counts.registers).toBe(1);
    expect(bench.worker.admitted).toBe(1);

    bench.cleanup();
    bench = newBench();
    const late = await begin();
    bench.worker.lose.execute.push("before", "before");
    await start(late.transport, late.prepared, late.slotId);
    edit(late.prepared, (raw) => void delete raw["handover"]);
    bench.clock.ms += 40_000 - T.tHandoverMs + 1;
    expect(await start(bench.transport(), late.prepared, late.slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(bench.worker.received).toEqual([]);
  });

  it("after the latch: only execution_state and the identical execute_call; a half-written latch is not a record", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.worker.lose.execute.push("before", "before");
    await start(transport, prepared, slotId);
    edit(prepared, (raw) => void ((raw["handover"] as Record<string, unknown>)["lastState"] = "sent"));
    const before = bench.witness.counts.asked;
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "exists" });
    expect(bench.witness.counts.asked).toBe(before);
    expect(digestOf(bench.worker.received[0]!)).toBe(record(prepared).handover?.handoverSha256);
    // A latch without its digest is unreadable: the record fails closed and nothing is sent.
    edit(prepared, (raw) => void delete (raw["handover"] as Record<string, unknown>)["handoverSha256"]);
    expect(readWorkerExecution(prepared.callDir)).toBeUndefined();
    const sent = bench.worker.counts.asked;
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "execution_record_missing" });
    expect(early(await collect(bench.transport(), prepared))).toBe("execution_unreachable:execution_record_missing");
    expect(bench.worker.counts.asked).toBe(sent);
  });

  it("while collecting, and after collecting: the bundle is collected once and then read from disk", async () => {
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    await bench.worker.finish(1, BUNDLE);
    bench.witness.claim(prepared.call.paymentId, granteeClaim(record(prepared).grant!.sha256, bench.worker.address, bench.clock.ms));
    // A first collector dies after W's state was noted and before the bundle file was written.
    const first = await collect(bench.transport(), prepared);
    expect("bundle" in first && first.bundle.equals(BUNDLE)).toBe(true);
    const asked = { worker: bench.worker.counts.asked, registers: bench.witness.counts.registers };
    const again = await collect(bench.transport(), prepared);
    expect(again).toEqual({ bundle: BUNDLE, bundleSha256: sha256Hex(BUNDLE) });
    expect(bench.worker.counts.asked).toBe(asked.worker);
    // The stored bytes changed: they are not returned as the bundle; W is asked again.
    writeFileSync(path.join(prepared.callDir, WORKER_BUNDLE_FILE), Buffer.concat([BUNDLE, Buffer.from(" ")]));
    const third = await collect(bench.transport(), prepared);
    expect("bundle" in third && third.bundle.equals(BUNDLE)).toBe(true);
    expect(bench.worker.counts.state).toBeGreaterThan(1);
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.witness.counts.registers).toBe(asked.registers);
    expect(bench.signedTexts.length).toBe(1);
  });

  it("another process owns the call: nothing is read as final and nothing is sent; a dead owner's lock is taken over", async () => {
    const { transport, slotId, prepared } = await begin();
    const lock = path.join(prepared.callDir, HANDOVER_LOCK_FILE);
    writeFileSync(lock, JSON.stringify({ version: "subetha-requester-handover-lock-v1", pid: process.pid, token: "another-owner" }));
    const asked = bench.witness.counts.asked;
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(early(await collect(transport, prepared))).toBe("execution_unreachable:handover_busy");
    expect(bench.witness.counts.asked).toBe(asked);
    expect(bench.worker.counts.execute).toBe(0);
    // An unreadable lock is left alone too.
    writeFileSync(lock, "not json");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    // Its owner is certainly gone (a process that has exited): the lock is replaced and the call proceeds.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    writeFileSync(lock, JSON.stringify({ version: "subetha-requester-handover-lock-v1", pid: gone, token: "dead-owner" }));
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });
    expect(existsSync(lock)).toBe(false);
  });
});

describe("collect (design 8.1)", () => {
  async function handedOver(options: Parameters<Bench["prepare"]>[0] = {}): Promise<{ transport: WorkerExecutorTransport; prepared: PreparedCall; grantSha: string }> {
    const { transport, slotId, prepared } = await begin(options);
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });
    return { transport, prepared, grantSha: record(prepared).grant!.sha256 };
  }

  it("polls execution_state 1 s → 5 s, keeps the bundle, the statement and the witness's view", async () => {
    const { transport, prepared, grantSha } = await handedOver();
    const latch = record(prepared).handover!.handoverSha256!;
    const running = (state: "attached" | "session_done" | "proving"): ExecutionStateOk => ({ ok: true, state, handoverSha256: latch, recordRetainUntilMs: bench.clock.ms + 86_400_000 });
    await bench.worker.finish(1, BUNDLE);
    bench.worker.override.state.push(running("attached"), running("session_done"), running("proving"), running("proving"), running("proving"));
    bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms));
    const result = await collect(transport, prepared);
    expect(result).toEqual({ bundle: BUNDLE, bundleSha256: sha256Hex(BUNDLE) });
    expect(bench.sleeps).toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
    expect(readFileSync(path.join(prepared.callDir, WORKER_BUNDLE_FILE)).equals(BUNDLE)).toBe(true);
    const saved = record(prepared);
    expect(saved.workerState).toMatchObject({ state: "bundle_ready", bundle: { sha256: sha256Hex(BUNDLE), bytes: BUNDLE.length } });
    expect(saved.statement?.signer).toBe(bench.worker.address);
    expect(JSON.stringify(saved)).not.toContain(BUNDLE.toString("base64"));
    // The grant view, as the witness served it, for the attribution's evidence (b).
    expect(readFileSync(path.join(prepared.callDir, GRANT_VIEW_FILE), "utf8")).toBe(grantViewBody(bench.witness.viewOf(prepared.call.paymentId)!));
    expect(saved.grantRegistration?.lastView?.claim?.path).toBe("grantee");
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.witness.counts.registers).toBe(1);
  });

  it("never keeps a bundle whose bytes are not the digest W named, or a state for another hand-over", async () => {
    const { transport, prepared } = await handedOver({ sessionMs: 60_000, returnMs: 10_000 });
    const latch = record(prepared).handover!.handoverSha256!;
    const ready = (b64: string, sha256: string, bytes: number, handover = latch): unknown => ({ ok: true, state: "bundle_ready", handoverSha256: handover, recordRetainUntilMs: bench.clock.ms + 1_000_000, bundle: { sha256, bytes, b64 }, statement: { text: "SubEtha Proof of Call - execution statement v1\nx: y", signer: bench.worker.address, signature: `0x${"1b".repeat(65)}` } });
    bench.worker.override.state.push(ready(BUNDLE.toString("base64"), "22".repeat(32), BUNDLE.length), ready(BUNDLE.toString("base64"), sha256Hex(BUNDLE), BUNDLE.length + 1), ready(BUNDLE.toString("base64"), sha256Hex(BUNDLE), BUNDLE.length, "33".repeat(32)));
    // None of the three is an answer; W then stays `admitted` to the deadline, and the view shows no claim.
    expect(early(await collect(transport, prepared))).toBe("no_bundle:no_session");
    expect(existsSync(path.join(prepared.callDir, WORKER_BUNDLE_FILE))).toBe(false);
    expect(record(prepared).workerState?.state).toBe("admitted");
  });

  it.each([
    ["the grant registered, never claimed", undefined, "no_bundle:no_session"],
    ["a grantee session that closed", "closed", "no_bundle:no_bundle"],
    ["a grantee claim that failed before the dial", "failed_before_dial", "no_bundle:session_interrupted"],
    ["a grantee session interrupted after the dial", "interrupted_after_dial", "no_bundle:session_interrupted"],
    ["a grantee session still attached", "attached", "no_bundle:session_interrupted"],
  ] as const)("no bundle by returnBundleBy — the reason is the witness's view: %s", async (_name, shape, expected) => {
    const { transport, prepared, grantSha } = await handedOver({ sessionMs: 60_000, returnMs: 30_000 });
    if (shape !== undefined) bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms, shape));
    expect(early(await collect(transport, prepared))).toBe(expected);
    expect(bench.clock.ms).toBeGreaterThanOrEqual(prepared.call.deadlines!.returnBundleBy);
    expect(bench.clock.ms).toBeLessThan(prepared.call.deadlines!.returnBundleBy + 5_000);
    expect(bench.worker.counts.execute).toBe(1);
    expect(record(prepared).lastState).toBe(`not_verified:${expected.slice("no_bundle:".length)}`);
  });

  it("the grant lapsed without a claim → no_session; a claim by another path → claimed_by_other_path", async () => {
    const lapsed = await handedOver({ sessionMs: 60_000, returnMs: 30_000 });
    expect(early(await collect(lapsed.transport, lapsed.prepared))).toBe("no_bundle:no_session");
    expect(bench.witness.viewOf(lapsed.prepared.call.paymentId)?.status).toBe("lapsed");

    for (const claim of [{ path: "payer", state: "attached", attachedAtMs: 0 }, { path: "witness-executor" }] as const) {
      bench.cleanup();
      bench = newBench();
      const other = await handedOver({ sessionMs: 60_000, returnMs: 30_000 });
      bench.witness.claim(other.prepared.call.paymentId, claim.path === "payer" ? { ...claim, attachedAtMs: bench.clock.ms } : claim);
      expect(early(await collect(other.transport, other.prepared))).toBe("no_bundle:claimed_by_other_path");
    }
  });

  it("W reports failed: a failure of the proof after a session that ran is execution_failed; an attach failure is what the view says", async () => {
    const proved = await handedOver();
    await bench.worker.fail(1, "restart", "prove_interrupted");
    bench.witness.claim(proved.prepared.call.paymentId, granteeClaim(proved.grantSha, bench.worker.address, bench.clock.ms, "closed"));
    // The stage, from the frozen set; W's own reason is never repeated or kept, nor its statement for a failure.
    expect(early(await collect(proved.transport, proved.prepared))).toBe("execution_failed:worker_failed:restart");
    expect(record(proved.prepared).workerState?.failure).toEqual({ stage: "restart" });
    expect(record(proved.prepared).statement).toBeUndefined();
    expect(filesContaining(bench.home, "prove_interrupted")).toEqual([]);
    expect(bench.sleeps).toEqual([]);

    bench.cleanup();
    bench = newBench();
    const never = await handedOver();
    await bench.worker.fail(1, "attach", "final_order_unavailable");
    expect(early(await collect(never.transport, never.prepared))).toBe("no_bundle:no_session");

    bench.cleanup();
    bench = newBench();
    const claimed = await handedOver();
    await bench.worker.fail(1, "attach", "verifier_unreachable");
    bench.witness.claim(claimed.prepared.call.paymentId, granteeClaim(claimed.grantSha, bench.worker.address, bench.clock.ms, "failed_before_dial"));
    expect(early(await collect(claimed.transport, claimed.prepared))).toBe("no_bundle:session_interrupted");
  });

  it("an unknown attach outcome is attach_outcome_unknown until an authenticated view resolves it; nothing is repeated", async () => {
    const { transport, prepared, grantSha } = await handedOver();
    await bench.worker.fail(1, "attach", "answer_lost");
    // The view cannot be read: W's `failed{attach}` alone establishes nothing about the claim.
    bench.witness.lose.view.push("before");
    expect(early(await collect(transport, prepared))).toBe("no_bundle:attach_outcome_unknown");
    expect(record(prepared).lastState).toBe("not_verified:attach_outcome_unknown");
    // Unusable answers are the same: another origin's view, another payment's, a duplicated key, a wrong status.
    const foreign = { ...bench.witness.viewOf(prepared.call.paymentId)!, witness: { origin: "https://other.example", routerRecipient: ROUTER_RECIPIENT } };
    bench.witness.override.view.push({ status: 200, body: grantViewBody(foreign) }, { status: 200, body: grantViewBody({ ...bench.witness.viewOf(prepared.call.paymentId)!, paymentId: "pay_other" }) }, { status: 200, body: '{"version":"subetha-grant-view-v1","version":"subetha-grant-view-v1"}' }, { status: 503, body: grantErrorBody("grant_not_found") }, { status: 200, body: { status: "registered" } });
    for (let read = 0; read < 5; read += 1) expect(early(await collect(bench.transport(), prepared))).toBe("no_bundle:attach_outcome_unknown");
    // Resolved by a later read: the claim was consumed.
    bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms, "interrupted_after_dial"));
    expect(early(await collect(bench.transport(), prepared))).toBe("no_bundle:session_interrupted");
    expect(record(prepared).lastState).toBe("not_verified:session_interrupted");
    expect(bench.worker.counts.execute).toBe(1);
    expect(bench.witness.counts.registers).toBe(1);
    expect(bench.signedTexts.length).toBe(1);
    // W was asked for its state once; after its `failed` was on record only the witness was read.
    expect(bench.worker.counts.state).toBe(1);
  });

  it("the authoritative grant_not_found, and W losing an acknowledged execution, end without a bundle", async () => {
    const { transport, prepared } = await handedOver();
    bench.worker.forget(1);
    bench.witness.override.view.push({ status: 404, body: grantErrorBody("grant_not_found") });
    expect(early(await collect(transport, prepared))).toBe("no_bundle:no_session");
    expect(bench.worker.counts.execute).toBe(1);
  });

  it("bundle_ready without the bundle (its retention ended) → no bundle, reason from the view", async () => {
    const { transport, prepared, grantSha } = await handedOver();
    await bench.worker.finish(1, BUNDLE, { withoutBundle: true });
    bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms));
    expect(early(await collect(transport, prepared))).toBe("no_bundle:no_bundle");
  });

  it("resolves what start left open: a lost registration answer is replayed from collect, then handed over and collected", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("after", "after");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    expect(bench.worker.received).toEqual([]);
    // W finishes during the collector's first pause (the pause is the barrier: W exists as an execution by then).
    let finished = false;
    const collector = bench.transport({
      sleep: async (ms) => {
        bench.clock.ms += ms;
        if (!finished) {
          finished = true;
          await bench.worker.finish(1, BUNDLE);
        }
      },
    });
    expect(await collect(collector, prepared)).toEqual({ bundle: BUNDLE, bundleSha256: sha256Hex(BUNDLE) });
    expect(bench.worker.admitted).toBe(1);
    expect(bench.worker.received.length).toBe(1);
    expect(new Set(bench.witness.registered.map((grant) => grantBody(grant))).size).toBe(1);
    expect(bench.signedTexts.length).toBe(1);
  });

  it("refuses to collect without a record or before the call is finalized", async () => {
    const { transport, prepared } = await handedOver();
    const { deadlines: _deadlines, ...unfinalized } = prepared.call;
    expect(early(await transport.collect(unfinalized as TransportCall, { ownerKey: OWNER_KEY }))).toBe("execution_unreachable:call_not_finalized");
    expect(early(await transport.collect({ ...prepared.call, callNumber: 9 }, { ownerKey: OWNER_KEY }))).toBe("execution_unreachable:execution_record_missing");
  });
});

describe("a refusal is decided by the call's owner and is durable (review 1, finding 1)", () => {
  const otherBytes = (prepared: PreparedCall): Buffer => Buffer.from(prepared.finalOrder.toString("utf8").replace("/v1/price", "/v1/other"));
  const startWith = (transport: WorkerExecutorTransport, prepared: PreparedCall, slotId: string, finalOrder: Buffer): Promise<TransportStartResult> => transport.start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder, idempotencyKey: prepared.idempotencyKey, slotId });
  const nothingSent = (): void => {
    expect(bench.signedTexts).toEqual([]);
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.received).toEqual([]);
  };

  it("start refused for mismatching bytes, then collect: the correct file on disk is never registered or handed over", async () => {
    const { transport, slotId, prepared } = await begin();
    expect(await startWith(transport, prepared, slotId, otherBytes(prepared))).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    expect(record(prepared).grantRegistration).toEqual({ lastState: "not_sent:final_order_digest_mismatch" });
    expect(early(await collect(bench.transport(), prepared))).toBe("execution_failed:final_order_digest_mismatch");
    nothingSent();
  });

  it("…then a restart with the right bytes: still refused", async () => {
    const { transport, slotId, prepared } = await begin();
    await startWith(transport, prepared, slotId, otherBytes(prepared));
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    expect(await start(bench.transport(), prepared)).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    nothingSent();
  });

  it("…and a concurrent valid start queued behind it: refused too, whichever instance it runs on", async () => {
    const { transport, slotId, prepared } = await begin();
    const [bad, good, other] = await Promise.all([startWith(transport, prepared, slotId, otherBytes(prepared)), start(transport, prepared, slotId), start(bench.transport(), prepared, slotId)]);
    expect([bad, good, other]).toEqual(Array(3).fill({ outcome: "refused", reason: "final_order_digest_mismatch" }));
    nothingSent();
  });

  it("a valid start first: its latch is never overwritten by a later mismatching start, which is refused and sends nothing", async () => {
    const { transport, slotId, prepared } = await begin();
    const [good, bad] = await Promise.all([start(transport, prepared, slotId), startWith(transport, prepared, slotId, otherBytes(prepared))]);
    expect(good).toEqual({ outcome: "started" });
    expect(bad).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    const latch = record(prepared).handover!;
    expect(latch.lastState).toBe("admitted");
    expect(latch.handoverSha256).toBe(digestOf(bench.worker.received[0]!));
    expect(bench.worker.counts.execute).toBe(1);
    // The call the first start handed over is collected as usual.
    await bench.worker.finish(1, BUNDLE);
    expect(await collect(bench.transport(), prepared)).toEqual({ bundle: BUNDLE, bundleSha256: sha256Hex(BUNDLE) });
    expect(bench.worker.counts.execute).toBe(1);
  });
});

describe("the margins are read AFTER the hand-over is rebuilt (review 1, finding 2)", () => {
  it("first hand-over: a slow read of the order that eats the last millisecond of tHandoverMs → nothing handed over", async () => {
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.witness.hooks.register = () => {
      bench.clock.ms += 40_000 - T.tHandoverMs; // exactly tHandoverMs left when the registration is answered
      slowDisk.onOrderRead = () => void (bench.clock.ms += 1);
    };
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(bench.worker.received).toEqual([]);
    expect(record(prepared).handover).toEqual({ lastState: "not_sent:handover_deadline" });
  });

  it("first hand-over: a reservation that expires while the order is read → nothing handed over", async () => {
    const transport = bench.transport();
    const slotId = await reserve(transport);
    bench.clock.ms += 119_999;
    const prepared = bench.prepare({ slotId, credentialMs: 120_000 });
    bench.witness.hooks.register = () => {
      slowDisk.onOrderRead = () => void (bench.clock.ms += 1);
    };
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_deadline" });
    expect(bench.worker.received).toEqual([]);
  });

  it("the identical replay: the same slow read on the replay path → not sent again", async () => {
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.worker.lose.execute.push("before", "before");
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "unknown" });
    bench.clock.ms += 40_000 - T.tHandoverMs; // exactly tHandoverMs left: without the delay the replay would go
    slowDisk.onOrderRead = () => void (bench.clock.ms += 1);
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "handover_not_admitted" });
    expect(bench.worker.received).toEqual([]);
  });

  it("control: at exactly tHandoverMs with no delay the replay IS sent", async () => {
    const { transport, slotId, prepared } = await begin({ credentialMs: 40_000 });
    bench.worker.lose.execute.push("before", "before");
    await start(transport, prepared, slotId);
    bench.clock.ms += 40_000 - T.tHandoverMs;
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "exists" });
    expect(bench.worker.received.length).toBe(1);
  });
});

describe("nothing the worker controls as text is kept or returned (review 1, finding 3)", () => {
  const CREDENTIAL = `${HEADER_MARKER}-1`; // the header value of call 1, which W holds after the hand-over
  async function handedOver(): Promise<{ transport: WorkerExecutorTransport; prepared: PreparedCall; grantSha: string; latch: string }> {
    const { transport, slotId, prepared } = await begin();
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });
    const saved = record(prepared);
    return { transport, prepared, grantSha: saved.grant!.sha256, latch: saved.handover!.handoverSha256! };
  }
  const leakFree = (): void => expect(filesContaining(bench.home, HEADER_MARKER)).toEqual(["calls/1/order_final.json"]);

  it("the credential echoed in the statement of a valid bundle: the bundle is collected, the text is not kept", async () => {
    const texts: ((grantSha: string, paymentId: string) => string)[] = [
      // After the required first line, anything: the committed parser accepts it.
      () => `${EXECUTION_STATEMENT_TEXT_HEADER}\nnote: ${CREDENTIAL}`,
      // In the exact 7.7 shape, with the credential where a task id, a payment id or a reason goes.
      (grantSha, paymentId) => executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: CREDENTIAL, seq: 1, paymentId, grantSha256: grantSha, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) }),
      (grantSha) => executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId: CREDENTIAL, grantSha256: grantSha, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) }),
      (grantSha, paymentId) => executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId, grantSha256: grantSha, outcome: "failed", reason: `prove:${CREDENTIAL}` }),
      (grantSha, paymentId) => `${executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId, grantSha256: grantSha, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) })}\nextra: ${CREDENTIAL}`,
    ];
    const codes: string[] = [];
    for (const textOf of texts) {
      bench.cleanup();
      bench = newBench();
      const { transport, prepared, grantSha, latch } = await handedOver();
      const answer = { ok: true, state: "bundle_ready", handoverSha256: latch, recordRetainUntilMs: bench.clock.ms + 1_000_000, bundle: { sha256: sha256Hex(BUNDLE), bytes: BUNDLE.length, b64: BUNDLE.toString("base64") }, statement: { text: textOf(grantSha, prepared.call.paymentId), signer: bench.worker.address, signature: await bench.worker.sign("anything") } };
      // The hostile answer is one the committed parser accepts: the test is live.
      expect(parseExecutionStateOutput(answer).ok).toBe(true);
      expect(JSON.stringify(answer)).toContain(CREDENTIAL);
      bench.worker.override.state.push(answer);
      bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms));
      expect(await collect(transport, prepared)).toEqual({ bundle: BUNDLE, bundleSha256: sha256Hex(BUNDLE) });
      const saved = record(prepared);
      expect(saved.statement).toBeUndefined();
      codes.push(saved.statementRejected ?? "none");
      leakFree();
      // The attribution reports the fixed code; the call can still be verified from the bundle.
      expect(computeAttribution({ verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, bundleSha256: sha256Hex(BUNDLE) })).toEqual({ attributed: false, grant: true, sessionRecord: true, statement: false, reason: saved.statementRejected });
    }
    expect(codes).toEqual(["statement_malformed", "statement_other_call", "statement_other_call", "statement_other_call", "statement_malformed"]);
  });

  it("the credential as failure.reason and in a failed statement: neither kept nor returned as detail", async () => {
    for (const claimed of [true, false]) {
      bench.cleanup();
      bench = newBench();
      const { transport, prepared, grantSha, latch } = await handedOver();
      const text = executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId: prepared.call.paymentId, grantSha256: grantSha, outcome: "failed", reason: `attach:${CREDENTIAL}` });
      const answer = { ok: true, state: "failed", handoverSha256: latch, recordRetainUntilMs: bench.clock.ms + 1_000_000, statement: { text, signer: bench.worker.address, signature: await bench.worker.sign(text) }, failure: { stage: "attach", reason: CREDENTIAL } };
      expect(parseExecutionStateOutput(answer).ok).toBe(true);
      bench.worker.override.state.push(answer);
      if (claimed) bench.witness.claim(prepared.call.paymentId, granteeClaim(grantSha, bench.worker.address, bench.clock.ms, "closed"));
      const result = await collect(transport, prepared);
      expect(early(result)).toBe(claimed ? "execution_failed:worker_failed:attach" : "no_bundle:no_session");
      expect(JSON.stringify(result)).not.toContain(HEADER_MARKER);
      const saved = record(prepared);
      expect(saved.workerState).toMatchObject({ state: "failed", failure: { stage: "attach" } });
      expect(saved.statement).toBeUndefined();
      expect(saved.lastState).not.toContain(HEADER_MARKER);
      leakFree();
      // A later collect (the failure is on record) says the same and still holds nothing of W's text.
      expect(JSON.stringify(await collect(bench.transport(), prepared))).not.toContain(HEADER_MARKER);
      leakFree();
    }
  });

  it("the same answers through execute_call (a replay's answer) are held to the same rule", async () => {
    const { slotId, prepared } = await begin();
    const real = bench.worker.port.execute;
    const hostile = bench.transport({
      port: {
        ...bench.worker.port,
        execute: async (input) => {
          const admitted = await real(input);
          if (!("state" in admitted)) return admitted;
          const text = executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId: prepared.call.paymentId, grantSha256: "11".repeat(32), outcome: "failed", reason: `session:${CREDENTIAL}` });
          return { ok: true, state: "failed", handoverSha256: admitted.handoverSha256, recordRetainUntilMs: admitted.recordRetainUntilMs, statement: { text, signer: bench.worker.address, signature: await bench.worker.sign(text) }, failure: { stage: "session", reason: CREDENTIAL } };
        },
      },
    });
    expect(await start(hostile, prepared, slotId)).toEqual({ outcome: "started" });
    expect(record(prepared).workerState).toMatchObject({ state: "failed", failure: { stage: "session" } });
    leakFree();
  });
});

describe("a statement is stored only after it was verified against R's own values (review 2, finding 1)", () => {
  const SIGNED_BY_NOBODY = (r: string): string => `0x${r}${"0".repeat(63)}1` + "1b"; // r = the payload, s = 1, v = 27: well formed
  interface Hostile {
    readonly name: string;
    readonly code: string;
    /** The statement W returns with the valid bundle. `good`: the 7.7 text R itself would build. */
    statement(context: { good: string; paymentId: string; grantSha: string; payload: string }): Promise<{ text: string; signer: string; signature: string }>;
  }
  const textWith = (context: { paymentId: string; grantSha: string }, fields: { acceptanceSha256?: string; bundleSha256?: string }): string =>
    executionStatementText({ acceptanceSha256: fields.acceptanceSha256 ?? "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId: context.paymentId, grantSha256: context.grantSha, outcome: "bundle", bundleSha256: fields.bundleSha256 ?? sha256Hex(BUNDLE) });
  const hostile: Hostile[] = [
    {
      name: "as the acceptance digest, validly signed by the worker",
      code: "statement_acceptance",
      statement: async (context) => {
        const text = textWith(context, { acceptanceSha256: context.payload });
        return { text, signer: bench.worker.address, signature: await bench.worker.sign(text) };
      },
    },
    {
      name: "as the bundle digest, validly signed by the worker",
      code: "statement_digest",
      statement: async (context) => {
        const text = textWith(context, { bundleSha256: context.payload });
        return { text, signer: bench.worker.address, signature: await bench.worker.sign(text) };
      },
    },
    { name: "as the bytes of the signature over the correct text", code: "statement_signature", statement: async (context) => ({ text: context.good, signer: bench.worker.address, signature: SIGNED_BY_NOBODY(context.payload) }) },
    {
      name: "the correct text signed by another key that names itself",
      code: "statement_signer",
      statement: async (context) => {
        const other = privateKeyToAccount(generatePrivateKey());
        return { text: context.good, signer: other.address, signature: await other.signMessage({ message: context.good }) };
      },
    },
    {
      name: "the correct text, the worker named as signer, signed by another key",
      code: "statement_signature",
      statement: async (context) => ({ text: context.good, signer: bench.worker.address, signature: await privateKeyToAccount(generatePrivateKey()).signMessage({ message: context.good }) }),
    },
  ];
  /** One hostile answer per case, for a call whose credential is `credential`; `payload` is how W smuggles it. */
  async function run(credential: string | undefined, payload: string): Promise<void> {
    for (const attack of hostile) {
      bench.cleanup();
      bench = newBench();
      const { transport, slotId, prepared } = await begin(credential === undefined ? {} : { headerValue: credential });
      expect(await start(transport, prepared, slotId)).toEqual({ outcome: "started" });
      const saved = record(prepared);
      const context = { paymentId: prepared.call.paymentId, grantSha: saved.grant!.sha256, payload };
      const statement = await attack.statement({ ...context, good: textWith(context, {}) });
      // W also writes a retention time of its choosing; it is not kept either.
      const answer = { ok: true, state: "bundle_ready", handoverSha256: saved.handover!.handoverSha256, recordRetainUntilMs: 1_234_567_890_123, bundle: { sha256: sha256Hex(BUNDLE), bytes: BUNDLE.length, b64: BUNDLE.toString("base64") }, statement };
      expect(parseExecutionStateOutput(answer).ok, attack.name).toBe(true);
      bench.worker.override.state.push(answer);
      bench.witness.claim(prepared.call.paymentId, granteeClaim(context.grantSha, bench.worker.address, bench.clock.ms));
      const result = await collect(transport, prepared);
      // The bundle is collected all the same.
      expect(result, attack.name).toEqual({ bundle: BUNDLE, bundleSha256: sha256Hex(BUNDLE) });
      const after = record(prepared);
      expect(after.statement, attack.name).toBeUndefined();
      expect(after.statementRejected, attack.name).toBe(attack.code);
      // Nothing of the payload, and nothing of the credential, anywhere under the home but R's own order file.
      expect(filesContaining(bench.home, payload), attack.name).toEqual(credential === payload ? ["calls/1/order_final.json"] : []);
      expect(filesContaining(bench.home, credential ?? HEADER_MARKER), attack.name).toEqual(["calls/1/order_final.json"]);
      expect(filesContaining(bench.home, "1234567890123"), attack.name).toEqual([]);
      expect(readFileSync(path.join(prepared.callDir, "execution.json"), "utf8")).not.toContain("recordRetainUntilMs");
      const attributed = computeAttribution({ verified: true, callDir: prepared.callDir, workerAddress: bench.worker.address, witnessOrigin: ORIGIN, acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, bundleSha256: sha256Hex(BUNDLE) });
      expect(attributed, attack.name).toEqual({ attributed: false, grant: true, sessionRecord: true, statement: false, reason: attack.code });
      expect(JSON.stringify([result, attributed])).not.toContain(payload);
    }
  }

  it("the credential hex-encoded and padded to 64 characters: accepted by shape, rejected by meaning, never stored", async () => {
    await run(undefined, Buffer.from(`${HEADER_MARKER}-1`).toString("hex").padEnd(64, "0"));
  });

  it("a credential that IS 64 hex characters, copied verbatim: never stored outside R's own order file", async () => {
    const credential = "c0de5ec7".repeat(8);
    await run(credential, credential);
  });

  it("what is stored for a good statement is R's own values and the verified signature", async () => {
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    await bench.worker.finish(1, BUNDLE);
    await collect(transport, prepared);
    const saved = record(prepared);
    const text = executionStatementText({ acceptanceSha256: "ac".repeat(32), taskId: TASK_ID, seq: 1, paymentId: prepared.call.paymentId, grantSha256: saved.grant!.sha256, outcome: "bundle", bundleSha256: sha256Hex(BUNDLE) });
    expect(saved.statement).toEqual({ signer: bench.worker.address, signature: expect.any(String), acceptanceSha256: "ac".repeat(32), bundleSha256: sha256Hex(BUNDLE) });
    expect(await recoverMessageAddress({ message: text, signature: saved.statement!.signature as `0x${string}` })).toBe(bench.worker.address);
    expect(saved.statementRejected).toBeUndefined();
    expect(saved.workerState).toEqual({ state: "bundle_ready", atMs: expect.any(Number), bundle: { sha256: sha256Hex(BUNDLE), bytes: BUNDLE.length } });
  });

  it("the acceptance digest is the hire's: read when the bundle arrives; without it nothing of the statement is stored", async () => {
    // Supplied lazily (the hire may build the transport before the acceptance exists).
    let known: string | undefined;
    const lazy = await begin();
    const lazyTransport = bench.transport({ acceptanceSha256: () => known });
    await start(lazyTransport, lazy.prepared, lazy.slotId);
    await bench.worker.finish(1, BUNDLE);
    known = "ac".repeat(32);
    expect("bundle" in (await collect(lazyTransport, lazy.prepared))).toBe(true);
    expect(record(lazy.prepared).statement?.acceptanceSha256).toBe("ac".repeat(32));

    // Not supplied, a getter that throws, or not a digest: the bundle is collected, the statement is not kept.
    for (const acceptanceSha256 of [() => undefined, () => { throw new Error("no hire record"); }, "not a digest"] as const) {
      bench.cleanup();
      bench = newBench();
      const { slotId, prepared } = await begin();
      const transport = bench.transport({ acceptanceSha256 });
      await start(transport, prepared, slotId);
      await bench.worker.finish(1, BUNDLE);
      expect("bundle" in (await collect(transport, prepared))).toBe(true);
      expect(record(prepared).statement).toBeUndefined();
      expect(record(prepared).statementRejected).toBe("statement_unchecked");
    }
    // Another hire's acceptance digest: W's statement for this hire does not pass as that one's.
    bench.cleanup();
    bench = newBench();
    const other = await begin();
    const otherHire = bench.transport({ acceptanceSha256: "bd".repeat(32) });
    await start(otherHire, other.prepared, other.slotId);
    await bench.worker.finish(1, BUNDLE);
    await collect(otherHire, other.prepared);
    expect(record(other.prepared).statementRejected).toBe("statement_acceptance");
  });
});

describe("a reservation note is published without replacement, also against a concurrent writer (review 2, finding 3)", () => {
  afterEach(() => {
    reservationNoteHooks.beforePublish = () => undefined;
  });
  const binding = (): { workerAddress: string; witnessOrigin: string } => ({ workerAddress: bench.worker.address, witnessOrigin: ORIGIN });
  const id = "reservation-race-0001";

  it("two writers that both found no note: the second to publish loses and replaces nothing", () => {
    const first = { reservationId: id, expiresAtMs: 5_000_000, seq: 1 };
    const competitor = { reservationId: id, expiresAtMs: 5_000_000, seq: 2 };
    // The competitor runs exactly between this writer's complete temporary note and its publication.
    reservationNoteHooks.beforePublish = () => {
      reservationNoteHooks.beforePublish = () => undefined;
      expect(writeReservationNote(bench.home, competitor, binding())).toBe(true);
    };
    expect(writeReservationNote(bench.home, first, binding())).toBe(false);
    expect(readReservationNote(bench.home, id, binding())).toEqual(competitor);
    // No temporary file is left, by either writer.
    expect(readdirSync(path.join(bench.home, "worker-reservations"))).toEqual([`${id}.json`]);
    // Later writers: the identical note is accepted, any other is a conflict, and the file never changes.
    const published = readFileSync(path.join(bench.home, "worker-reservations", `${id}.json`), "utf8");
    expect(writeReservationNote(bench.home, competitor, binding())).toBe(true);
    expect(writeReservationNote(bench.home, first, binding())).toBe(false);
    expect(writeReservationNote(bench.home, competitor, { workerAddress: ROUTER_RECIPIENT, witnessOrigin: ORIGIN })).toBe(false);
    expect(readFileSync(path.join(bench.home, "worker-reservations", `${id}.json`), "utf8")).toBe(published);
    expect(readdirSync(path.join(bench.home, "worker-reservations"))).toEqual([`${id}.json`]);
  });

  it("the same race with an identical competitor is not a conflict; through reserve a different one is `reservation_conflict`", async () => {
    const note = { reservationId: id, expiresAtMs: 5_000_000, seq: 1 };
    reservationNoteHooks.beforePublish = () => {
      reservationNoteHooks.beforePublish = () => undefined;
      writeReservationNote(bench.home, note, binding());
    };
    expect(writeReservationNote(bench.home, note, binding())).toBe(true);

    // Through the transport: another process publishes a note for W's id (another seq) while `reserve` is writing its own.
    reservationNoteHooks.beforePublish = () => {
      reservationNoteHooks.beforePublish = () => undefined;
      writeReservationNote(bench.home, { reservationId: "reservation-000001-1", expiresAtMs: bench.clock.ms + 120_000, seq: 9 }, binding());
    };
    expect(await bench.transport().reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "reservation_conflict" });
    expect(readReservationNote(bench.home, "reservation-000001-1", binding())?.seq).toBe(9);
  });
});

describe("the worker double's retention runs from the task's deadline (review 2, finding 2)", () => {
  it("default: the bundle until ten minutes after the deadline, the record until a day after it — not from admission", async () => {
    const made = bench.clock.ms; // the double's default task deadline is one hour after this
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    await bench.worker.finish(1, BUNDLE);
    const admittedAt = bench.clock.ms;
    const deadline = made + 3_600_000;
    bench.clock.ms = admittedAt + 600_001; // ten minutes after admission: still there
    expect("bundle" in (await bench.worker.port.state(1))).toBe(true);
    bench.clock.ms = deadline + 600_000;
    expect("bundle" in (await bench.worker.port.state(1))).toBe(true);
    bench.clock.ms = deadline + 600_001;
    expect(await bench.worker.port.state(1)).toMatchObject({ state: "bundle_ready", recordRetainUntilMs: deadline + 86_400_000 });
    expect("bundle" in (await bench.worker.port.state(1))).toBe(false);
    bench.clock.ms = deadline + 86_400_000;
    expect(await bench.worker.port.state(1)).toMatchObject({ state: "bundle_ready" });
    bench.clock.ms = deadline + 86_400_001;
    expect(await bench.worker.port.state(1)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bench.worker.port.execute(bench.worker.received[0]!)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(bench.worker.admitted).toBe(1);
  });

  it("an explicit task deadline is the origin", async () => {
    bench.cleanup();
    bench = newBench({ worker: { taskDeadlineAtMs: 1_000_000 + 120_000 } });
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    await bench.worker.finish(1, BUNDLE);
    bench.clock.ms = 1_120_000 + 600_000;
    expect("bundle" in (await bench.worker.port.state(1))).toBe(true);
    bench.clock.ms += 1;
    expect("bundle" in (await bench.worker.port.state(1))).toBe(false);
  });
});

describe("the reservation must be usable before anything is signed or registered (review 1, finding 4)", () => {
  it("expired before the grant: nothing is signed", async () => {
    const transport = bench.transport();
    const slotId = await reserve(transport);
    bench.clock.ms += 120_000;
    const prepared = bench.prepare({ slotId });
    expect(await start(transport, prepared, slotId)).toEqual({ outcome: "refused", reason: "reservation_expired" });
    expect(bench.signedTexts).toEqual([]);
    expect(bench.witness.counts.registers).toBe(0);
    expect(await start(bench.transport(), prepared, slotId)).toEqual({ outcome: "refused", reason: "reservation_expired" });
  });

  it("expires during signing: the signed grant is never registered", async () => {
    const slotId = await reserve(bench.transport());
    bench.clock.ms += 100_000;
    const prepared = bench.prepare({ slotId, credentialMs: 120_000 });
    const slowSigner = bench.transport({
      signText: async (text) => {
        bench.clock.ms += 20_000; // the reservation's last 20 s pass while the signer answers
        return bench.signFunding(text);
      },
    });
    expect(await start(slowSigner, prepared, slotId)).toEqual({ outcome: "refused", reason: "reservation_expired" });
    expect(bench.signedTexts.length).toBe(1);
    expect(record(prepared).grant).toBeDefined();
    expect(bench.witness.counts.registers).toBe(0);
    expect(bench.worker.received).toEqual([]);
    // One millisecond earlier it is still usable for the registration (the hand-over then meets its own check).
    bench.cleanup();
    bench = newBench();
    const slot = await reserve(bench.transport());
    bench.clock.ms += 100_000;
    const second = bench.prepare({ slotId: slot, credentialMs: 120_000 });
    const justInTime = bench.transport({
      signText: async (text) => {
        bench.clock.ms += 19_999;
        return bench.signFunding(text);
      },
    });
    expect(await start(justInTime, second, slot)).toEqual({ outcome: "started" });
    expect(bench.witness.counts.registers).toBe(1);
  });
});

describe("reservation notes and the optional timing members (review 1, decision notes)", () => {
  it("a note is read only by a transport of the worker and witness it was written for", async () => {
    const slotId = await reserve(bench.transport());
    const prepared = bench.prepare({ slotId });
    // Another hire in the same home: another pinned worker address.
    const otherHire = bench.transport({ workerAddress: ROUTER_RECIPIENT });
    expect(await start(otherHire, prepared, slotId)).toEqual({ outcome: "refused", reason: "reservation_unknown" });
    expect(bench.signedTexts).toEqual([]);
    expect(readReservationNote(bench.home, slotId, { workerAddress: ROUTER_RECIPIENT, witnessOrigin: ORIGIN })).toBeUndefined();
    expect(readReservationNote(bench.home, slotId, { workerAddress: bench.worker.address, witnessOrigin: "https://other.example" })).toBeUndefined();
  });

  it("an existing note is never replaced by other content; the identical one is accepted", async () => {
    const transport = bench.transport();
    const slotId = await reserve(transport);
    // W answers the same id and expiry again: the same note.
    expect(await transport.reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: true, slotId, expiresAtMs: bench.clock.ms + 120_000 });
    // The same id from another worker's transport, or for another seq or expiry: a conflict; the note stays as it was.
    const file = path.join(bench.home, "worker-reservations", `${slotId}.json`);
    const before = readFileSync(file, "utf8");
    const sameId = (expiresAtMs: number) => ({ ...bench.worker.port, reserve: async () => ({ ok: true as const, reservationId: slotId, expiresAtMs }) });
    expect(await bench.transport({ port: sameId(bench.clock.ms + 120_000) }).reserve({ profileId: "p", requestId: "r", worker: { seq: 2 } })).toEqual({ ok: false, reason: "reservation_conflict" });
    expect(await bench.transport({ port: sameId(bench.clock.ms + 60_000) }).reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "reservation_conflict" });
    expect(await bench.transport({ port: sameId(bench.clock.ms + 120_000), workerAddress: ROUTER_RECIPIENT }).reserve({ profileId: "p", requestId: "r", worker: { seq: 1 } })).toEqual({ ok: false, reason: "reservation_conflict" });
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("refuses poll and lock intervals that are not positive finite numbers", () => {
    for (const bad of [{ pollMs: 0 }, { pollMs: -1 }, { pollMs: Number.NaN }, { pollMs: Number.POSITIVE_INFINITY }, { maxPollMs: 0 }, { maxPollMs: Number.NaN }, { pollMs: 2_000, maxPollMs: 1_000 }, { lockWaitMs: -1 }, { lockWaitMs: Number.NaN }, { lockWaitMs: Number.POSITIVE_INFINITY }]) {
      expect(() => bench.transport(bad), JSON.stringify(bad)).toThrow();
    }
    expect(() => bench.transport({ pollMs: 1, maxPollMs: 1, lockWaitMs: 0 })).not.toThrow();
  });
});

describe("the worker double keeps what a worker must (review 1, finding 6)", () => {
  it("a consumed seq is never admitted again: after the execution is gone, the identical replay gets execution_not_found", async () => {
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    const input = bench.worker.received[0]!;
    bench.worker.forget(1);
    expect(await bench.worker.port.execute(input)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bench.worker.port.state(1)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bench.worker.port.reserve(1)).toEqual({ ok: false, reason: "reservation_consumed" });
    expect(bench.worker.admitted).toBe(1);
  });

  it("retention is logical: the bundle goes at its bound, the record at its own; neither leads to a second admission", async () => {
    bench.cleanup();
    bench = newBench({ worker: { bundleRetainMs: 10_000, recordRetainMs: 50_000 } });
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    const input = bench.worker.received[0]!;
    await bench.worker.finish(1, BUNDLE);
    bench.clock.ms += 10_000;
    expect(await bench.worker.port.state(1)).toMatchObject({ state: "bundle_ready", bundle: { bytes: BUNDLE.length } });
    bench.clock.ms += 1;
    const late = await bench.worker.port.state(1);
    expect(late).toMatchObject({ state: "bundle_ready", statement: { signer: bench.worker.address } });
    expect("bundle" in late).toBe(false);
    expect(await bench.worker.port.execute(input)).toEqual(late);
    // R, collecting now, gets no bundle and reads the reason from the witness.
    expect(early(await collect(transport, prepared))).toBe("no_bundle:no_session");
    bench.clock.ms += 40_000;
    expect(await bench.worker.port.state(1)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(await bench.worker.port.execute(input)).toEqual({ ok: false, reason: "execution_not_found" });
    expect(bench.worker.admitted).toBe(1);
  });
});

describe("what never happens (WM-5, WR-2, secrets)", () => {
  it("one purchase: one grant, one hand-over content, no attach and no witness execution, across every path above", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("after");
    bench.worker.lose.execute.push("after");
    await start(transport, prepared, slotId);
    await start(bench.transport(), prepared, slotId);
    await bench.worker.finish(1, BUNDLE);
    await collect(bench.transport(), prepared);
    await collect(bench.transport(), prepared);
    expect(bench.signedTexts.length).toBe(1);
    expect(new Set(bench.witness.registered.map((grant) => grantBody(grant))).size).toBe(1);
    expect(new Set(bench.worker.received.map((input) => digestOf(input))).size).toBe(1);
    expect(bench.worker.admitted).toBe(1);
    expect(bench.witness.counts.attaches).toBe(0);
    expect(bench.witness.counts.executions).toBe(0);
  });

  it("the built module reaches no attach or execution code: its imports and its bundle are searched", async () => {
    const built = await build({ entryPoints: SOURCES, outdir: "out", bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
    const inputs = Object.keys(built.metafile.inputs);
    expect(inputs.some((file) => file.endsWith("agents/requester/src/transport-worker-executor.ts"))).toBe(true);
    for (const forbidden of ["forwarder", "gated-exec", "gated-supervise", "transport-requester-executor", "transport-witness", "plan-call", "verify.ts", "router.ts"]) {
      expect(inputs.filter((file) => file.includes(forbidden))).toEqual([]);
    }
    // Paths, tokens and request headers of the session attach and of the witness's execution route.
    const code = built.outputFiles.map((file) => file.text).join("\n");
    // The search is live: the three routes this mode does use are in the built code.
    for (const text of ["/v1/verifier-grants", "/v1/witness", "execution grant v1"]) expect(code.includes(text), text).toBe(true);
    for (const text of ["/v1/executions", "/v1/execution-slots", "/v1/verifier-sessions/", "subetha-verifier-stream/1", "subetha-verifier-grant-stream/1", "x-subetha-session-request", "x-subetha-grant-session-request", "/session"]) {
      expect(code.includes(text), text).toBe(false);
    }
    // The three source files name none of the protocol's attach or execution builders.
    for (const file of SOURCES) {
      const source = readFileSync(file, "utf8");
      for (const name of ["sessionPath", "grantSessionPath", "attachRequestHeaders", "granteeAttachHeaders", "encodeGranteeRequest", "granteeSessionText", "sessionRequestText", "executionRequestText", "GRANT_UPGRADE_TOKEN", "SESSION_UPGRADE_TOKEN", "EXEC_REQUEST_VERSION", "node:net", "node:tls", "child_process"]) {
        expect(source.includes(name), `${path.basename(file)}: ${name}`).toBe(false);
      }
    }
  });

  it("the credential and the owner key are in no record this transport writes; the task secret is never held", async () => {
    const { transport, slotId, prepared } = await begin();
    bench.witness.lose.register.push("after");
    bench.worker.lose.execute.push("after");
    await start(transport, prepared, slotId);
    await bench.worker.finish(1, BUNDLE);
    await collect(transport, prepared);
    // The credential is where plan-call put it and in the hand-over W received — nowhere else on disk.
    expect(filesContaining(bench.home, HEADER_MARKER)).toEqual(["calls/1/order_final.json"]);
    expect(filesContaining(bench.home, bench.worker.received[0]!.finalOrderB64.slice(0, 64))).toEqual([]);
    expect(Buffer.from(bench.worker.received[0]!.finalOrderB64, "base64").toString("utf8")).toContain(HEADER_MARKER);
    expect(filesContaining(bench.home, OWNER_KEY)).toEqual(["calls/1/owner.json"]);
    expect(new Set(bench.witness.ownerKeys)).toEqual(new Set([OWNER_KEY]));
    // Nothing the port was given carries a task id or secret: the port adds them itself.
    for (const input of bench.worker.received) expect(Object.keys(input).sort()).toEqual(["deadlines", "finalOrderB64", "grant", "reservationId", "seq", "target"]);
  });

  it("is structurally a transport of the widened interface (tasks section 4A), and writes records plan-call's kind can carry", async () => {
    // The shape WR2 widens the protocol to; with it an instance is assignable without any change to the class.
    type Widened = Omit<RequesterTransport, "kind" | "reserve"> & { readonly kind: RequesterTransport["kind"] | "worker-executor"; reserve(input: { readonly profileId: string; readonly requestId: string; readonly worker?: { readonly seq: number } }): Promise<TransportReserveResult | { readonly ok: true; readonly slotId?: string; readonly expiresAtMs?: number }> };
    const transport: Widened = bench.transport();
    expect(transport.kind).toBe("worker-executor");
    expect(transport.witnessOrigin).toBe(ORIGIN);
    expect(() => bench.transport({ workerAddress: "0xnot-an-address" })).toThrow();
    expect(() => bench.transport({ witness: { ...bench.witness.access, origin: "http://witness.example" } })).toThrow();
  });
});

describe("the worker port from raw tool answers (tasks section 10, 'From WP1': the reader comes first)", () => {
  it("adds the task id and secret, sends each tool its own arguments, and reads every answer with the bounded reader", async () => {
    const calls: { tool: string; args: Readonly<Record<string, unknown>> }[] = [];
    const answers: (string | Uint8Array | Error)[] = [];
    const port = workerExecutionPortFrom(
      async (tool, args) => {
        calls.push({ tool, args });
        const next = answers.shift();
        if (next === undefined || next instanceof Error) throw next ?? new Error("no answer");
        return next;
      },
      { taskId: TASK_ID, taskSecret: "5e".repeat(32) },
    );
    answers.push('{"ok":true,"reservationId":"reservation-000001","expiresAtMs":5000}');
    expect(await port.reserve(3)).toEqual({ ok: true, reservationId: "reservation-000001", expiresAtMs: 5000 });
    answers.push(Buffer.from('{"ok":false,"reason":"execution_not_found"}'));
    expect(await port.state(3)).toEqual({ ok: false, reason: "execution_not_found" });
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    const input = bench.worker.received[0]!;
    answers.push(JSON.stringify({ ok: true, state: "admitted", handoverSha256: digestOf(input), recordRetainUntilMs: 9_000 }));
    expect(await port.execute(input)).toEqual({ ok: true, state: "admitted", handoverSha256: digestOf(input), recordRetainUntilMs: 9_000 });
    expect(calls).toEqual([
      { tool: "reserve_execution", args: { taskId: TASK_ID, taskSecret: "5e".repeat(32), seq: 3 } },
      { tool: "execution_state", args: { taskId: TASK_ID, taskSecret: "5e".repeat(32), seq: 3 } },
      { tool: "execute_call", args: { taskId: TASK_ID, taskSecret: "5e".repeat(32), ...input } },
    ]);
    // Everything else is a port failure: a thrown call, a duplicated key, an unknown-task answer, a parsed object.
    const failure = { ok: false, reason: "transport" };
    answers.push(new Error("connection reset"), '{"ok":false,"reason":"no_capacity","reason":"executor_off"}', '{"error":"task_unknown"}');
    expect(await port.reserve(3)).toEqual(failure);
    expect(await port.reserve(3)).toEqual(failure);
    expect(await port.state(3)).toEqual(failure);
    expect(readReserveAnswer({ ok: true, reservationId: "reservation-000001", expiresAtMs: 5000 })).toEqual(failure);
    expect(readExecutionAnswer('{"ok":true,"state":"admitted","state":"failed","handoverSha256":"x","recordRetainUntilMs":1}')).toEqual(failure);
    // The two limits: 256 KiB for a reservation answer, 512 KiB for the bundle-returning tools.
    const padded = (reason: string, bytes: number): string => {
      const head = `{"ok":false,"reason":"${reason}"`;
      return `${head}${" ".repeat(bytes - head.length - 1)}}`;
    };
    expect(padded("execution_not_found", 524_288).length).toBe(524_288);
    expect(readExecutionAnswer(padded("execution_not_found", 524_288))).toEqual({ ok: false, reason: "execution_not_found" });
    expect(readExecutionAnswer(padded("execution_not_found", 524_289))).toEqual(failure);
    expect(readReserveAnswer(padded("executor_off", 262_144))).toEqual({ ok: false, reason: "executor_off" });
    expect(readReserveAnswer(padded("executor_off", 262_145))).toEqual(failure);
  });
});

describe("the HTTP witness access (design 3.3; loopback only)", () => {
  let server: Server;
  let origin: string;
  let seen: { method: string; url: string; headers: IncomingMessage["headers"]; body: string }[];
  let respond: (request: { method: string; url: string }) => { status: number; headers?: Record<string, string>; body: string };

  beforeEach(async () => {
    seen = [];
    respond = () => ({ status: 404, body: "{}" });
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        const answer = respond({ method: req.method ?? "", url: req.url ?? "" });
        res.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
        res.end(answer.body);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("registers with the exact grant body and content type, reads the view and the description, on those three routes only", async () => {
    const { transport, slotId, prepared } = await begin();
    await start(transport, prepared, slotId);
    const grant = bench.witness.registered[0]!;
    const view = grantViewBody(bench.witness.viewOf(grant.paymentId)!);
    respond = (request) => (request.url === "/v1/witness" ? { status: 200, body: JSON.stringify(offeringDescription(origin)) } : request.method === "POST" ? { status: 201, body: view } : { status: 200, body: view });
    const access = httpGrantWitnessAccess({ origin, access: { principalId: "principal-1", token: "TOKEN-MARKER-19" }, timeoutMs: 5_000 });
    expect(access.origin).toBe(origin);
    expect(await access.describe()).toEqual(offeringDescription(origin));
    const registered = await access.register(grant, OWNER_KEY);
    expect(registered.status).toBe(201);
    expect(Buffer.isBuffer(registered.body) && registered.body.toString("utf8")).toBe(view);
    const read = await access.view(grant.paymentId, OWNER_KEY);
    expect(read.status).toBe(200);
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(["GET /v1/witness", "POST /v1/verifier-grants", `GET /v1/verifier-grants/${grant.paymentId}`]);
    // The registration: the canonical JSON of the grant byte for byte, `application/json` exactly, the three credentials.
    expect(seen[1]!.body).toBe(grantBody(grant));
    expect(seen[1]!.headers["content-type"]).toBe("application/json");
    expect(seen[1]!.headers["content-length"]).toBe(String(Buffer.byteLength(grantBody(grant))));
    for (const request of seen.slice(1)) {
      expect(request.headers[HEADER_PRINCIPAL]).toBe("principal-1");
      expect(request.headers[HEADER_AUTHORIZATION]).toBe("Bearer TOKEN-MARKER-19");
      expect(request.headers[HEADER_OWNER_KEY]).toBe(OWNER_KEY);
      expect(request.headers["upgrade"]).toBeUndefined();
    }
    // The description read carries no credential; each exchange used its own connection.
    expect(seen[0]!.headers[HEADER_AUTHORIZATION]).toBeUndefined();
    expect(seen[0]!.headers[HEADER_OWNER_KEY]).toBeUndefined();
    for (const request of seen) expect(request.headers["connection"]).toBe("close");
  });

  it("gives no answer for an oversized body, a redirect or a closed port, and no error carries a credential", async () => {
    const { prepared } = await begin();
    const access = httpGrantWitnessAccess({ origin, access: { principalId: "principal-1", token: "TOKEN-MARKER-19" }, timeoutMs: 5_000 });
    const answers = new Map<string, { status: number; body: string }>();
    respond = (request) => answers.get(`${request.method} ${request.url}`) ?? { status: 404, body: grantErrorBody("grant_not_found") };
    answers.set("GET /v1/witness", { status: 200, body: JSON.stringify(offeringDescription(origin)) });
    // An oversized body, a redirect and a closed port never give an answer.
    answers.set(`GET /v1/verifier-grants/${prepared.call.paymentId}`, { status: 200, body: " ".repeat(MAX_SESSION_RESPONSE_BYTES + 1) });
    await expect(access.view(prepared.call.paymentId, OWNER_KEY)).rejects.toThrow("witness_unreachable");
    const closed = httpGrantWitnessAccess({ origin: "http://127.0.0.1:1", access: { principalId: "principal-1", token: "TOKEN-MARKER-19" }, timeoutMs: 2_000 });
    const failure = await closed.view(prepared.call.paymentId, OWNER_KEY).catch((error: unknown) => String(error));
    expect(failure).toContain("witness_unreachable");
    expect(failure).not.toContain("TOKEN-MARKER-19");
    expect(failure).not.toContain(OWNER_KEY);
    answers.set("GET /v1/witness", { status: 302, body: "{}" });
    await expect(access.describe()).rejects.toThrow("witness_description_unavailable");
    expect(() => httpGrantWitnessAccess({ origin: "http://witness.example", access: { principalId: "p", token: "t" } })).toThrow();
    expect(seen.every((request) => request.url === "/v1/witness" || request.url.startsWith("/v1/verifier-grants"))).toBe(true);
  });
});

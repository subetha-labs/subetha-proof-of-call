/**
 * C1: the requester-executor transport against a scripted front double, with the real forwarder, the real gated
 * supervisor and a fake of the lab binary (real processes). RT-7, RT-8a (transport part), RT-9, RT-17 (R), RT-19,
 * RT-20, RT-22 (R), RT-30, and the wire-boundary limits of an answer. Attach requests, view reads, Verifier accepts,
 * bytes to the Verifier and binary starts are all counted outside the code under test.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, request as httpsRequest, type RequestOptions } from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startForwarder } from "../../agents/requester/src/forwarder.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { loadCall, planCall } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { readExecution, updateExecution, type RequesterTransport, type SessionProgress, type TransportCall } from "../../agents/requester/src/transport-local.js";
import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { CLEANUP_MARKER_FILE, LOCAL_BUNDLE_FILE, lockHooks, PROVE_LOCK_FILE, SESSION_LOCK_FILE, RequesterExecutorTransport, resumeSession, SESSION_PAUSE_POINTS, SESSION_REFUSAL_MESSAGES, type RequesterExecutorOptions } from "../../agents/requester/src/transport-requester-executor.js";
import { verifyCall } from "../../agents/requester/src/verify.js";
import {
  canonicalFinalOrder,
  CLAIM_CONSUMED_SESSION_ERRORS,
  HEADER_AUTHORIZATION,
  HEADER_OWNER_KEY,
  HEADER_PRINCIPAL,
  HEADER_SESSION_NONCE,
  HEADER_SESSION_REQUEST,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_RESPONSE_BYTES,
  SESSION_UPGRADE_TOKEN,
  SESSION_VIEW_VERSION,
  decodeSessionRequest,
  sessionRequestText,
  sha256Hex,
  switchingProtocolsHead,
  TERMINAL_SESSION_ERRORS,
  type SessionError,
} from "../../packages/protocol/src/index.js";
import { confirmGroupGone, listProcesses, newSupervisorToken, readBootId, startGated, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";
import { CANARY } from "../fakes.js";
import { USDC } from "../helpers.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { startFrontDouble, type FrontDouble } from "./front-double.js";
import { newWorld, TARGET, type World } from "./world.js";

const FAKE = fileURLToPath(new URL("./fake-executor.mjs", import.meta.url));
const MARKER = "PLAINTEXT-MARKER-4d7e";

interface FakeControl {
  session?: Record<string, unknown>;
  prove?: Record<string, unknown>;
}
interface Prepared {
  readonly call: TransportCall;
  readonly ownerKey: string;
  readonly finalOrder: Buffer;
  readonly dir: string;
  readonly nonce: string;
}

let world: World;
let front: FrontDouble;
let controlFile: string;
let counterFile: string;
let envDumpFile: string;
let signed: string[];
let sleeps: number[];
let runs: { readonly args: string[]; readonly identity: SupervisorIdentity }[];
const extraClosers: (() => Promise<void> | void)[] = [];

async function setUp(): Promise<void> {
  world = newWorld();
  front = await startFrontDouble();
  front.now = world.now;
  controlFile = path.join(world.root, "fake-control.json");
  counterFile = path.join(world.root, "fake-counter.txt");
  envDumpFile = path.join(world.root, "fake-env.jsonl");
  signed = [];
  sleeps = [];
  runs = [];
  control({});
}
async function tearDown(): Promise<void> {
  // Nothing a test started may outlive it (a failed expectation included).
  for (const run of runs) {
    try {
      process.kill(-run.identity.pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const close of extraClosers.splice(0)) await close();
  await front.close();
  await world.cleanup();
}
/** A second, independent case inside one test: a new home, a new front double, new counters. */
async function reset(): Promise<void> {
  await tearDown();
  await setUp();
}
beforeEach(setUp);
afterEach(tearDown);

function control(options: FakeControl): void {
  writeFileSync(controlFile, JSON.stringify({ counterFile, envDumpFile, marker: MARKER, ...options }));
}
const starts = (command?: string): string[] => (existsSync(counterFile) ? readFileSync(counterFile, "utf8").split("\n").filter((line) => line.length > 0 && (command === undefined || line.startsWith(`${command} `))) : []);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(condition: () => boolean | Promise<boolean>, ms = 5000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= until) return false;
    await sleep(25);
  }
}
const bearers = async (token: string): Promise<number> => (await listProcesses()).filter((entry) => entry.command.includes(token)).length;
const runDirs = (dir: string): string[] => readdirSync(dir).filter((entry) => entry.startsWith("executor-run-"));
const session = (dir: string): SessionProgress | undefined => readExecution(dir)?.session;

function options(origin: string, overrides: Partial<RequesterExecutorOptions> = {}): RequesterExecutorOptions {
  return {
    home: world.home,
    witnessOrigin: origin,
    access: { principalId: "witness-judge", token: "witness-token" },
    signText: async (text) => {
      signed.push(text);
      return signPersonalWithKey(world.fundingKey, text);
    },
    delivery: { file: process.execPath, prefixArgs: [FAKE], srsFile: controlFile },
    preflight: async () => ({ ok: true }),
    now: world.now,
    sleep: async (ms) => void sleeps.push(ms),
    supervisor: async (file, args, gated) => {
      const run = await startGated(file, args, gated);
      runs.push({ args: [...args], identity: run.identity });
      return run;
    },
    killGraceMs: 300,
    answerTimeoutMs: 5000,
    ...overrides,
  };
}
const transportFor = (overrides: Partial<RequesterExecutorOptions> = {}, origin = front.origin): RequesterExecutorTransport => new RequesterExecutorTransport(options(origin, overrides));

/**
 * A paid, finalized call of this transport kind whose session has not been touched: the real `planCall` against the
 * Router and lab doubles, with a transport that only records the kind and the origin.
 */
async function prepare(origin = front.origin, callNumber = 1): Promise<Prepared> {
  const holding: RequesterTransport = { kind: "requester-executor", witnessOrigin: origin, reserve: async () => ({ ok: true }), start: async () => ({ outcome: "unknown" }), collect: async () => ({ earlyReason: "execution_unreachable" }) };
  const planned = await planCall({ router: world.router, lab: world.lab, now: world.now, transport: holding }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
  expect(planned).toMatchObject({ ok: true });
  const loaded = loadCall(world.home, callNumber)!;
  const canonical = canonicalFinalOrder(readFileSync(path.join(loaded.dir, "order_final.json")), "lab");
  if (!canonical.ok) throw new Error(canonical.reason);
  const record = readExecution(loaded.dir)!;
  expect(record.transport).toBe("requester-executor");
  expect(record.session).toBeUndefined();
  return { call: loaded.call, ownerKey: loaded.ownerKey, finalOrder: canonical.value.bytes, dir: loaded.dir, nonce: record.idempotencyKey };
}
const startOf = (transport: RequesterExecutorTransport, prepared: Prepared) => transport.start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: prepared.finalOrder, idempotencyKey: prepared.nonce });
const collectOf = (transport: RequesterExecutorTransport, prepared: Prepared) => transport.collect(prepared.call, { ownerKey: prepared.ownerKey });
const setSession = (dir: string, patch: Partial<SessionProgress>): void => {
  const current = readExecution(dir)!.session ?? { state: "prepared" as const, attachAttempts: 0 };
  updateExecution(dir, { session: { ...current, ...patch } }, world.now);
};
/** An identity of a supervisor that is certainly gone (its group number is not in use). */
const goneIdentity = async (): Promise<SupervisorIdentity> => ({ pgid: 2_000_000_000, token: newSupervisorToken(), bootId: await readBootId(), startedAtMs: 1 });

/** A raw HTTP answer with a head of exactly `headBytes` bytes on the wire and a body of exactly `bodyBytes` bytes. */
function rawAnswer(status: number, body: string, sizes: { headBytes?: number; bodyBytes?: number; extraHeaders?: string[]; contentLength?: boolean } = {}): Buffer {
  const padded = sizes.bodyBytes === undefined ? body : body + " ".repeat(sizes.bodyBytes - Buffer.byteLength(body));
  const lines = [`HTTP/1.1 ${status} X`, "content-type: application/json; charset=utf-8", "connection: close", ...(sizes.contentLength === false ? [] : [`content-length: ${Buffer.byteLength(padded)}`]), ...(sizes.extraHeaders ?? [])];
  let head = `${lines.join("\r\n")}\r\n`;
  if (sizes.headBytes !== undefined) {
    const fixed = Buffer.byteLength(head) + "x-pad: ".length + 2 + 2;
    head += `x-pad: ${"a".repeat(sizes.headBytes - fixed)}\r\n`;
  }
  head += "\r\n";
  if (sizes.headBytes !== undefined) expect(Buffer.byteLength(head)).toBe(sizes.headBytes);
  return Buffer.concat([Buffer.from(head), Buffer.from(padded)]);
}

// ---------------------------------------------------------------------------------------------------------------
// RT-7: the forwarder
// ---------------------------------------------------------------------------------------------------------------

describe("forwarder (RT-7)", () => {
  /** An upstream the test holds both ends of. */
  const upstreamPair = (): { near: Duplex; sent: Buffer[]; far: PassThrough; destroyed: () => boolean } => {
    const far = new PassThrough();
    const sent: Buffer[] = [];
    let destroyed = false;
    // `near` is what the forwarder writes to and reads from: writes are captured, reads come from `far`.
    const duplex = new Duplex({
      write(chunk: Buffer, _encoding, callback) {
        sent.push(chunk);
        callback();
      },
      read() {
        // Pushed from `far` below.
      },
      destroy(error, callback) {
        destroyed = true;
        callback(error);
      },
    });
    far.on("data", (chunk: Buffer) => duplex.push(chunk));
    far.on("end", () => duplex.push(null));
    return { near: duplex, sent, far, destroyed: () => destroyed };
  };
  const connect = (port: number, host = "127.0.0.1"): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
  const refused = async (port: number, host = "127.0.0.1"): Promise<boolean> => {
    try {
      const socket = await connect(port, host);
      // A connection the system still queued is destroyed without a byte.
      const closed = await new Promise<boolean>((resolve) => {
        socket.once("close", () => resolve(true));
        socket.once("data", () => resolve(false));
        setTimeout(() => resolve(false), 1000);
      });
      socket.destroy();
      return closed;
    } catch {
      return true;
    }
  };

  it("listens on 127.0.0.1 only: no other address of this machine reaches it", async () => {
    const forwarder = await startForwarder({ connectUpstream: () => upstreamPair().near });
    extraClosers.push(() => forwarder.close());
    expect(forwarder.port).toBeGreaterThan(0);
    expect(await refused(forwarder.port, "::1")).toBe(true);
    const others = Object.values(os.networkInterfaces()).flatMap((entries) => entries ?? []).filter((entry) => entry.family === "IPv4" && !entry.internal).map((entry) => entry.address);
    for (const address of others) expect(await refused(forwarder.port, address)).toBe(true);
    // The loopback address itself is served.
    const socket = await connect(forwarder.port);
    expect(socket.remoteAddress).toBe("127.0.0.1");
    socket.destroy();
    await forwarder.closed;
  });

  it("accepts exactly one connection, joins it to the one upstream both ways, and refuses a second", async () => {
    const pair = upstreamPair();
    let asked = 0;
    const forwarder = await startForwarder({
      connectUpstream: () => {
        asked += 1;
        return pair.near;
      },
    });
    const first = await connect(forwarder.port);
    first.write("to-upstream");
    expect(await waitFor(() => Buffer.concat(pair.sent).toString() === "to-upstream")).toBe(true);
    const got: Buffer[] = [];
    first.on("data", (chunk: Buffer) => got.push(chunk));
    pair.far.write("to-local");
    expect(await waitFor(() => Buffer.concat(got).toString() === "to-local")).toBe(true);
    expect(await refused(forwarder.port)).toBe(true);
    expect(asked).toBe(1);
    // The refused attempt did not disturb the one stream.
    first.write("!");
    expect(await waitFor(() => Buffer.concat(pair.sent).toString() === "to-upstream!")).toBe(true);
    first.destroy();
    await forwarder.closed;
  });

  it("closes the upstream when the local end closes, and the local end when the upstream ends", async () => {
    const a = upstreamPair();
    const one = await startForwarder({ connectUpstream: () => a.near });
    const local = await connect(one.port);
    local.write("x");
    expect(await waitFor(() => a.sent.length === 1)).toBe(true);
    local.end();
    await one.closed;
    expect(a.destroyed()).toBe(true);

    const b = upstreamPair();
    const two = await startForwarder({ connectUpstream: () => Promise.resolve(b.near) });
    const other = await connect(two.port);
    const closed = new Promise<void>((resolve) => other.once("close", () => resolve()));
    other.write("y");
    expect(await waitFor(() => b.sent.length === 1)).toBe(true);
    b.far.end();
    await closed;
    await two.closed;
    expect(b.destroyed()).toBe(true);
  });

  it("`close()` before any connection ends the listener; a failing upstream closes the local connection", async () => {
    const idle = await startForwarder({ connectUpstream: () => upstreamPair().near });
    idle.close();
    await idle.closed;
    expect(await refused(idle.port)).toBe(true);

    const failing = await startForwarder({ connectUpstream: () => Promise.reject(new Error("no upstream")) });
    const local = await connect(failing.port);
    await new Promise<void>((resolve) => local.once("close", () => resolve()));
    await failing.closed;
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The session
// ---------------------------------------------------------------------------------------------------------------

describe("requester-executor transport: one session, then the local proof", () => {
  it("reserve runs the preflight and asks the witness for nothing", async () => {
    expect(await transportFor().reserve()).toEqual({ ok: true });
    expect(await transportFor({ preflight: async () => ({ ok: false, reason: "delivery_binary_changed" }) }).reserve()).toEqual({ ok: false, reason: "delivery_binary_changed" });
    expect(
      await transportFor({
        preflight: async () => {
          throw new Error("x");
        },
      }).reserve(),
    ).toEqual({ ok: false, reason: "preflight_failed" });
    expect(front.requests).toEqual([]);
  });

  it("attaches once with a signature over R's own text, runs the binary only after the 101, and proves locally", async () => {
    const prepared = await prepare();
    const transport = transportFor();
    expect(await startOf(transport, prepared)).toEqual({ outcome: "started" });

    // One attach, one Verifier accept, the binary started once, and it spoke through forwarder and front.
    expect(front.counts).toMatchObject({ attaches: 1, views: 0, accepts: 1, streamsOpen: 0 });
    expect(front.received).toEqual([`HELLO ${MARKER}\n`]);
    expect(front.counts.bytesToVerifier).toBe(Buffer.byteLength(`HELLO ${MARKER}\n`));
    expect(starts()).toHaveLength(1);

    // The funding key signed exactly the 3.1 text of R's own call record; the nonce is the call's idempotency key.
    const record = readExecution(prepared.dir)!;
    expect(signed).toEqual([sessionRequestText({ witnessOrigin: front.origin, paymentId: prepared.call.paymentId, orderId: prepared.call.orderId, intentSha256: prepared.call.intentSha256, finalOrderSha256: prepared.call.finalOrderSha256!, nonce: prepared.nonce, expiresAtMs: record.expiresAtMs! })]);
    expect(record.expiresAtMs! - world.now()).toBeLessThanOrEqual(120_000);
    // The request: only to the session route of the configured origin, with exactly the headers of design 3.2.
    const attach = front.requests[0]!;
    expect(attach.url).toBe(`/v1/verifier-sessions/${prepared.call.paymentId}`);
    expect(attach.headLength).toBe(0);
    const names = attach.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase()).sort();
    expect(names).toEqual([HEADER_AUTHORIZATION, "connection", "host", "upgrade", HEADER_OWNER_KEY, HEADER_PRINCIPAL, HEADER_SESSION_REQUEST].sort());
    expect(attach.rawHeaders[attach.rawHeaders.findIndex((name) => name.toLowerCase() === "host") + 1]).toBe(`127.0.0.1:${front.port}`);
    expect(attach.request).toMatchObject({ paymentId: prepared.call.paymentId, nonce: prepared.nonce, finalOrderSha256: prepared.call.finalOrderSha256, expiresAtMs: record.expiresAtMs });
    // Neither the final order nor the payment header leaves R.
    expect(JSON.stringify(front.requests)).not.toContain(CANARY.bearer);

    // The session's progress: every step is there, and the output is committed by its digest.
    const done = session(prepared.dir)!;
    expect(done).toMatchObject({ state: "session_done", attachAttempts: 1 });
    expect(done.supervisor?.token).toBe(done.runDirToken);
    expect(record.lastState).toBe("session_done");
    const kept = path.join(prepared.dir, `executor-run-${done.runDirToken!}`);
    expect(runDirs(prepared.dir)).toEqual([path.basename(kept)]);
    expect(statSync(kept).mode & 0o777).toBe(0o700);
    expect(done.secretSha256).toBe(sha256Hex(readFileSync(path.join(kept, "executor", "private", "secret.json"))));
    // The binary's arguments are the lab's, with the forwarder's loopback address and the proxy mode.
    const args = runs[0]!.args;
    expect(args.slice(1, 2)).toEqual(["executor-session"]);
    expect(args[args.indexOf("--verifier-addr") + 1]).toMatch(/^127\.0\.0\.1:[0-9]+$/);
    expect(args.slice(args.indexOf("--host"))).toEqual(["--host", TARGET.host, "--port", "443", "--path", TARGET.path, "--trust", "lab-fixture-ca", "--timeout-secs", "180", "--tls-mode", "proxy"]);

    // Prove: a fresh supervisor with a fresh token, the directory renamed to it, the bundle published by a rename.
    const collected = await collectOf(transport, prepared);
    if (!("bundle" in collected)) throw new Error(`no bundle: ${JSON.stringify(collected)}`);
    expect(collected.bundleSha256).toBe(sha256Hex(collected.bundle));
    expect(readFileSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE)).equals(collected.bundle)).toBe(true);
    expect(statSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE)).mode & 0o777).toBe(0o600);
    const ready = session(prepared.dir)!;
    expect(ready).toMatchObject({ state: "bundle_ready", bundleSha256: collected.bundleSha256, prove: { attempts: 1 } });
    expect(ready.prove!.supervisor!.token).not.toBe(done.supervisor!.token);
    expect(ready.runDirToken).toBe(ready.prove!.supervisor!.token);
    expect(starts()).toEqual([`executor-session executor-run-${done.runDirToken!}`, `executor-prove executor-run-${ready.runDirToken!}`]);
    // The plaintext is gone with the run directory; nothing of either run is alive.
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await bearers(done.supervisor!.token)).toBe(0);
    expect(await bearers(ready.prove!.supervisor!.token)).toBe(0);

    // Asking again proves nothing again and attaches nothing again.
    expect(await collectOf(transportFor(), prepared)).toMatchObject({ bundleSha256: collected.bundleSha256 });
    expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
    expect(starts()).toHaveLength(2);
    expect(front.counts).toMatchObject({ attaches: 1, views: 0, accepts: 1 });
  });

  it("a record of another transport, another origin or another nonce is not this transport's to run", async () => {
    const prepared = await prepare();
    expect(await startOf(transportFor({}, "http://127.0.0.1:1"), prepared)).toEqual({ outcome: "refused", reason: "execution_record_missing" });
    expect(await transportFor().start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: prepared.finalOrder, idempotencyKey: "0".repeat(32) })).toEqual({ outcome: "refused", reason: "execution_record_missing" });
    expect(await transportFor().start(prepared.call, { ownerKey: prepared.ownerKey, finalOrder: Buffer.from("{}"), idempotencyKey: prepared.nonce })).toEqual({ outcome: "refused", reason: "final_order_digest_mismatch" });
    expect(front.requests).toEqual([]);
    expect(starts()).toEqual([]);
  });

  it("runs over TLS with ALPN http/1.1 only", async () => {
    const { key, cert } = makeTestCert();
    let offered: string[] | undefined;
    const received: string[] = [];
    const server = createHttpsServer({ key, cert, ALPNCallback: ({ protocols }) => ((offered = protocols), protocols.includes("http/1.1") ? "http/1.1" : undefined) });
    server.on("upgrade", (req, socket) => {
      const decoded = decodeSessionRequest(req.headers[HEADER_SESSION_REQUEST], (req.url ?? "").slice("/v1/verifier-sessions/".length));
      if (!decoded.ok) return void socket.destroy();
      socket.write(switchingProtocolsHead(decoded.value.nonce));
      socket.on("data", (chunk: Buffer) => {
        received.push(chunk.toString("utf8"));
        socket.write("WELCOME\n");
      });
      socket.on("end", () => socket.destroy());
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    extraClosers.push(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
    const origin = `https://${TEST_HOSTNAME}:${(server.address() as AddressInfo).port}`;
    // The test name does not resolve: the request seam trusts the fixture certificate and resolves it to loopback.
    const lookup = (_host: string, lookupOptions: { all?: boolean }, callback: (...values: unknown[]) => void): void => (lookupOptions.all === true ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4));
    const request = ((url: URL, requestOptions: RequestOptions) => httpsRequest(url, { ...requestOptions, ca: cert, lookup } as RequestOptions)) as unknown as typeof httpsRequest;
    const prepared = await prepare(origin);
    expect(await startOf(transportFor({ request }, origin), prepared)).toEqual({ outcome: "started" });
    expect(offered).toEqual(["http/1.1"]);
    expect(received.join("")).toBe(`HELLO ${MARKER}\n`);
    expect(session(prepared.dir)?.state).toBe("session_done");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-19, RT-9: how a session ends
// ---------------------------------------------------------------------------------------------------------------

describe("session end (RT-19)", () => {
  it("the stream closed by the executor first: session_done", async () => {
    control({ session: { closeFirst: "executor" } });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    expect(session(prepared.dir)?.state).toBe("session_done");
    expect(front.claim).toMatchObject({ state: "closed", end: { reason: "peer_closed" } });
  });

  it("the stream closed by the Verifier side first: session_done (closure of the stream alone is not a failure)", async () => {
    control({ session: { closeFirst: "verifier", sleepMs: 200 } });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    expect(session(prepared.dir)?.state).toBe("session_done");
    expect(front.received).toEqual([`HELLO ${MARKER}\nDONE\n`]);
    expect(front.claim).toMatchObject({ state: "closed", end: { reason: "verifier_closed" } });
  });

  it("exit 0 with incomplete output is a failure: nothing to prove, never run again", async () => {
    control({ session: { skipSecret: true } });
    const prepared = await prepare();
    const transport = transportFor();
    expect(await startOf(transport, prepared)).toEqual({ outcome: "refused", reason: "session_output_missing" });
    expect(session(prepared.dir)?.state).toBe("failed:session_output_missing");
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await collectOf(transport, prepared)).toEqual({ earlyReason: "execution_failed", detail: "session_output_missing" });
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "session_output_missing" });
    expect(starts()).toHaveLength(1);
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
  });

  it("exit 0 and complete output without the supervisor's group-empty acknowledgement is a failure", async () => {
    // A descendant that ignores SIGTERM: the supervisor has to kill its whole group and cannot say "empty".
    control({ session: { childSleepMs: 60_000, childIgnoresTerm: true } });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "executor_group_unconfirmed" });
    expect(session(prepared.dir)?.state).toBe("failed:executor_group_unconfirmed");
    // The recovery check then found the group gone, so the output was removed.
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await confirmGroupGone(runs[0]!.identity)).toBe("empty");
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "executor_group_unconfirmed" });
    expect(starts()).toHaveLength(1);
  });

  it("a non-zero exit is a failure with a fixed class, whatever the output", async () => {
    control({ session: { exit: 9 } });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "executor_session_failed" });
    expect(runDirs(prepared.dir)).toEqual([]);
  });
});

describe("a stream dropped mid-session (RT-9)", () => {
  it("is not verified and never run again: no second attach, no second binary start, no second purchase", async () => {
    front.attachScript.push({ kind: "accept", verifier: "drop_after_hello" });
    const transport = transportFor();
    const planned = await planCall({ router: world.router, lab: world.lab, now: world.now, transport }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
    // The purchase was made (signed: true); the execution was refused with the fixed class.
    expect(planned).toMatchObject({ ok: false, stage: "execution", reason: "execution_refused:executor_session_failed", signed: true });
    const dir = loadCall(world.home, 1)!.dir;
    expect(session(dir)).toMatchObject({ state: "failed:executor_session_failed", attachAttempts: 1 });
    expect(runDirs(dir)).toEqual([]);

    // The ledger and the verdict say so; the amount stays spent.
    const verified = await verifyCall({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, transport: transportFor() }, { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.verdict.verified).toBe(false);
    expect(verified.verdict.unverifiedReason).toBe("execution_failed:executor_session_failed");
    const ledger = readLedger(path.join(world.home, "ledger.jsonl"));
    expect(ledger.find((line) => line.type === "call_verdict")).toMatchObject({ verified: false, unverifiedReason: "execution_failed:executor_session_failed" });
    expect(ledger.filter((line) => line.type === "call_reserved")).toHaveLength(1);

    // Resumed, collected, started again by a restarted requester: nothing is sent, nothing is run, nothing is bought.
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "executor_session_failed" });
    const loaded = loadCall(world.home, 1)!;
    expect(await transportFor().collect(loaded.call, { ownerKey: loaded.ownerKey })).toEqual({ earlyReason: "execution_failed", detail: "executor_session_failed" });
    expect(front.counts).toMatchObject({ attaches: 1, views: 0, accepts: 1 });
    expect(starts()).toEqual([expect.stringMatching(/^executor-session /)]);
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.attest).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-17 (R): the time margins
// ---------------------------------------------------------------------------------------------------------------

describe("time margins on R (RT-17)", () => {
  it("a late 101 ends failed:deadline_before_gate and the binary is never started", async () => {
    // The credential has 40 s at the start; the witness answers when 9 s are left (less than the 10 s gate margin).
    front.attachScript.push({ kind: "accept", before: () => void (world.clock += 31_000) });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "deadline_before_gate" });
    expect(session(prepared.dir)).toMatchObject({ state: "failed:deadline_before_gate", attachAttempts: 1 });
    expect(session(prepared.dir)?.gateOpenedAtMs).toBeUndefined();
    expect(starts()).toEqual([]);
    expect(front.counts.bytesToVerifier).toBe(0);
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await bearers(runs[0]!.identity.token)).toBe(0);
    // The claim is consumed: nothing is attached again.
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "deadline_before_gate" });
    expect(front.counts.attaches).toBe(1);
    expect(SESSION_REFUSAL_MESSAGES.deadline_before_gate).toContain("10 seconds");
  });

  it("exactly 10 s left when the 101 arrives is enough", async () => {
    front.attachScript.push({ kind: "accept", before: () => void (world.clock += 30_000) });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
  });

  it("less than 30 s of credential before the attach: nothing is sent, and the user-facing text says why", async () => {
    const prepared = await prepare();
    world.clock += 10_001;
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "credential_lifetime_too_short" });
    expect(session(prepared.dir)).toMatchObject({ state: "refused:credential_lifetime_too_short", attachAttempts: 0 });
    expect(front.requests).toEqual([]);
    expect(runs).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(SESSION_REFUSAL_MESSAGES.credential_lifetime_too_short).toBe("The payment credential had less than 30 seconds left when the session could start, so the session was not started. This call was paid and is not verified; nothing is refunded.");
  });

  it("exactly 30 s of credential is enough; a session deadline less than 30 s away is not", async () => {
    const prepared = await prepare();
    world.clock += 10_000;
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });

    await reset();
    const second = await prepare();
    const dir = second.dir;
    // A call whose credential outlives its session deadline (not what the Router issues; the rule is R's own).
    const late: TransportCall = { ...second.call, deadlines: { credentialExpiresAt: world.clock + 500_000, sessionBy: world.clock + 29_999, returnBundleBy: world.clock + 600_000 } };
    expect(await transportFor().start(late, { ownerKey: second.ownerKey, finalOrder: second.finalOrder, idempotencyKey: second.nonce })).toEqual({ outcome: "refused", reason: "session_deadline_passed" });
    expect(session(dir)?.state).toBe("refused:session_deadline_passed");
    expect(front.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-20, RT-22 (R): refusals, the view read, retries
// ---------------------------------------------------------------------------------------------------------------

describe("refusal, view read, retry (RT-20)", () => {
  it("429, then 503, then 101: three fresh preparations with the same nonce, one accept, one binary start", async () => {
    front.attachScript.push({ kind: "error", code: "rate_limited", retryAfterMs: 7_000 }, { kind: "error", code: "mode_off" }, { kind: "accept" });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });

    // Each refusal was followed by a view read that answered 404 session_not_found; only then the next attach.
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view", "attach", "view", "attach"]);
    // `retryAfterMs` is honoured up to 5 s; a refusal that names no delay waits the default.
    expect(sleeps).toEqual([5_000, 1_000]);
    // The same nonce every time; a fresh signature every time.
    const requests = front.requests.filter((entry) => entry.kind === "attach").map((entry) => entry.request!);
    expect(requests.map((entry) => entry.nonce)).toEqual([prepared.nonce, prepared.nonce, prepared.nonce]);
    expect(signed).toHaveLength(3);
    // Three supervisors with three tokens, three run directories; the two refused ones are gone with their groups.
    expect(runs).toHaveLength(3);
    const tokens = runs.map((run) => run.identity.token);
    expect(new Set(tokens).size).toBe(3);
    const dirs = runs.map((run) => run.args[run.args.indexOf("--executor-dir") + 1]!);
    expect(dirs.map((dir) => path.basename(path.dirname(dir)))).toEqual(tokens.map((token) => `executor-run-${token}`));
    expect(runDirs(prepared.dir)).toEqual([`executor-run-${tokens[2]!}`]);
    for (const token of tokens) expect(await bearers(token)).toBe(0);
    // Each attempt had its own forwarder; none of them listens any more.
    for (const run of runs) {
      const port = Number(run.args[run.args.indexOf("--verifier-addr") + 1]!.split(":")[1]);
      const open = await new Promise<boolean>((resolve) => {
        const socket = net.connect({ host: "127.0.0.1", port });
        socket.once("connect", () => (socket.destroy(), resolve(true)));
        socket.once("error", () => resolve(false));
      });
      expect(open).toBe(false);
    }
    expect(front.counts).toMatchObject({ attaches: 3, views: 2, accepts: 1 });
    expect(starts()).toEqual([`executor-session executor-run-${tokens[2]!}`]);
    expect(session(prepared.dir)).toMatchObject({ state: "session_done", attachAttempts: 3 });
  });

  it("a fourth attach is never sent", async () => {
    front.attachScript.push({ kind: "error", code: "rate_limited", retryAfterMs: 1 }, { kind: "error", code: "no_capacity", retryAfterMs: 60_000 }, { kind: "error", code: "final_order_unavailable" }, { kind: "accept" });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "attach_attempts_exhausted" });
    expect(front.counts).toMatchObject({ attaches: 3, views: 3, accepts: 0 });
    expect(sleeps).toEqual([1, 5_000, 1_000]);
    expect(session(prepared.dir)).toMatchObject({ state: "refused:attach_attempts_exhausted", attachAttempts: 3 });
    expect(starts()).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual([]);
    // Nor after a restart.
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "attach_attempts_exhausted" });
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "attach_attempts_exhausted" });
    expect(front.counts.attaches).toBe(3);
  });

  it("the bound of three counts across restarts", async () => {
    const prepared = await prepare();
    for (let restart = 1; restart <= 3; restart += 1) {
      // This attempt is refused, and the view read that follows gives no usable answer: nothing more is sent now.
      front.attachScript.push({ kind: "error", code: "rate_limited", retryAfterMs: 1 });
      front.viewScript.push(...(restart === 1 ? [] : [{ kind: "error" as const, code: "session_not_found" as const }]), { kind: "error", code: "internal" });
      const result = restart === 1 ? await startOf(transportFor(), prepared) : await resumeSession(world.home, 1, transportFor());
      expect(result).toEqual(restart === 1 ? { outcome: "unknown" } : "verify");
      expect(session(prepared.dir)).toMatchObject({ state: "refused:rate_limited", attachAttempts: restart });
      expect(front.counts.attaches).toBe(restart);
    }
    // The view read now says no claim exists, but three attaches have been sent.
    front.attachScript.push({ kind: "accept" });
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "attach_attempts_exhausted" });
    expect(front.counts).toMatchObject({ attaches: 3, accepts: 0 });
    expect(starts()).toEqual([]);
  });

  it("signature_expired is attempt-neutral: view read, then a fresh signature at once, same nonce", async () => {
    front.attachScript.push({ kind: "error", code: "signature_expired" }, { kind: "accept" });
    const prepared = await prepare();
    expect(await startOf(transportFor({ now: () => (world.clock += 1) }), prepared)).toEqual({ outcome: "started" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view", "attach"]);
    expect(sleeps).toEqual([]);
    expect(new Set(signed).size).toBe(2);
  });

  const terminal: SessionError[] = [...TERMINAL_SESSION_ERRORS];
  const consumed: SessionError[] = [...CLAIM_CONSUMED_SESSION_ERRORS];
  it.each([...terminal.map((code) => [code, "refused"] as const), ...consumed.map((code) => [code, "failed"] as const)])("%s is terminal (%s:): no view read is needed and no second request is ever sent", async (code, prefix) => {
    front.attachScript.push({ kind: "error", code, ...(code === "session_exists" ? { claimFirst: true } : {}) });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: code });
    expect(session(prepared.dir)).toMatchObject({ state: `${prefix}:${code}`, attachAttempts: 1 });
    if (code === "session_exists") expect(session(prepared.dir)?.lastView).toMatchObject({ state: "attaching", paymentId: prepared.call.paymentId });
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await bearers(runs[0]!.identity.token)).toBe(0);
    // A restarted requester: resume, start and collect all end the same way without touching the witness.
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: code });
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: code });
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: code });
    expect(front.counts).toMatchObject({ attaches: 1, views: 0, accepts: 0 });
    expect(starts()).toEqual([]);
    expect(runs).toHaveLength(1);
  });

  it("covers every code of the three sets", () => {
    expect(terminal.sort()).toEqual(["deadline_too_close", "execution_exists", "final_order_mismatch", "host_not_allowed", "order_mismatch", "payer_mismatch", "purchase_not_executable", "purchase_not_found", "session_exists", "session_request_invalid", "unauthorized", "upgrade_required"]);
    expect(consumed.sort()).toEqual(["claim_lapsed", "verifier_unreachable"]);
  });
});

describe("replay after publication (RT-22)", () => {
  it.each(["rate_limited", "final_order_unavailable"] as const)("a claim exists and the next request is refused %s: R reads the view, finds the record, attaches no more", async (code) => {
    // An earlier attach of R's holds the claim; this request is refused before the record is looked at.
    front.attachScript.push({ kind: "error", code, ...(code === "rate_limited" ? { retryAfterMs: 1_000 } : {}), claimFirst: true }, { kind: "accept" });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "session_exists" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view"]);
    expect(session(prepared.dir)).toMatchObject({ state: "failed:session_exists", attachAttempts: 1, lastView: { state: "attaching", nonce: prepared.nonce } });
    expect(sleeps).toEqual([]);
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_exists" });
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "session_exists" });
    expect(front.counts).toMatchObject({ attaches: 1, views: 1, accepts: 0 });
    expect(starts()).toEqual([]);
  });

  it.each(["rate_limited", "final_order_unavailable"] as const)("control: the same refusal %s with no record (the view read answers 404) is retried", async (code) => {
    front.attachScript.push({ kind: "error", code, ...(code === "rate_limited" ? { retryAfterMs: 1_000 } : {}) }, { kind: "accept" });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view", "attach"]);
    expect(front.counts.accepts).toBe(1);
  });

  it("the 101 lost on the way: the claim and the accept are consumed, the view says so, nothing is attached again", async () => {
    front.attachScript.push({ kind: "claim_then_drop" }, { kind: "accept" });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "session_exists" });
    expect(session(prepared.dir)).toMatchObject({ state: "failed:session_exists", endedReason: "peer_closed", lastView: { state: "closed" } });
    expect(front.counts).toMatchObject({ attaches: 1, views: 1, accepts: 1 });
    expect(starts()).toEqual([]);
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_exists" });
    expect(front.counts.attaches).toBe(1);
  });

  it("the 101 lost and the view read unusable: unknown now; on resume the view decides, and a record means never again", async () => {
    front.attachScript.push({ kind: "claim_then_drop" }, { kind: "accept" });
    front.viewScript.push({ kind: "hang" });
    const prepared = await prepare();
    expect(await startOf(transportFor({ answerTimeoutMs: 300 }), prepared)).toEqual({ outcome: "unknown" });
    expect(session(prepared.dir)).toMatchObject({ state: "unknown", attachAttempts: 1 });
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_interrupted" });
    expect(session(prepared.dir)).toMatchObject({ state: "failed:session_interrupted", lastView: { state: "closed" } });
    expect(front.counts).toMatchObject({ attaches: 1, accepts: 1 });
    expect(starts()).toEqual([]);
  });

  it("an answer that is not one (a 101 with another nonce, a view in answer to an attach, a redirect) starts nothing", async () => {
    const wrongNonce = `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${SESSION_UPGRADE_TOKEN}\r\n${HEADER_SESSION_NONCE}: ${"0".repeat(32)}\r\n\r\n`;
    const missingHeader = `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${SESSION_UPGRADE_TOKEN}\r\n\r\n`;
    const redirect = "HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
    front.attachScript.push({ kind: "raw", bytes: wrongNonce }, { kind: "raw", bytes: missingHeader }, { kind: "raw", bytes: redirect });
    const prepared = await prepare();
    // Each is `unknown`; the view read (404: no claim) permits the next attempt, up to the bound.
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "attach_attempts_exhausted" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view", "attach", "view", "attach", "view"]);
    expect(starts()).toEqual([]);
    expect(front.counts.bytesToVerifier).toBe(0);
    for (const run of runs) expect(await bearers(run.identity.token)).toBe(0);
  });

  it("no answer within the bound is unknown, and the binary is never started", async () => {
    front.attachScript.push({ kind: "hang" });
    front.viewScript.push({ kind: "error", code: "internal" });
    const prepared = await prepare();
    expect(await startOf(transportFor({ answerTimeoutMs: 300 }), prepared)).toEqual({ outcome: "unknown" });
    expect(session(prepared.dir)).toMatchObject({ state: "unknown", attachAttempts: 1 });
    expect(starts()).toEqual([]);
    // A later collect asks the witness; with no record it attaches again (the same nonce) and proves.
    const collected = await collectOf(transportFor(), prepared);
    expect("bundle" in collected).toBe(true);
    expect(front.requests.filter((entry) => entry.kind === "attach").map((entry) => entry.request?.nonce)).toEqual([prepared.nonce, prepared.nonce]);
    expect(front.counts.accepts).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Wave 1 carry-over: the limits of an answer are enforced on the wire
// ---------------------------------------------------------------------------------------------------------------

describe("wire boundary of an answer (design 3.5)", () => {
  const body = JSON.stringify({ error: "deadline_too_close" });

  it("a response head of exactly 8 KiB is read; one byte more is unknown, whatever it says", async () => {
    front.attachScript.push({ kind: "raw", bytes: rawAnswer(409, body, { headBytes: MAX_SESSION_HEADER_BYTES }) });
    const exact = await prepare();
    expect(await startOf(transportFor(), exact)).toEqual({ outcome: "refused", reason: "deadline_too_close" });
    expect(front.counts).toMatchObject({ attaches: 1, views: 0 });

    await reset();
    front.attachScript.push({ kind: "raw", bytes: rawAnswer(409, body, { headBytes: MAX_SESSION_HEADER_BYTES + 1 }) }, { kind: "error", code: "unauthorized" });
    const over = await prepare();
    // Not acted on as `deadline_too_close` (which is terminal): it is unknown, so the view read decides what follows.
    expect(await startOf(transportFor(), over)).toEqual({ outcome: "refused", reason: "unauthorized" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view", "attach"]);
  });

  it("an oversized 101 head is not an attach", async () => {
    const pad = "a".repeat(MAX_SESSION_HEADER_BYTES);
    const prepared = await prepare();
    front.attachScript.push({ kind: "raw", bytes: `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ${SESSION_UPGRADE_TOKEN}\r\n${HEADER_SESSION_NONCE}: ${prepared.nonce}\r\nx-pad: ${pad}\r\n\r\n` });
    front.viewScript.push({ kind: "error", code: "internal" });
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
    expect(session(prepared.dir)?.state).toBe("unknown");
    expect(starts()).toEqual([]);
  });

  it("more than 64 header lines, or a duplicated content-type, is unknown", async () => {
    const many = Array.from({ length: 62 }, (_, index) => `x-h${index}: v`);
    front.attachScript.push({ kind: "raw", bytes: rawAnswer(409, body, { extraHeaders: many }) });
    const prepared = await prepare();
    // 3 + 62 = 65 lines.
    front.viewScript.push({ kind: "error", code: "internal" });
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });

    await reset();
    front.attachScript.push({ kind: "raw", bytes: rawAnswer(409, body, { extraHeaders: ["content-type: application/json; charset=utf-8"] }) });
    front.viewScript.push({ kind: "error", code: "internal" });
    expect(await startOf(transportFor(), await prepare())).toEqual({ outcome: "unknown" });
  });

  it("a body of exactly 16 KiB is parsed; one byte more is unknown", async () => {
    front.attachScript.push({ kind: "raw", bytes: rawAnswer(409, body, { bodyBytes: MAX_SESSION_RESPONSE_BYTES }) });
    const exact = await prepare();
    expect(await startOf(transportFor(), exact)).toEqual({ outcome: "refused", reason: "deadline_too_close" });

    for (const contentLength of [true, false]) {
      await reset();
      // With a declared length the answer is dropped on the head; without one, when the 16 KiB + 1st byte arrives.
      front.attachScript.push({ kind: "raw", bytes: rawAnswer(409, body, { bodyBytes: MAX_SESSION_RESPONSE_BYTES + 1, contentLength }) }, { kind: "error", code: "unauthorized" });
      expect(await startOf(transportFor(), await prepare())).toEqual({ outcome: "refused", reason: "unauthorized" });
    }
  });

  it("an endless body is abandoned after 16 KiB: it is never accumulated", async () => {
    let written = 0;
    let clientClosed = false;
    const server = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json; charset=utf-8\r\nconnection: close\r\n\r\n");
        const chunk = Buffer.alloc(4096, 0x20);
        const timer = setInterval(() => {
          if (socket.destroyed || written > 64 * 1024 * 1024) return clearInterval(timer);
          written += chunk.length;
          socket.write(chunk);
        }, 2);
        socket.on("close", () => {
          clientClosed = true;
          clearInterval(timer);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    extraClosers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const prepared = await prepare(origin);
    setSession(prepared.dir, { state: "attach_sent", attachAttempts: 1 });
    // The view read (the same exchange as an attach answer): ambiguous, so on resume the call is never attached again.
    expect(await resumeSession(world.home, 1, transportFor({ answerTimeoutMs: 10_000 }, origin))).toEqual({ ended: "session_interrupted" });
    expect(await waitFor(() => clientClosed, 2000)).toBe(true);
    expect(written).toBeGreaterThan(MAX_SESSION_RESPONSE_BYTES);
    // Stopped within a few chunks of the limit, long before the answer timeout.
    expect(written).toBeLessThan(MAX_SESSION_RESPONSE_BYTES + 64 * 4096);
  });

  it("the view read is held to the same limits", async () => {
    const view = (extra: Parameters<typeof rawAnswer>[2]): Buffer => rawAnswer(404, JSON.stringify({ error: "session_not_found" }), extra);
    front.attachScript.push({ kind: "error", code: "mode_off" }, { kind: "error", code: "mode_off" }, { kind: "error", code: "unauthorized" });
    // At the limits: read, so the attach is retried. Over the head limit: unknown.
    front.viewScript.push({ kind: "raw", bytes: view({ headBytes: MAX_SESSION_HEADER_BYTES, bodyBytes: MAX_SESSION_RESPONSE_BYTES }) }, { kind: "raw", bytes: view({ headBytes: MAX_SESSION_HEADER_BYTES + 1 }) });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
    expect(front.requests.map((entry) => entry.kind)).toEqual(["attach", "view", "attach", "view"]);
    expect(session(prepared.dir)).toMatchObject({ state: "refused:mode_off", attachAttempts: 2 });
    // Over the body limit on resume: ambiguous, so never again.
    front.viewScript.push({ kind: "raw", bytes: view({ bodyBytes: MAX_SESSION_RESPONSE_BYTES + 1 }) });
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_interrupted" });
    expect(front.counts.attaches).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-8a (transport part): cleanup_unconfirmed, the prove supervisors, the resume rows this file decides
// ---------------------------------------------------------------------------------------------------------------

describe("cleanup_unconfirmed (RT-8a)", () => {
  it("an ambiguous recovery check deletes nothing, signals nothing more, and refuses the next paid call in this home", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    const prepared = await prepare();
    const asked: SupervisorIdentity[] = [];
    const ambiguous = transportFor({
      confirmGone: async (identity) => {
        asked.push(identity);
        return "ambiguous";
      },
    });
    expect(await startOf(ambiguous, prepared)).toEqual({ outcome: "refused", reason: "cleanup_unconfirmed" });
    expect(session(prepared.dir)?.state).toBe("failed:cleanup_unconfirmed");
    // Nothing of the run was deleted.
    const kept = runDirs(prepared.dir);
    expect(kept).toEqual([`executor-run-${runs[0]!.identity.token}`]);
    expect(existsSync(path.join(prepared.dir, kept[0]!, "order_final.json"))).toBe(true);
    expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(true);
    expect(asked).toEqual([runs[0]!.identity]);

    // Later: nothing is checked, signalled or deleted again, even by a transport whose check would say "empty".
    const later: SupervisorIdentity[] = [];
    const restarted = transportFor({ confirmGone: async (identity) => (later.push(identity), "empty") });
    expect(await resumeSession(world.home, 1, restarted)).toBe("cleanup_unconfirmed");
    expect(await startOf(restarted, prepared)).toEqual({ outcome: "refused", reason: "cleanup_unconfirmed" });
    expect(await collectOf(restarted, prepared)).toEqual({ earlyReason: "execution_failed", detail: "cleanup_unconfirmed" });
    expect(later).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual(kept);

    // No further paid call starts in this data directory: refused before any quote.
    expect(await restarted.reserve()).toEqual({ ok: false, reason: "cleanup_unconfirmed" });
    const quotes = world.router.counts.quote;
    const next = await planCall({ router: world.router, lab: world.lab, now: world.now, transport: restarted }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" });
    expect(next).toMatchObject({ ok: false, stage: "capacity", reason: "execution_capacity:cleanup_unconfirmed", signed: false });
    expect(world.router.counts.quote).toBe(quotes);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("on resume: a recorded identity that cannot be confirmed gone keeps the committed output untouched", async () => {
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    const kept = runDirs(prepared.dir);
    expect(await resumeSession(world.home, 1, transportFor({ confirmGone: async () => "ambiguous" }))).toBe("cleanup_unconfirmed");
    expect(runDirs(prepared.dir)).toEqual(kept);
    expect(existsSync(path.join(prepared.dir, kept[0]!, "executor", "private", "secret.json"))).toBe(true);
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "cleanup_unconfirmed" });
    expect(starts("executor-prove")).toEqual([]);
  });
});

describe("prove (RT-8a)", () => {
  const sessionDone = async (): Promise<Prepared> => {
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    return prepared;
  };

  it("each attempt has its own supervisor and token, and the directory follows the token", async () => {
    control({ prove: { exits: [1, 0] } });
    const prepared = await sessionDone();
    const sessionToken = session(prepared.dir)!.supervisor!.token;
    const collected = await collectOf(transportFor(), prepared);
    expect("bundle" in collected).toBe(true);
    const proves = runs.filter((run) => run.args.includes("executor-prove"));
    expect(proves).toHaveLength(2);
    const tokens = proves.map((run) => run.identity.token);
    expect(new Set([sessionToken, ...tokens]).size).toBe(3);
    expect(starts("executor-prove")).toEqual(tokens.map((token) => `executor-prove executor-run-${token}`));
    expect(session(prepared.dir)).toMatchObject({ state: "bundle_ready", prove: { attempts: 2, supervisor: { token: tokens[1] } }, runDirToken: tokens[1] });
    // The partial bundle of the failed attempt was not published.
    expect(JSON.parse(readFileSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE), "utf8"))).toMatchObject({ version: "fake-bundle-v1" });
    expect(runDirs(prepared.dir)).toEqual([]);
  });

  it("at most two attempts: then the output is removed and the call ends not verified", async () => {
    control({ prove: { exit: 1 } });
    const prepared = await sessionDone();
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "prove_failed" });
    expect(starts("executor-prove")).toHaveLength(2);
    expect(session(prepared.dir)).toMatchObject({ state: "failed:prove_failed", prove: { attempts: 2 } });
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(existsSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE))).toBe(false);
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "prove_failed" });
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "prove_failed" });
    expect(starts("executor-prove")).toHaveLength(2);
    expect(front.counts.attaches).toBe(1);
  });

  it("the bound counts across restarts", async () => {
    const prepared = await sessionDone();
    // A first requester dies while its first prove attempt is recorded (the counter is durable before the gate opens).
    setSession(prepared.dir, { prove: { attempts: 1, supervisor: await goneIdentity() } });
    control({ prove: { exit: 1 } });
    expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "prove_failed" });
    expect(starts("executor-prove")).toHaveLength(1);
    expect(session(prepared.dir)).toMatchObject({ state: "failed:prove_failed", prove: { attempts: 2 } });
  });

  it("not after the attest deadline", async () => {
    const prepared = await sessionDone();
    world.clock = prepared.call.deadlines!.returnBundleBy;
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "attest_deadline_passed" });
    expect(starts("executor-prove")).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual([]);
  });

  it("supervisor death during prove: the prover is killed by the recovery check before the next attempt", async () => {
    control({ prove: { sleepMs: 60_000 } });
    const prepared = await sessionDone();
    let first: SupervisorIdentity | undefined;
    const transport = transportFor({
      supervisor: async (file, args, gated) => {
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        if (first === undefined) {
          first = run.identity;
          // Once the prover runs, its supervisor is killed from outside; the second attempt proves quickly.
          void waitFor(() => starts("executor-prove").length === 1).then(() => {
            control({});
            process.kill(run.identity.pgid, "SIGKILL");
          });
        }
        return run;
      },
    });
    const collected = await collectOf(transport, prepared);
    expect("bundle" in collected).toBe(true);
    expect(starts("executor-prove")).toHaveLength(2);
    expect(await bearers(first!.token)).toBe(0);
    expect(session(prepared.dir)).toMatchObject({ state: "bundle_ready", prove: { attempts: 2 } });
  });

  it("a crash before the prove identity and counter are durable: the prover never started, and nothing was counted", async () => {
    const prepared = await sessionDone();
    const before = session(prepared.dir)!;
    const dying = transportFor({
      supervisor: async (file, args, gated) => {
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        // The requester dies here: its end of the control pipe closes, and nothing after this line runs.
        await run.stop();
        throw new Error("requester died");
      },
    });
    await expect(collectOf(dying, prepared)).rejects.toThrow("requester died");
    expect(starts("executor-prove")).toEqual([]);
    expect(session(prepared.dir)).toEqual(before);
    expect(runDirs(prepared.dir)).toEqual([`executor-run-${before.runDirToken!}`]);
    expect(await bearers(runs.at(-1)!.identity.token)).toBe(0);
    // The restarted requester proves; this is the first counted attempt.
    expect("bundle" in (await collectOf(transportFor(), prepared))).toBe(true);
    expect(session(prepared.dir)).toMatchObject({ state: "bundle_ready", prove: { attempts: 1 } });
  });

  it("a crash between the prove identity write and the rename: the output is found under its old name", async () => {
    const prepared = await sessionDone();
    const old = session(prepared.dir)!.runDirToken!;
    setSession(prepared.dir, { prove: { attempts: 1, supervisor: await goneIdentity() } });
    expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
    expect(runDirs(prepared.dir)).toEqual([`executor-run-${old}`]);
    expect("bundle" in (await collectOf(transportFor(), prepared))).toBe(true);
    expect(session(prepared.dir)).toMatchObject({ state: "bundle_ready", prove: { attempts: 2 } });
  });

  it("a crash between the bundle's rename and its digest record: the published bundle is the commit", async () => {
    const prepared = await sessionDone();
    const bytes = Buffer.from(JSON.stringify({ version: "fake-bundle-v1", ciphertext: "c1-published", proof: "p" }));
    writeFileSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE), bytes, { mode: 0o600 });
    writeFileSync(path.join(prepared.dir, `${LOCAL_BUNDLE_FILE}.tmp`), "{\"partial\":");
    expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
    expect(session(prepared.dir)).toMatchObject({ state: "bundle_ready", bundleSha256: sha256Hex(bytes) });
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await collectOf(transportFor(), prepared)).toMatchObject({ bundleSha256: sha256Hex(bytes) });
    expect(starts("executor-prove")).toEqual([]);
  });

  it("a published bundle that was changed afterwards is not returned", async () => {
    const prepared = await sessionDone();
    expect("bundle" in (await collectOf(transportFor(), prepared))).toBe(true);
    writeFileSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE), "{\"version\":\"other\"}");
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "no_bundle", detail: "local_bundle_missing_or_modified" });
  });
});

describe("resume rows this transport decides (design 5.5)", () => {
  it("never sent (prepared, supervised): a leftover run directory is removed and the session starts", async () => {
    for (const state of ["prepared", "supervised"] as const) {
      const prepared = await prepare();
      const leftover = path.join(prepared.dir, `executor-run-${newSupervisorToken()}`);
      mkdirSync(leftover);
      setSession(prepared.dir, { state, ...(state === "supervised" ? { supervisor: await goneIdentity() } : {}) });
      expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
      expect(existsSync(leftover)).toBe(false);
      expect(session(prepared.dir)).toMatchObject({ state: "session_done", attachAttempts: 1 });
      expect(front.counts.views).toBe(0);
      await reset();
    }
  });

  it("attach_sent: the view read decides — 404 attaches again with the same nonce, a record or no answer never does", async () => {
    const prepared = await prepare();
    setSession(prepared.dir, { state: "attach_sent", attachAttempts: 1, supervisor: await goneIdentity() });
    expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
    expect(front.requests.map((entry) => entry.kind)).toEqual(["view", "attach"]);
    expect(front.requests[1]!.request?.nonce).toBe(prepared.nonce);
    expect(session(prepared.dir)).toMatchObject({ state: "session_done", attachAttempts: 2 });

    for (const viewAnswer of ["record", "internal", "unauthorized"] as const) {
      await reset();
      const other = await prepare();
      const leftover = path.join(other.dir, `executor-run-${newSupervisorToken()}`);
      mkdirSync(path.join(leftover, "executor", "private"), { recursive: true });
      writeFileSync(path.join(leftover, "executor", "private", "secret.json"), "{}");
      setSession(other.dir, { state: "attach_sent", attachAttempts: 1 });
      // Either the witness holds a record of this purchase (the lost attach claimed it), or it gives no usable answer.
      if (viewAnswer === "record") front.claim = { version: SESSION_VIEW_VERSION, paymentId: other.call.paymentId, nonce: other.nonce, finalOrderSha256: other.call.finalOrderSha256!, state: "attaching", createdAtMs: world.now(), witness: { origin: front.origin, routerRecipient: USDC } };
      else front.viewScript.push({ kind: "error", code: viewAnswer });
      expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_interrupted" });
      expect(session(other.dir)?.state).toBe("failed:session_interrupted");
      expect(front.counts).toMatchObject({ attaches: 0, views: 1 });
      expect(existsSync(leftover)).toBe(false);
      expect(starts()).toEqual([]);
    }
  });

  it("attached, gate_opened: the session may have started — not verified, nothing is asked, the plaintext is removed", async () => {
    for (const state of ["attached", "gate_opened"] as const) {
      const prepared = await prepare();
      const leftover = path.join(prepared.dir, `executor-run-${newSupervisorToken()}`);
      mkdirSync(path.join(leftover, "executor", "private"), { recursive: true });
      writeFileSync(path.join(leftover, "executor", "private", "secret.json"), "{\"payload_hex\":\"00\"}");
      setSession(prepared.dir, { state, attachAttempts: 1, supervisor: await goneIdentity() });
      expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_interrupted" });
      expect(session(prepared.dir)?.state).toBe("failed:session_interrupted");
      expect(existsSync(leftover)).toBe(false);
      expect(front.requests).toEqual([]);
      expect(starts()).toEqual([]);
      await reset();
    }
  });

  it("session_done whose output is missing or differs from the recorded digest: removed, not verified", async () => {
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    const kept = path.join(prepared.dir, runDirs(prepared.dir)[0]!);
    writeFileSync(path.join(kept, "executor", "private", "secret.json"), "{\"payload_hex\":\"ff\"}");
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_output_missing" });
    expect(session(prepared.dir)?.state).toBe("failed:session_output_missing");
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "session_output_missing" });
    expect(starts("executor-prove")).toEqual([]);
  });

  it("a live process of a recorded run is stopped before anything is read or removed", async () => {
    // A session whose binary is still running when the requester "restarts" (its supervisor was killed from outside).
    control({ session: { holdMs: 60_000 } });
    const prepared = await prepare();
    const pending = startOf(transportFor(), prepared);
    expect(await waitFor(() => starts("executor-session").length === 1)).toBe(true);
    const identity = session(prepared.dir)!.supervisor!;
    expect(session(prepared.dir)?.state).toBe("gate_opened");
    // The binary is frozen first, so it stays alive (with its token) until the recovery check stops it. Without this
    // it ends by itself (exit 7) when the dying requester closes the forwarder, racing that check's first `ps`
    // listing: a node process in the middle of its own exit is listed with state "Ss" and command "(node)" (no
    // token), which the check rightly answers `ambiguous` -> `cleanup_unconfirmed`.
    const binary = (await listProcesses()).filter((entry) => entry.pgid === identity.pgid && entry.pid !== identity.pgid && entry.command.includes(identity.token));
    expect(binary).toHaveLength(1);
    process.kill(binary[0]!.pid, "SIGSTOP");
    process.kill(identity.pgid, "SIGKILL");
    // The dying requester's own start ends failed; what matters is the next one.
    expect(await pending).toEqual({ outcome: "refused", reason: "executor_session_failed" });
    // A stopped process cannot end by itself: it is gone because the recovery check killed it.
    expect(await bearers(identity.token)).toBe(0);
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "executor_session_failed" });
    expect(front.counts.attaches).toBe(1);
  });

  it("resumeSession refuses a home that is not the transport's, and a call record it cannot read", async () => {
    await prepare();
    expect(await resumeSession(path.join(world.root, "elsewhere"), 1, transportFor())).toEqual({ ended: "execution_transport_mismatch" });
    expect(await resumeSession(world.home, 7, transportFor())).toEqual({ ended: "call_record_missing_or_modified" });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// RT-30: environment and output of the binary
// ---------------------------------------------------------------------------------------------------------------

describe("environment and output of the binary (RT-30)", () => {
  const SECRETS: Record<string, string> = { SUBETHA_PAYER_PRIVATE_KEY: "0xFAKE-FUNDING-KEY-MARKER", SUBETHA_ROUTER_TOKEN: "FAKE-TOKEN-MARKER", HOME: "/fake/home/MARKER", HTTPS_PROXY: "http://FAKE-PROXY-MARKER.invalid:1" };
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(Object.keys(SECRETS).map((name) => [name, process.env[name]]));
    Object.assign(process.env, SECRETS);
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("session and prove see exactly PATH and DELIVERY_SRS_DAT, their output is kept nowhere, and core dumps are off", async () => {
    const prepared = await prepare();
    const transport = transportFor();
    expect(await startOf(transport, prepared)).toEqual({ outcome: "started" });
    expect("bundle" in (await collectOf(transport, prepared))).toBe(true);

    const dumps = readFileSync(envDumpFile, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as { command: string; env: Record<string, string>; coreLimit: string });
    expect(dumps.map((dump) => dump.command)).toEqual(["executor-session", "executor-prove"]);
    for (const dump of dumps) {
      // macOS adds this one variable inside every process that loads CoreFoundation; R does not pass it.
      const names = Object.keys(dump.env).filter((name) => name !== "__CF_USER_TEXT_ENCODING").sort();
      expect(names).toEqual(["DELIVERY_SRS_DAT", "PATH"]);
      expect(dump.env["PATH"]).toBe("/usr/bin:/bin");
      expect(dump.env["DELIVERY_SRS_DAT"]).toBe(controlFile);
      expect(JSON.stringify(dump.env)).not.toContain("MARKER");
      expect(dump.coreLimit).toBe("0");
    }

    // What the fake wrote to stdout and stderr is in no file under the requester's directories.
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) files.push(full);
      }
    };
    walk(world.root);
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("stdout executor-");
      expect(text, file).not.toContain("stderr executor-");
    }
    // No lab log of the session or the prove exists (this transport does not use the logging runner for them).
    expect(readdirSync(prepared.dir).filter((entry) => /session|prove/.test(entry))).toEqual([]);
    // After the proof the plaintext is in no file under the home either.
    for (const file of files.filter((entry) => entry.startsWith(world.home))) expect(readFileSync(file, "utf8"), file).not.toContain(MARKER);
  });
});

describe("pause points", () => {
  it("are the frozen names of the fake executor's header", () => {
    const header = readFileSync(FAKE, "utf8");
    for (const name of SESSION_PAUSE_POINTS) expect(header).toContain(`//      ${name} `);
    expect(SESSION_PAUSE_POINTS).toHaveLength(13);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Review round 1
// ---------------------------------------------------------------------------------------------------------------

describe("forwarder: an upstream that arrives late or already closed", () => {
  const connect = (port: number): Promise<net.Socket> =>
    new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.once("connect", () => resolve(socket));
      socket.once("error", reject);
    });
  const settled = async (promise: Promise<void>, ms: number): Promise<boolean> => Promise.race([promise.then(() => true), sleep(ms).then(() => false)]);

  it("`closed` waits for a pending upstream after the local side has gone, and that upstream is destroyed", async () => {
    let supply: (stream: Duplex) => void = () => undefined;
    const forwarder = await startForwarder({ connectUpstream: () => new Promise<Duplex>((resolve) => (supply = resolve)) });
    const local = await connect(forwarder.port);
    local.destroy();
    // The local side is closed and the listener too, but the upstream has not been handed over yet.
    expect(await settled(forwarder.closed, 400)).toBe(false);
    const late = new PassThrough();
    supply(late);
    expect(await settled(forwarder.closed, 2000)).toBe(true);
    expect(late.destroyed).toBe(true);
  });

  it("the same after `close()`", async () => {
    let supply: (stream: Duplex) => void = () => undefined;
    const forwarder = await startForwarder({ connectUpstream: () => new Promise<Duplex>((resolve) => (supply = resolve)) });
    const local = await connect(forwarder.port);
    await sleep(50);
    forwarder.close();
    expect(await settled(forwarder.closed, 300)).toBe(false);
    const late = new PassThrough();
    supply(late);
    expect(await settled(forwarder.closed, 2000)).toBe(true);
    expect(late.destroyed).toBe(true);
    local.destroy();
  });

  it("an upstream that was destroyed before it was handed over closes the local side and is not waited for", async () => {
    const dead = new PassThrough();
    dead.destroy();
    await new Promise<void>((resolve) => dead.once("close", () => resolve()));
    const forwarder = await startForwarder({ connectUpstream: () => dead });
    const local = await connect(forwarder.port);
    const localClosed = new Promise<void>((resolve) => local.once("close", () => resolve()));
    expect(await settled(localClosed, 2000)).toBe(true);
    expect(await settled(forwarder.closed, 2000)).toBe(true);
  });
});

describe("answers that must not be acted on", () => {
  it("an interim 1xx response makes the whole answer unknown, whatever follows it", async () => {
    const final = rawAnswer(409, JSON.stringify({ error: "deadline_too_close" }));
    for (const interim of ["HTTP/1.1 100 Continue\r\n\r\n", "HTTP/1.1 103 Early Hints\r\nlink: </x>; rel=preload\r\n\r\n"]) {
      front.attachScript.push({ kind: "raw", bytes: Buffer.concat([Buffer.from(interim), final]) });
      front.viewScript.push({ kind: "error", code: "internal" });
      const prepared = await prepare();
      // Not acted on as the terminal `deadline_too_close` that follows the interim head.
      expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
      expect(session(prepared.dir)).toMatchObject({ state: "unknown", attachAttempts: 1 });
      expect(starts()).toEqual([]);
      await reset();
    }
    // The view read too: an interim head before a 404 is not "no claim exists".
    front.attachScript.push({ kind: "error", code: "mode_off" });
    front.viewScript.push({ kind: "raw", bytes: Buffer.concat([Buffer.from("HTTP/1.1 100 Continue\r\n\r\n"), rawAnswer(404, JSON.stringify({ error: "session_not_found" }))]) });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
    expect(front.counts.attaches).toBe(1);
  });

  it("a server certificate that does not verify: no request reaches the server, nothing is started", async () => {
    const { key, cert } = makeTestCert();
    let requests = 0;
    let secureConnections = 0;
    const server = createHttpsServer({ key, cert }, () => void (requests += 1));
    server.on("upgrade", (_req, socket) => {
      requests += 1;
      socket.destroy();
    });
    server.on("secureConnection", () => void (secureConnections += 1));
    server.on("tlsClientError", () => undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    extraClosers.push(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
    const origin = `https://${TEST_HOSTNAME}:${(server.address() as AddressInfo).port}`;
    // The name resolves to the loopback server, but its self-signed certificate is NOT given as a CA.
    const lookup = (_host: string, lookupOptions: { all?: boolean }, callback: (...values: unknown[]) => void): void => (lookupOptions.all === true ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4));
    const request = ((url: URL, requestOptions: RequestOptions) => httpsRequest(url, { ...requestOptions, lookup } as RequestOptions)) as unknown as typeof httpsRequest;
    const prepared = await prepare(origin);
    // The attach and the view read that follows both fail in the handshake: unknown, resolved only by a later view read.
    expect(await startOf(transportFor({ request }, origin), prepared)).toEqual({ outcome: "unknown" });
    expect(requests).toBe(0);
    expect(session(prepared.dir)).toMatchObject({ state: "unknown", attachAttempts: 1 });
    expect(starts()).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual([]);
    void secureConnections;
  });

  it("nothing is sent between the request head and the 101", async () => {
    // The front holds its answer back; whatever arrived on the connection in the meantime is counted by the double.
    front.attachScript.push({ kind: "accept", before: async () => void (await sleep(400)) });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    expect(front.requests[0]!.headLength).toBe(0);
    expect(front.counts.bytesBefore101).toBe(0);
    expect(front.counts.bytesToVerifier).toBe(Buffer.byteLength(`HELLO ${MARKER}\n`));
    // Nor when the answer never comes.
    await reset();
    front.attachScript.push({ kind: "hang" });
    front.viewScript.push({ kind: "error", code: "internal" });
    expect(await startOf(transportFor({ answerTimeoutMs: 400 }), await prepare())).toEqual({ outcome: "unknown" });
    expect(front.counts.bytesBefore101).toBe(0);
  });
});

describe("cleanup quarantine survives an interrupted write", () => {
  const realWrite = fsHooks.write;
  afterEach(() => {
    fsHooks.write = realWrite;
  });
  const marker = (): string => path.join(world.home, CLEANUP_MARKER_FILE);

  it("the home block is durable before the call's terminal state: a crash between them still blocks purchases", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    const prepared = await prepare();
    let checked = false;
    let stateWhenMarkerAppeared: string | undefined;
    fsHooks.write = (fd, bytes, offset, length) => {
      // The first write after the marker is in place is the terminal state's: the requester "dies" there.
      if (checked && stateWhenMarkerAppeared === undefined && existsSync(marker())) {
        stateWhenMarkerAppeared = session(prepared.dir)!.state;
        throw new Error("requester died");
      }
      return realWrite(fd, bytes, offset, length);
    };
    const dying = transportFor({ confirmGone: async () => ((checked = true), "ambiguous") });
    expect(await startOf(dying, prepared)).toEqual({ outcome: "unknown" });
    fsHooks.write = realWrite;
    // The terminal state never reached the disk, the marker did.
    expect(stateWhenMarkerAppeared).toBe("refused:unauthorized");
    expect(session(prepared.dir)?.state).toBe("refused:unauthorized");
    expect(existsSync(marker())).toBe(true);
    expect(await transportFor().reserve()).toEqual({ ok: false, reason: "cleanup_unconfirmed" });
    const quotes = world.router.counts.quote;
    expect(await planCall({ router: world.router, lab: world.lab, now: world.now, transport: transportFor() }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: false, stage: "capacity", signed: false });
    expect(world.router.counts.quote).toBe(quotes);
  });

  it("the marker write fails: the call's terminal state alone blocks purchases, and the marker is written again", async () => {
    front.attachScript.push({ kind: "error", code: "unauthorized" });
    const prepared = await prepare();
    let checked = false;
    let failed = 0;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (checked && failed === 0) {
        failed += 1;
        throw new Error("disk error");
      }
      return realWrite(fd, bytes, offset, length);
    };
    expect(await startOf(transportFor({ confirmGone: async () => ((checked = true), "ambiguous") }), prepared)).toEqual({ outcome: "refused", reason: "cleanup_unconfirmed" });
    fsHooks.write = realWrite;
    expect(failed).toBe(1);
    expect(existsSync(marker())).toBe(false);
    expect(session(prepared.dir)?.state).toBe("failed:cleanup_unconfirmed");
    // A restarted requester (another transport object): refused from the durable state. A direct `reserve()` holds no
    // `plan.lock` and publishes nothing (specs/requester-quarantine-resolve.md 3.2); the planner, which holds it, is
    // refused too and repairs the marker.
    expect(await transportFor().reserve()).toEqual({ ok: false, reason: "cleanup_unconfirmed" });
    expect(existsSync(marker())).toBe(false);
    expect(await planCall({ router: world.router, lab: world.lab, now: world.now, transport: transportFor() }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: false, stage: "capacity", signed: false });
    expect(existsSync(marker())).toBe(true);
  });

  it("a durable cleanup failure without its marker is reconciled by reserve and by recovery", async () => {
    const prepared = await prepare();
    const leftover = path.join(prepared.dir, `executor-run-${newSupervisorToken()}`);
    mkdirSync(leftover);
    setSession(prepared.dir, { state: "failed:cleanup_unconfirmed", attachAttempts: 1 });
    expect(existsSync(marker())).toBe(false);
    expect(await transportFor().reserve()).toEqual({ ok: false, reason: "cleanup_unconfirmed" });
    // Refused, and without `plan.lock` nothing is published (specs/requester-quarantine-resolve.md 3.2).
    expect(existsSync(marker())).toBe(false);
    expect(await resumeSession(world.home, 1, transportFor())).toBe("cleanup_unconfirmed");
    expect(existsSync(marker())).toBe(true);
    rmSync(marker());
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "cleanup_unconfirmed" });
    expect(existsSync(marker())).toBe(true);
    // Still nothing of the run was deleted.
    expect(existsSync(leftover)).toBe(true);
    expect(front.requests).toEqual([]);
  });
});

describe("prove never starts or runs past the attest deadline", () => {
  const realFsyncDir = fsHooks.fsyncDir;
  afterEach(() => {
    fsHooks.fsyncDir = realFsyncDir;
  });
  const sessionDone = async (): Promise<Prepared> => {
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    return prepared;
  };
  const expired = async (prepared: Prepared, result: unknown): Promise<void> => {
    expect(result).toEqual({ earlyReason: "execution_failed", detail: "attest_deadline_passed" });
    // The prover was never started; the retained output is gone; nothing of the prove supervisor is alive.
    expect(starts("executor-prove")).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(session(prepared.dir)).toMatchObject({ state: "failed:attest_deadline_passed" });
    for (const run of runs) expect(await bearers(run.identity.token)).toBe(0);
    expect(existsSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE))).toBe(false);
    expect(existsSync(path.join(world.home, PROVE_LOCK_FILE))).toBe(false);
  };

  it("the deadline passes while the prove supervisor starts up", async () => {
    const prepared = await sessionDone();
    world.clock = prepared.call.deadlines!.returnBundleBy - 100;
    const transport = transportFor({
      supervisor: async (file, args, gated) => {
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        world.clock += 200;
        return run;
      },
    });
    await expired(prepared, await collectOf(transport, prepared));
  });

  it("the deadline passes between the identity write and the opening of the gate", async () => {
    const prepared = await sessionDone();
    world.clock = prepared.call.deadlines!.returnBundleBy - 100;
    let advanced = false;
    fsHooks.fsyncDir = (dir) => {
      realFsyncDir(dir);
      if (!advanced && dir === prepared.dir && session(prepared.dir)?.prove !== undefined) {
        advanced = true;
        world.clock += 200;
      }
    };
    const result = await collectOf(transportFor(), prepared);
    expect(advanced).toBe(true);
    // The attempt was counted (its identity is durable), but its gate was never opened.
    expect(session(prepared.dir)?.prove?.attempts).toBe(1);
    await expired(prepared, result);
  });

  it("a prover still running at the deadline is stopped then, not after its relative timeout", async () => {
    control({ prove: { sleepMs: 60_000 } });
    const prepared = await sessionDone();
    // A clock that runs: 1.5 s before the attest deadline, with a relative prove timeout of 15 minutes.
    const base = prepared.call.deadlines!.returnBundleBy - 1_500;
    const t0 = Date.now();
    const began = Date.now();
    const ends: (number | undefined)[] = [];
    const result = await collectOf(
      transportFor({
        now: () => base + (Date.now() - t0),
        supervisor: async (file, args, gated) => {
          ends.push(gated.deadlineAtMs);
          const run = await startGated(file, args, gated);
          runs.push({ args: [...args], identity: run.identity });
          return run;
        },
      }),
      prepared,
    );
    expect(result).toEqual({ earlyReason: "execution_failed", detail: "attest_deadline_passed" });
    // The supervisor was given the attest deadline itself, as an absolute time on this machine's clock.
    expect(ends).toHaveLength(1);
    expect(Math.abs(ends[0]! - (t0 + 1_500))).toBeLessThan(250);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(starts("executor-prove")).toHaveLength(1);
    expect(runDirs(prepared.dir)).toEqual([]);
    for (const run of runs) expect(await bearers(run.identity.token)).toBe(0);
  });
});

describe("ownership across requester processes", () => {
  const REPO = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
  /** A second requester process: the real transport on the same home, driven from its arguments. */
  const OTHER = `
const [repo, home, origin, control, fake, mode, callNumber] = process.argv.slice(1);
const { RequesterExecutorTransport } = await import(repo + "/agents/requester/src/transport-requester-executor.ts");
const { loadCall } = await import(repo + "/agents/requester/src/plan-call.ts");
const { signPersonalWithKey } = await import(repo + "/agents/requester/src/router.ts");
const { canonicalFinalOrder } = await import(repo + "/packages/protocol/src/index.ts");
const { readExecution } = await import(repo + "/agents/requester/src/transport-local.ts");
const { readFileSync } = await import("node:fs");
const transport = new RequesterExecutorTransport({
  home, witnessOrigin: origin, access: { principalId: "witness-judge", token: "witness-token" },
  signText: (text) => signPersonalWithKey(process.env.TEST_FUNDING_KEY, text),
  delivery: { file: process.execPath, prefixArgs: [fake], srsFile: control },
  preflight: async () => ({ ok: true }), now: () => Number(process.env.TEST_NOW), killGraceMs: 300,
});
const loaded = loadCall(home, Number(callNumber));
process.stdout.write("ready\\n");
let result;
if (mode === "collect") {
  const collected = await transport.collect(loaded.call, { ownerKey: loaded.ownerKey });
  result = { bundle: "bundle" in collected, detail: collected.detail };
} else {
  const order = canonicalFinalOrder(readFileSync(loaded.dir + "/order_final.json"), "lab");
  result = await transport.start(loaded.call, { ownerKey: loaded.ownerKey, finalOrder: order.value.bytes, idempotencyKey: readExecution(loaded.dir).idempotencyKey });
}
process.stdout.write(JSON.stringify(result) + "\\n");
process.exit(0);
`;
  const others: ChildProcess[] = [];
  afterEach(() => {
    for (const child of others.splice(0)) child.kill("SIGKILL");
  });
  const other = (mode: "collect" | "start", callNumber: number): { child: ChildProcess; lines: () => string[]; exited: Promise<void> } => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", OTHER, REPO, world.home, front.origin, controlFile, FAKE, mode, String(callNumber)], {
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", TEST_FUNDING_KEY: world.fundingKey, TEST_NOW: String(world.clock) },
    });
    others.push(child);
    let out = "";
    let err = "";
    child.stdout!.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")));
    child.stderr!.on("data", (chunk: Buffer) => void (err += chunk.toString("utf8")));
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    void exited.then(() => {
      if (!out.includes("ready")) throw new Error(`the second requester did not start: ${err.slice(0, 2000)}`);
    });
    return { child, lines: () => out.split("\n").filter((line) => line.length > 0), exited };
  };
  const lockOf = (dir: string): string => path.join(dir, SESSION_LOCK_FILE);
  const writeLock = async (file: string, owner: { pid: number; bootId?: string }): Promise<void> => writeFileSync(file, `${JSON.stringify({ version: "subetha-requester-lock-v1", pid: owner.pid, bootId: owner.bootId ?? (await readBootId()), processStartedAtMs: 1, token: newSupervisorToken() })}\n`);
  /** The pid of a process that existed and is certainly gone. */
  const deadPid = async (): Promise<number> => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    return child.pid!;
  };

  it("two processes proving different calls of one home: the second prove starts only after the first has finished", async () => {
    const one = await prepare(front.origin, 1);
    expect(await startOf(transportFor(), one)).toEqual({ outcome: "started" });
    front.claim = undefined;
    const two = await prepare(front.origin, 2);
    expect(await startOf(transportFor(), two)).toEqual({ outcome: "started" });
    control({ prove: { sleepMs: 2_000 } });

    const first = other("collect", 1);
    expect(await waitFor(() => starts("executor-prove").length === 1, 20_000)).toBe(true);
    expect(existsSync(path.join(world.home, PROVE_LOCK_FILE))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(world.home, PROVE_LOCK_FILE), "utf8"))).toMatchObject({ pid: first.child.pid });
    // This process now proves call 2. Its prove supervisor must not exist before call 1's bundle is published.
    let firstPublishedWhenSecondStarted: boolean | undefined;
    const second = transportFor({
      supervisor: async (file, args, gated) => {
        firstPublishedWhenSecondStarted = existsSync(path.join(one.dir, LOCAL_BUNDLE_FILE));
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        return run;
      },
    });
    const collected = await collectOf(second, two);
    expect("bundle" in collected).toBe(true);
    expect(firstPublishedWhenSecondStarted).toBe(true);
    await first.exited;
    expect(JSON.parse(first.lines().at(-1)!)).toEqual({ bundle: true });
    expect(starts("executor-prove")).toHaveLength(2);
    expect(existsSync(path.join(world.home, PROVE_LOCK_FILE))).toBe(false);
    expect(session(one.dir)?.prove?.attempts).toBe(1);
    expect(session(two.dir)?.prove?.attempts).toBe(1);
  }, 60_000);

  it("a session owned by another live process is left alone: nothing is signalled, read as final, sent or changed", async () => {
    control({ session: { holdMs: 60_000 } });
    const prepared = await prepare();
    const owner = other("start", 1);
    expect(await waitFor(() => starts("executor-session").length === 1 && session(prepared.dir)?.state === "gate_opened", 20_000)).toBe(true);
    const identity = session(prepared.dir)!.supervisor!;
    expect(JSON.parse(readFileSync(lockOf(prepared.dir), "utf8"))).toMatchObject({ pid: owner.child.pid });
    const attaches = front.counts.attaches;

    const checked: SupervisorIdentity[] = [];
    const intruder = (): RequesterExecutorTransport => transportFor({ confirmGone: async (id) => (checked.push(id), "empty"), lockWaitMs: 400 });
    expect(await resumeSession(world.home, 1, intruder())).toBe("verify");
    expect(await startOf(intruder(), prepared)).toEqual({ outcome: "unknown" });
    expect(await collectOf(intruder(), prepared)).toEqual({ earlyReason: "execution_unreachable", detail: "session_busy" });
    // The owner's run is untouched.
    expect(checked).toEqual([]);
    expect(session(prepared.dir)).toMatchObject({ state: "gate_opened", attachAttempts: 1 });
    expect(await bearers(identity.token)).toBeGreaterThanOrEqual(2);
    expect(runDirs(prepared.dir)).toEqual([`executor-run-${identity.token}`]);
    expect(front.counts).toMatchObject({ attaches, views: 0 });
    expect(starts()).toHaveLength(1);

    // The owner dies. Its lock is abandoned (no such process); only now does recovery act.
    owner.child.kill("SIGKILL");
    await owner.exited;
    expect(await waitFor(async () => (await bearers(identity.token)) === 0)).toBe(true);
    expect(await resumeSession(world.home, 1, transportFor())).toEqual({ ended: "session_interrupted" });
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(existsSync(lockOf(prepared.dir))).toBe(false);
    expect(front.counts.attaches).toBe(attaches);
  }, 60_000);

  it("a lock whose owner cannot be shown to be gone is never taken over", async () => {
    const prepared = await prepare();
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    others.push(live);
    const cases: (() => Promise<void> | void)[] = [
      () => writeFileSync(lockOf(prepared.dir), "not json"),
      () => writeFileSync(lockOf(prepared.dir), ""),
      () => writeLock(lockOf(prepared.dir), { pid: live.pid! }),
      // A live process with that pid and an unreadable boot id: no proof that the owner is gone.
      () => writeLock(lockOf(prepared.dir), { pid: live.pid!, bootId: "unknown" }),
      // This very process (another transport object could be the owner).
      () => writeLock(lockOf(prepared.dir), { pid: process.pid }),
    ];
    for (const plant of cases) {
      await plant();
      const before = readFileSync(lockOf(prepared.dir), "utf8");
      expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
      expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
      expect(await collectOf(transportFor({ lockWaitMs: 250 }), prepared)).toEqual({ earlyReason: "execution_unreachable", detail: "session_busy" });
      expect(readFileSync(lockOf(prepared.dir), "utf8")).toBe(before);
    }
    // An interrupted take-over (its guard file is still there) of an abandoned lock: left alone too.
    await writeLock(lockOf(prepared.dir), { pid: await deadPid() });
    writeFileSync(`${lockOf(prepared.dir)}.takeover`, "");
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
    expect(front.requests).toEqual([]);
    expect(runs).toEqual([]);
    expect(session(prepared.dir)).toBeUndefined();
  });

  it("an abandoned lock (its process is gone, or it is from another boot) is taken over, and released afterwards", async () => {
    const prepared = await prepare();
    await writeLock(lockOf(prepared.dir), { pid: await deadPid() });
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    expect(existsSync(lockOf(prepared.dir))).toBe(false);

    await writeLock(lockOf(prepared.dir), { pid: process.pid, bootId: "00000000-0000-4000-8000-000000000000" });
    await writeLock(path.join(world.home, PROVE_LOCK_FILE), { pid: await deadPid() });
    expect("bundle" in (await collectOf(transportFor(), prepared))).toBe(true);
    expect(existsSync(lockOf(prepared.dir))).toBe(false);
    expect(existsSync(path.join(world.home, PROVE_LOCK_FILE))).toBe(false);
  });

  it("the home's prove lock held by a live process: collect waits, then gives up without proving", async () => {
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    others.push(live);
    await writeLock(path.join(world.home, PROVE_LOCK_FILE), { pid: live.pid! });
    expect(await collectOf(transportFor({ proveLockWaitMs: 400 }), prepared)).toEqual({ earlyReason: "execution_unreachable", detail: "prove_busy" });
    expect(starts("executor-prove")).toEqual([]);
    expect(session(prepared.dir)).toMatchObject({ state: "session_done" });
    // The output is retained for the process that gets the lock later.
    expect(runDirs(prepared.dir)).toHaveLength(1);
    live.kill("SIGKILL");
    await new Promise<void>((resolve) => live.once("exit", () => resolve()));
    expect("bundle" in (await collectOf(transportFor(), prepared))).toBe(true);
  });

  /**
   * Another requester process dies while it proves call 1, and its supervisor dies with it: the prover runs on, and
   * `prove.lock` (owner gone) names that run. Returns the abandoned run's identity and call 2, ready to be proved here.
   */
  const abandonedProver = async (): Promise<{ run: SupervisorIdentity; two: Prepared }> => {
    const one = await prepare(front.origin, 1);
    expect(await startOf(transportFor(), one)).toEqual({ outcome: "started" });
    front.claim = undefined;
    const two = await prepare(front.origin, 2);
    expect(await startOf(transportFor(), two)).toEqual({ outcome: "started" });
    control({ prove: { sleepMs: 60_000 } });
    const owner = other("collect", 1);
    const lockFile = path.join(world.home, PROVE_LOCK_FILE);
    const recorded = (): SupervisorIdentity | undefined => (existsSync(lockFile) ? (JSON.parse(readFileSync(lockFile, "utf8")) as { run?: SupervisorIdentity }).run : undefined);
    expect(await waitFor(() => starts("executor-prove").length === 1 && recorded() !== undefined, 20_000)).toBe(true);
    const run = recorded()!;
    // The lock names the prover's supervisor: the identity that call 1's own record holds.
    expect(run).toEqual(session(one.dir)!.prove!.supervisor);
    expect(JSON.parse(readFileSync(lockFile, "utf8"))).toMatchObject({ pid: owner.child.pid, callNumber: 1 });
    // Owner and supervisor die at the same instant: nobody is left to stop the prover.
    process.kill(run.pgid, "SIGKILL");
    owner.child.kill("SIGKILL");
    await owner.exited;
    cleanupTokens.push(run.token);
    expect(await bearers(run.token)).toBe(1);
    // What the next prove in this home would run is quick.
    control({});
    return { run, two };
  };
  const cleanupTokens: string[] = [];
  afterEach(async () => {
    for (const token of cleanupTokens.splice(0)) {
      for (const entry of await listProcesses()) {
        if (!entry.command.includes(token)) continue;
        try {
          process.kill(entry.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  it("taking over an abandoned prove lock first stops the previous owner's prover: two provers never run at once", async () => {
    const { run, two } = await abandonedProver();
    let previousAliveWhenNextStarted: number | undefined;
    const transport = transportFor({
      supervisor: async (file, args, gated) => {
        previousAliveWhenNextStarted = await bearers(run.token);
        const next = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: next.identity });
        return next;
      },
    });
    expect("bundle" in (await collectOf(transport, two))).toBe(true);
    expect(previousAliveWhenNextStarted).toBe(0);
    expect(await bearers(run.token)).toBe(0);
    expect(starts("executor-prove")).toHaveLength(2);
    expect(existsSync(path.join(world.home, PROVE_LOCK_FILE))).toBe(false);
    expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(false);
  }, 60_000);

  it("a previous prover that cannot be confirmed gone blocks every prove in the home and is not signalled", async () => {
    const { run, two } = await abandonedProver();
    const lockBefore = readFileSync(path.join(world.home, PROVE_LOCK_FILE), "utf8");
    const asked: SupervisorIdentity[] = [];
    const unsure = transportFor({ confirmGone: async (identity) => (identity.token === run.token ? (asked.push(identity), "ambiguous") : confirmGroupGone(identity)) });
    expect(await collectOf(unsure, two)).toEqual({ earlyReason: "execution_unreachable", detail: "prove_blocked:cleanup_unconfirmed" });
    expect(asked).toEqual([run]);
    // Nothing was started, signalled, taken over or deleted; the home is quarantined (for purchases too).
    expect(starts("executor-prove")).toHaveLength(1);
    expect(await bearers(run.token)).toBe(1);
    expect(readFileSync(path.join(world.home, PROVE_LOCK_FILE), "utf8")).toBe(lockBefore);
    expect(existsSync(`${path.join(world.home, PROVE_LOCK_FILE)}.takeover`)).toBe(false);
    expect(JSON.parse(readFileSync(path.join(world.home, CLEANUP_MARKER_FILE), "utf8"))).toMatchObject({ callNumber: 1 });
    expect(session(two.dir)).toMatchObject({ state: "session_done" });
    expect(runDirs(two.dir)).toHaveLength(1);
    expect(await transportFor().reserve()).toEqual({ ok: false, reason: "cleanup_unconfirmed" });
    // Also for a transport whose check would now answer "empty": the quarantine stands until a person lifts it.
    const checked: SupervisorIdentity[] = [];
    expect(await collectOf(transportFor({ confirmGone: async (identity) => (checked.push(identity), confirmGroupGone(identity)) }), two)).toEqual({ earlyReason: "execution_unreachable", detail: "prove_blocked:cleanup_unconfirmed" });
    expect(checked.map((identity) => identity.token)).not.toContain(run.token);
    expect(await bearers(run.token)).toBe(1);
    expect(starts("executor-prove")).toHaveLength(1);
  }, 60_000);
});

describe("quarantine is rechecked by the owner of a lock", () => {
  const REPO = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
  /** A second requester process that collects one call with the real transport and prints the result. */
  const WAITER = `
const [repo, home, origin, control, fake, callNumber] = process.argv.slice(1);
const { RequesterExecutorTransport } = await import(repo + "/agents/requester/src/transport-requester-executor.ts");
const { loadCall } = await import(repo + "/agents/requester/src/plan-call.ts");
const transport = new RequesterExecutorTransport({
  home, witnessOrigin: origin, access: { principalId: "witness-judge", token: "witness-token" },
  signText: async () => { throw new Error("not used"); },
  delivery: { file: process.execPath, prefixArgs: [fake], srsFile: control },
  preflight: async () => ({ ok: true }), now: () => Number(process.env.TEST_NOW), killGraceMs: 300,
});
const loaded = loadCall(home, Number(callNumber));
process.stdout.write("ready\\n");
const collected = await transport.collect(loaded.call, { ownerKey: loaded.ownerKey });
process.stdout.write(JSON.stringify({ bundle: "bundle" in collected, detail: collected.detail }) + "\\n");
process.exit(0);
`;
  let waiter: ChildProcess | undefined;
  afterEach(() => {
    waiter?.kill("SIGKILL");
    waiter = undefined;
  });

  it("prove: a process already waiting for prove.lock when the owner quarantines the home and releases does not prove", async () => {
    const one = await prepare(front.origin, 1);
    expect(await startOf(transportFor(), one)).toEqual({ outcome: "started" });
    front.claim = undefined;
    const two = await prepare(front.origin, 2);
    expect(await startOf(transportFor(), two)).toEqual({ outcome: "started" });
    control({ prove: { sleepMs: 60_000 } });

    let out = "";
    const waiterExited = (): Promise<void> => new Promise((resolve) => waiter!.once("exit", () => resolve()));
    let proverIdentity: SupervisorIdentity | undefined;
    // A = this process, proving call 1. Its prover's supervisor dies once B is waiting; A's recovery is then ambiguous.
    const owner = transportFor({
      confirmGone: async (identity) => (identity.token === proverIdentity?.token ? "ambiguous" : confirmGroupGone(identity)),
      supervisor: async (file, args, gated) => {
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        proverIdentity = run.identity;
        void (async () => {
          await waitFor(() => starts("executor-prove").length === 1, 20_000);
          // B = another process, collecting call 2: it passes the quarantine check (no marker yet) and waits for the lock.
          expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(false);
          waiter = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", WAITER, REPO, world.home, front.origin, controlFile, FAKE, "2"], { cwd: REPO, stdio: ["ignore", "pipe", "ignore"], env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", TEST_NOW: String(world.clock) } });
          waiter.stdout!.on("data", (chunk: Buffer) => void (out += chunk.toString("utf8")));
          await waitFor(() => existsSync(path.join(two.dir, SESSION_LOCK_FILE)), 20_000);
          await sleep(1_500);
          process.kill(run.identity.pgid, "SIGKILL");
        })();
        return run;
      },
    });
    const exited = (async () => {
      await waitFor(() => waiter !== undefined, 30_000);
      await waiterExited();
    })();
    expect(await collectOf(owner, one)).toEqual({ earlyReason: "execution_failed", detail: "cleanup_unconfirmed" });
    expect(existsSync(path.join(world.home, CLEANUP_MARKER_FILE))).toBe(true);
    await exited;
    // B got the lock after A released it, and did not prove.
    expect(out.split("\n").filter((line) => line.length > 0)).toEqual(["ready", JSON.stringify({ bundle: false, detail: "prove_blocked:cleanup_unconfirmed" })]);
    expect(starts("executor-prove")).toHaveLength(1);
    expect(session(two.dir)).toMatchObject({ state: "session_done" });
    expect(session(two.dir)?.prove).toBeUndefined();
    expect(runDirs(two.dir)).toHaveLength(1);
    expect(existsSync(path.join(world.home, PROVE_LOCK_FILE))).toBe(false);
    // A's unconfirmed prover was not signalled by anyone.
    expect(await bearers(proverIdentity!.token)).toBe(1);
  }, 90_000);

  it("session: in a quarantined home no session is prepared, attached or started, and the call's record is left as it is", async () => {
    const prepared = await prepare();
    writeFileSync(path.join(world.home, CLEANUP_MARKER_FILE), JSON.stringify({ version: "subetha-cleanup-unconfirmed-v1", callNumber: 9 }));
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "refused", reason: "cleanup_unconfirmed" });
    expect(await resumeSession(world.home, 1, transportFor())).toBe("cleanup_unconfirmed");
    expect(await collectOf(transportFor(), prepared)).toEqual({ earlyReason: "execution_failed", detail: "cleanup_unconfirmed" });
    expect(front.requests).toEqual([]);
    expect(runs).toEqual([]);
    expect(runDirs(prepared.dir)).toEqual([]);
    expect(session(prepared.dir)).toBeUndefined();
    expect(existsSync(path.join(prepared.dir, SESSION_LOCK_FILE))).toBe(false);
    // A retry after a refusal is not started either: the check is made before every attempt.
    rmSync(path.join(world.home, CLEANUP_MARKER_FILE));
    front.attachScript.push({ kind: "error", code: "mode_off" });
    const quarantining = transportFor({ sleep: async () => void writeFileSync(path.join(world.home, CLEANUP_MARKER_FILE), "{}") });
    expect(await startOf(quarantining, prepared)).toEqual({ outcome: "refused", reason: "cleanup_unconfirmed" });
    expect(front.counts).toMatchObject({ attaches: 1, views: 1, accepts: 0 });
    expect(session(prepared.dir)).toMatchObject({ state: "refused:mode_off", attachAttempts: 1 });
    expect(starts()).toEqual([]);
    // Lifted by a person: the call resumes by the table (view read, then the session).
    rmSync(path.join(world.home, CLEANUP_MARKER_FILE));
    expect(await resumeSession(world.home, 1, transportFor())).toBe("verify");
    expect(session(prepared.dir)).toMatchObject({ state: "session_done", attachAttempts: 2 });
  });
});

describe("a lock whose creation fails is not left behind", () => {
  const realWrite = fsHooks.write;
  const realFsync = lockHooks.fsync;
  afterEach(() => {
    fsHooks.write = realWrite;
    lockHooks.fsync = realFsync;
  });
  /** Fails the n-th initialization of a lock file in this process, at its write or at its fsync. */
  const failLock = (nth: number, at: "write" | "fsync"): { failed: () => number } => {
    let seen = 0;
    let failed = 0;
    let armed = false;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (Buffer.from(bytes).toString("utf8").includes("subetha-requester-lock-v1")) {
        seen += 1;
        armed = seen === nth;
        if (armed && at === "write") {
          failed += 1;
          // A partial write first, as a full disk gives it: the file is not empty when the error comes.
          realWrite(fd, bytes, offset, 10);
          throw new Error("ENOSPC");
        }
      }
      return realWrite(fd, bytes, offset, length);
    };
    lockHooks.fsync = (fd) => {
      if (armed && at === "fsync") {
        armed = false;
        failed += 1;
        throw new Error("EIO");
      }
      realFsync(fd);
    };
    return { failed: () => failed };
  };

  it.each(["write", "fsync"] as const)("session.lock: a failed %s removes the file; the next attempt owns the call", async (at) => {
    const prepared = await prepare();
    const lock = path.join(prepared.dir, SESSION_LOCK_FILE);
    const injected = failLock(1, at);
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
    expect(injected.failed()).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(front.requests).toEqual([]);
    expect(session(prepared.dir)).toBeUndefined();
    // The disk is fine again: the same process, and a restarted one, simply proceed.
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    expect(existsSync(lock)).toBe(false);
  });

  it.each(["write", "fsync"] as const)("prove.lock: a failed %s removes the file; proving in this home is not lost", async (at) => {
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    const lock = path.join(world.home, PROVE_LOCK_FILE);
    // The second lock this collect creates is the home's prove lock (the first is the call's session lock).
    const injected = failLock(2, at);
    await expect(collectOf(transportFor(), prepared)).rejects.toThrow(at === "write" ? "ENOSPC" : "EIO");
    expect(injected.failed()).toBe(1);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(path.join(prepared.dir, SESSION_LOCK_FILE))).toBe(false);
    expect(starts("executor-prove")).toEqual([]);
    expect(session(prepared.dir)).toMatchObject({ state: "session_done" });
    expect("bundle" in (await collectOf(transportFor(), prepared))).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("a file that appeared in its place meanwhile is not removed (only the very file this attempt created is)", async () => {
    const prepared = await prepare();
    const lock = path.join(prepared.dir, SESSION_LOCK_FILE);
    let swapped = false;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (!swapped && Buffer.from(bytes).toString("utf8").includes("subetha-requester-lock-v1")) {
        swapped = true;
        // Someone else replaced the file between this attempt's creation and its failed write.
        rmSync(lock);
        writeFileSync(lock, "someone else's");
        throw new Error("ENOSPC");
      }
      return realWrite(fd, bytes, offset, length);
    };
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "unknown" });
    expect(readFileSync(lock, "utf8")).toBe("someone else's");
  });
});

describe("a prover's output is not accepted after the deadline", () => {
  it("the clock moves forward past the attest deadline while the prover runs: its bundle is not published", async () => {
    control({ prove: { sleepMs: 400 } });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    let jump = 0;
    const transport = transportFor({
      now: () => world.clock + jump,
      supervisor: async (file, args, gated) => {
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        // Once the prover runs, the requester's clock is set forward beyond `returnBundleBy`.
        void waitFor(() => starts("executor-prove").length === 1).then(() => void (jump = 3_600_000));
        return run;
      },
    });
    expect(await collectOf(transport, prepared)).toEqual({ earlyReason: "execution_failed", detail: "attest_deadline_passed" });
    // The prover did run to its end and wrote a bundle; it was not accepted.
    expect(jump).toBe(3_600_000);
    expect(starts("executor-prove")).toHaveLength(1);
    expect(existsSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE))).toBe(false);
    expect(session(prepared.dir)).toMatchObject({ state: "failed:attest_deadline_passed" });
    expect(session(prepared.dir)?.bundleSha256).toBeUndefined();
    expect(runDirs(prepared.dir)).toEqual([]);
  });

  it("the clock moves back while the prover runs: the run is still ended by the duration fixed at the gate", async () => {
    control({ prove: { sleepMs: 60_000 } });
    const prepared = await prepare();
    expect(await startOf(transportFor(), prepared)).toEqual({ outcome: "started" });
    // 1.5 s to the attest deadline on a running clock; then R's clock is set back ten minutes.
    const base = prepared.call.deadlines!.returnBundleBy - 1_500;
    const t0 = Date.now();
    let back = 0;
    const lasted: number[] = [];
    const transport = transportFor({
      now: () => base + (Date.now() - t0) - back,
      proveTimeoutMs: 1_500,
      supervisor: async (file, args, gated) => {
        const run = await startGated(file, args, gated);
        runs.push({ args: [...args], identity: run.identity });
        const opened = Date.now();
        void run.done.then(() => lasted.push(Date.now() - opened));
        void waitFor(() => starts("executor-prove").length >= 1).then(() => void (back = 600_000));
        return run;
      },
    });
    // By R's (wrong) clock the deadline never came, so the bound of two attempts ends the call.
    expect(await collectOf(transport, prepared)).toEqual({ earlyReason: "execution_failed", detail: "prove_failed" });
    expect(lasted).toHaveLength(2);
    // No attempt outlived the duration fixed when its gate opened (plus stopping).
    for (const ms of lasted) expect(ms).toBeLessThan(5_000);
    expect(existsSync(path.join(prepared.dir, LOCAL_BUNDLE_FILE))).toBe(false);
    for (const run of runs) expect(await bearers(run.identity.token)).toBe(0);
  });
});

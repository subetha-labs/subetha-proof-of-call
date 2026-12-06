/**
 * RT-5: the limits of an attached stream (requester-executor design 4.3; F-5, F-6; task B2) — the idle timeout, the
 * forwarding lifetime, the byte cap each way (the over-cap chunk is not forwarded; a count never exceeds the cap), a
 * client that never reads (what the front retains stays bounded), and the two measured properties: a byte received on
 * one leg is written to the other within 100 ms, and an end of one leg is a full close of the other within 1 s.
 *
 * The relay is driven over real TCP on loopback: the client leg is a socket accepted by a listener configured as the
 * witness listener, the Verifier leg is made by the gateway's own dial. Waits are barriers on observed states; the
 * only durations asserted are the ones the requirement states (lower bounds for timers, the two upper bounds of F-5).
 */
import net, { type AddressInfo } from "node:net";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { parseVerifierSessionView, SESSION_IDLE_MS, type SessionEndReason, type VerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { dialVerifierSocket, MAX_SESSION_RETAINED_BYTES, SESSION_SOCKET_HIGH_WATER_MARK, type Answer, type GatewayConfig } from "../../witness/src/gateway.js";
import { relaySession, type RelayHandle, type RelayOptions } from "../../witness/src/verifier-front.js";
import { frontHarness, turns, until, type FrontHarness } from "./front-harness.js";
import { OTHER, type Purchase } from "./harness.js";

vi.setConfig({ testTimeout: 120_000 });

const teardown: (() => void)[] = [];
const open: FrontHarness[] = [];
afterEach(async () => {
  for (const step of teardown.splice(0)) step();
  for (const h of open.splice(0)) await h.cleanup();
});

/** The figures this run measured, printed once (F-5 asks for them to be measured, not assumed). */
const measured: Record<string, number> = {};
afterAll(() => {
  if (Object.keys(measured).length > 0) process.stderr.write(`RT-5 measured: ${JSON.stringify(measured)}\n`);
});

interface Relay {
  /** The requester's end of the client leg, and the Verifier's end of the Verifier leg (the two peers). */
  readonly requester: net.Socket;
  readonly verifierPeer: net.Socket;
  /** The front's two legs. */
  readonly clientLeg: net.Socket;
  readonly verifierLeg: net.Socket;
  readonly handle: RelayHandle;
  /** Set when the relay ended. */
  end: { reason: SessionEndReason; bytes: { toVerifier: number; fromVerifier: number }; at: number } | undefined;
  /** Bytes each peer has received so far. */
  readonly atRequester: Buffer[];
  readonly atVerifier: Buffer[];
  received(side: "requester" | "verifier"): number;
}

async function accepted(options: net.ServerOpts): Promise<{ port: number; socket: Promise<net.Socket> }> {
  const server = net.createServer(options);
  const socket = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  teardown.push(() => server.close());
  return { port: (server.address() as AddressInfo).port, socket };
}

/** A running relay between two real loopback connections. `readers` = which peers read what arrives (default both). */
async function relay(options: Partial<RelayOptions> = {}, readers: { readonly requester?: boolean; readonly verifier?: boolean } = {}): Promise<Relay> {
  const clientSide = await accepted({ highWaterMark: SESSION_SOCKET_HIGH_WATER_MARK, allowHalfOpen: true, pauseOnConnect: true });
  const verifierSide = await accepted({ pauseOnConnect: true });
  const requester = net.connect({ host: "127.0.0.1", port: clientSide.port });
  const clientLeg = await clientSide.socket;
  const verifierLeg = await dialVerifierSocket(`127.0.0.1:${verifierSide.port}`, 2_000);
  const verifierPeer = await verifierSide.socket;
  const sockets = [requester, clientLeg, verifierLeg, verifierPeer];
  for (const socket of sockets) {
    socket.on("error", () => undefined);
    socket.setNoDelay(true);
  }
  teardown.push(() => sockets.forEach((socket) => socket.destroy()));
  const atRequester: Buffer[] = [];
  const atVerifier: Buffer[] = [];
  let requesterBytes = 0;
  let verifierBytes = 0;
  requester.pause();
  if (readers.requester !== false) {
    requester.on("data", (chunk: Buffer) => {
      atRequester.push(chunk);
      requesterBytes += chunk.length;
    });
    requester.resume();
  }
  if (readers.verifier !== false) {
    verifierPeer.on("data", (chunk: Buffer) => {
      atVerifier.push(chunk);
      verifierBytes += chunk.length;
    });
    verifierPeer.resume();
  }
  const state: Relay = {
    requester,
    verifierPeer,
    clientLeg,
    verifierLeg,
    handle: undefined as unknown as RelayHandle,
    end: undefined,
    atRequester,
    atVerifier,
    received: (side) => (side === "requester" ? requesterBytes : verifierBytes),
  };
  const handle = relaySession(clientLeg, verifierLeg, {
    sessionBy: Date.now() + 600_000,
    now: Date.now,
    ...options,
    onEnd: (reason, bytes) => {
      state.end = { reason, bytes, at: performance.now() };
    },
  });
  (state as { handle: RelayHandle }).handle = handle;
  return state;
}

function closed(socket: net.Socket): Promise<number> {
  return new Promise((resolve) => (socket.destroyed ? resolve(performance.now()) : socket.once("close", () => resolve(performance.now()))));
}

const pattern = (length: number): Buffer => {
  const buffer = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) buffer[index] = (index * 7 + (index >> 9)) % 253;
  return buffer;
};

describe("RT-5: idle timeout", () => {
  it("traffic keeps a session alive past the idle timeout; silence in both directions ends it `idle_timeout`, not before the timeout", async () => {
    const idleMs = 250;
    const r = await relay({ idleMs });
    // Three idle periods of steady traffic, alternating directions: one byte, wait until it has arrived, the next.
    const started = performance.now();
    let sent = 0;
    while (performance.now() - started < 3 * idleMs) {
      const toVerifier = sent % 2 === 0;
      (toVerifier ? r.requester : r.verifierPeer).write(Buffer.from([sent % 251]));
      sent += 1;
      const expected = Math.ceil(sent / 2);
      await until(() => (toVerifier ? r.received("verifier") === expected : r.received("requester") === sent - expected));
    }
    expect(r.end).toBeUndefined();
    const lastByteAt = performance.now();
    await until(() => r.end !== undefined);
    expect(r.end!.reason).toBe("idle_timeout");
    // Not before the timeout has passed since the last byte (a lower bound; a loaded machine is late, never early).
    expect(r.end!.at - lastByteAt).toBeGreaterThanOrEqual(idleMs - 25);
    expect(r.end!.bytes).toEqual({ toVerifier: Math.ceil(sent / 2), fromVerifier: Math.floor(sent / 2) });
    expect(r.clientLeg.destroyed && r.verifierLeg.destroyed).toBe(true);
    await Promise.all([closed(r.requester), closed(r.verifierPeer)]);
  });

  it("a session on which nothing is ever sent ends `idle_timeout` with zero bytes", async () => {
    const started = performance.now();
    const r = await relay({ idleMs: 200 });
    await until(() => r.end !== undefined);
    expect(r.end).toMatchObject({ reason: "idle_timeout", bytes: { toVerifier: 0, fromVerifier: 0 } });
    expect(r.end!.at - started).toBeGreaterThanOrEqual(175);
  });

  it("the default idle timeout is the protocol's 30 s (never lower)", () => {
    expect(SESSION_IDLE_MS).toBe(30_000);
  });
});

describe("RT-5: a client that never reads", () => {
  for (const direction of ["fromVerifier", "toVerifier"] as const) {
    it(`${direction}: megabytes against a peer that takes nothing — what the front retains stays under the bound the whole time, and the stalled session ends \`idle_timeout\``, async () => {
      const blockedReader = direction === "fromVerifier" ? { requester: false } : { verifier: false };
      const r = await relay({ idleMs: 400 }, blockedReader);
      const sender = direction === "fromVerifier" ? r.verifierPeer : r.requester;
      const total = 7 * 1024 * 1024;
      sender.write(pattern(total));
      // Sampled on every loop turn until the relay itself gives up (no progress for the idle timeout).
      let peak = 0;
      let samples = 0;
      while (r.end === undefined) {
        await turns(1);
        peak = Math.max(peak, r.handle.retained()[direction]);
        samples += 1;
      }
      expect(samples).toBeGreaterThan(100);
      expect(r.end.reason).toBe("idle_timeout");
      // Flat: never more than F-5's bound (as amended), however much the sender still has.
      expect(peak).toBeGreaterThan(0);
      expect(peak).toBeLessThanOrEqual(MAX_SESSION_RETAINED_BYTES);
      // Megabytes of the stream never entered the front: they stayed with the sender and the kernel.
      expect(total - r.end.bytes[direction]).toBeGreaterThan(1024 * 1024);
      expect(r.end.bytes[direction === "fromVerifier" ? "toVerifier" : "fromVerifier"]).toBe(0);
      expect(r.clientLeg.destroyed && r.verifierLeg.destroyed).toBe(true);
      // The sender, which does read, sees the full close. (The peer that never reads cannot notice anything.)
      sender.resume();
      await closed(sender);
      measured[`retainedPeakBlocked_${direction}`] = peak;
    });
  }
});

describe("RT-5: the forwarding lifetime", () => {
  it("a session with steady traffic ends `deadline` when its lifetime is over, and nothing is forwarded afterwards", async () => {
    const maxLifetimeMs = 300;
    const started = performance.now();
    const r = await relay({ maxLifetimeMs, idleMs: 60_000 });
    let sent = 0;
    while (r.end === undefined) {
      r.requester.write(Buffer.from([1]));
      sent += 1;
      const target = sent;
      // Either the byte arrives, or the relay has ended meanwhile.
      await until(() => r.received("verifier") >= target || r.end !== undefined);
    }
    expect(r.end.reason).toBe("deadline");
    expect(r.end.at - started).toBeGreaterThanOrEqual(maxLifetimeMs - 25);
    await closed(r.verifierPeer);
    // Every byte counted as forwarded reached the Verifier, and nothing else did.
    expect(r.received("verifier")).toBe(r.end.bytes.toVerifier);
    expect(r.end.bytes.toVerifier).toBeLessThanOrEqual(sent);
    const after = r.received("verifier");
    await turns(20);
    expect(r.received("verifier")).toBe(after);
  });

  it("the lifetime never extends the purchase's session deadline, and the deadline never extends the lifetime", async () => {
    const early = await relay({ sessionBy: Date.now() + 200, maxLifetimeMs: 60_000, idleMs: 60_000 });
    const late = await relay({ sessionBy: Date.now() + 600_000, maxLifetimeMs: 200, idleMs: 60_000 });
    await until(() => early.end !== undefined && late.end !== undefined);
    expect(early.end!.reason).toBe("deadline");
    expect(late.end!.reason).toBe("deadline");
  });
});

describe("RT-5: the byte cap each way", () => {
  for (const direction of ["toVerifier", "fromVerifier"] as const) {
    const names = direction === "toVerifier" ? { sender: "requester", receiver: "verifier" } : { sender: "verifierPeer", receiver: "requester" };

    it(`${direction}: exactly the cap is forwarded; the chunk that would pass it is not forwarded at all and the session ends \`byte_cap\``, async () => {
      const cap = 100_000;
      const r = await relay({ maxBytesEachWay: cap });
      const sender = r[names.sender as "requester" | "verifierPeer"];
      const receiver = names.receiver as "requester" | "verifier";
      const payload = pattern(cap);
      sender.write(payload);
      await until(() => r.received(receiver) === cap);
      expect(r.end).toBeUndefined();
      expect(Buffer.concat(receiver === "verifier" ? r.atVerifier : r.atRequester).equals(payload)).toBe(true);
      // The other direction has its own count: it is not affected.
      const back = direction === "toVerifier" ? r.verifierPeer : r.requester;
      back.write("the other way");
      await until(() => r.received(receiver === "verifier" ? "requester" : "verifier") === 13);
      // One byte more.
      sender.write(Buffer.from([255]));
      await until(() => r.end !== undefined);
      expect(r.end!.reason).toBe("byte_cap");
      expect(r.end!.bytes[direction]).toBe(cap);
      await closed(receiver === "verifier" ? r.verifierPeer : r.requester);
      expect(r.received(receiver)).toBe(cap);
    });

    it(`${direction}: one write far over the cap — the count never exceeds the cap, and the peer receives exactly what was counted`, async () => {
      const cap = 150_000;
      const r = await relay({ maxBytesEachWay: cap });
      const sender = r[names.sender as "requester" | "verifierPeer"];
      const receiver = names.receiver as "requester" | "verifier";
      const payload = pattern(4 * 1024 * 1024);
      sender.write(payload);
      await until(() => r.end !== undefined);
      expect(r.end!.reason).toBe("byte_cap");
      expect(r.end!.bytes[direction]).toBeLessThanOrEqual(cap);
      expect(r.end!.bytes[direction]).toBeGreaterThan(0);
      await closed(receiver === "verifier" ? r.verifierPeer : r.requester);
      // What arrived is a prefix of what was sent; it is never more than the cap. (A write the relay had handed to
      // the socket when it ended may or may not have left: what was COUNTED is what was completed.)
      const arrived = Buffer.concat(receiver === "verifier" ? r.atVerifier : r.atRequester);
      expect(arrived.length).toBeLessThanOrEqual(cap);
      expect(arrived.length).toBeGreaterThanOrEqual(r.end!.bytes[direction]);
      expect(arrived.equals(payload.subarray(0, arrived.length))).toBe(true);
    });
  }

  it("a cap above the protocol's 8 MiB is ignored by the relay (the ceiling cannot be raised)", async () => {
    const r = await relay({ maxBytesEachWay: 64 * 1024 * 1024 });
    const total = 8 * 1024 * 1024;
    r.requester.write(pattern(total));
    await until(() => r.received("verifier") === total);
    expect(r.end).toBeUndefined();
    r.requester.write(Buffer.from([1]));
    await until(() => r.end !== undefined);
    expect(r.end).toMatchObject({ reason: "byte_cap", bytes: { toVerifier: total } });
  });
});

describe("RT-5 / F-5, measured: forwarding delay and full close", () => {
  it("a byte received on one leg is written to the other within 100 ms (receiver not applying backpressure), in both directions", async () => {
    const r = await relay();
    let worst = 0;
    for (let round = 0; round < 60; round += 1) {
      const toVerifier = round % 2 === 0;
      const sender = toVerifier ? r.requester : r.verifierPeer;
      const side = toVerifier ? "verifier" : "requester";
      const before = r.received(side);
      // Sizes from one byte to several socket reads.
      const size = [1, 100, 5_000, 70_000, 200_000][round % 5]!;
      const sentAt = performance.now();
      sender.write(pattern(size));
      await until(() => r.received(side) === before + size);
      worst = Math.max(worst, performance.now() - sentAt);
    }
    measured["forwardingWorstMs"] = Math.round(worst * 10) / 10;
    expect(worst).toBeLessThan(100);
    expect(r.end).toBeUndefined();
  });

  it("an end of either leg (a FIN, or a reset) is a full close of the other leg within 1 s, with the fixed reason", async () => {
    const cases: readonly (readonly [string, (r: Relay) => void, (r: Relay) => net.Socket, SessionEndReason])[] = [
      ["the requester sends a FIN", (r) => r.requester.end(), (r) => r.verifierPeer, "peer_closed"],
      ["the requester's connection is destroyed", (r) => r.requester.destroy(), (r) => r.verifierPeer, "peer_closed"],
      ["the Verifier sends a FIN", (r) => r.verifierPeer.end(), (r) => r.requester, "verifier_closed"],
      ["the Verifier's connection is destroyed", (r) => r.verifierPeer.destroy(), (r) => r.requester, "verifier_closed"],
    ];
    let worst = 0;
    for (const [name, act, other, reason] of cases) {
      const r = await relay();
      r.requester.write("abc");
      r.verifierPeer.write("defg");
      await until(() => r.received("verifier") === 3 && r.received("requester") === 4);
      const peer = other(r);
      const gone = closed(peer);
      const at = performance.now();
      act(r);
      const took = (await gone) - at;
      worst = Math.max(worst, took);
      expect(took, name).toBeLessThan(1_000);
      // Fully closed, not half-closed: the other peer can neither read nor write any more.
      expect(peer.destroyed, name).toBe(true);
      await until(() => r.end !== undefined);
      expect(r.end, name).toMatchObject({ reason, bytes: { toVerifier: 3, fromVerifier: 4 } });
      expect(r.clientLeg.destroyed && r.verifierLeg.destroyed, name).toBe(true);
    }
    measured["fullCloseWorstMs"] = Math.round(worst * 10) / 10;
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Through the gateway: what is published is what an attached session gets
// ---------------------------------------------------------------------------------------------------------------

async function served(config: Partial<GatewayConfig>, configure: (h: FrontHarness) => void = () => undefined): Promise<{ h: FrontHarness; port: number }> {
  const h = await frontHarness((harness) => {
    harness.config = { requesterExecutor: "on", ...config };
    configure(harness);
  });
  open.push(h);
  return { h, port: await h.serve() };
}

function viewOf(answer: Answer): VerifierSessionView {
  expect(answer.status).toBe(200);
  const parsed = parseVerifierSessionView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

async function ended(h: FrontHarness, p: Purchase): Promise<VerifierSessionView> {
  await until(() => h.gateway.sessionLoad.sessions === 0);
  return viewOf(await h.view(p));
}

describe("RT-5 through the gateway: the deployment's cap and the idle timeout reach the stream and the record", () => {
  it("WITNESS_SESSION_MAX_BYTES: the published cap is enforced each way, and the recorded counts never exceed it", async () => {
    const { h, port } = await served({ sessionMaxBytesEachWay: 1_000 });
    expect(((h.gateway.describe().body as Record<string, unknown>)["verifierSessions"] as { maxBytesEachWay: number }).maxBytesEachWay).toBe(1_000);

    // From the requester.
    const p = h.bought();
    const up = (await h.httpAttach(port, p, { ip: "198.51.100.1" }))!;
    expect(up.status).toBe(101);
    up.socket.write(pattern(1_000));
    await until(() => h.verifier.bytes === 1_000);
    up.socket.write(Buffer.from([7]));
    await up.closed;
    expect(await ended(h, p)).toMatchObject({ state: "closed", end: { reason: "byte_cap" }, bytes: { toVerifier: 1_000, fromVerifier: 0 } });
    await until(() => h.verifier.closed === 1);
    expect(h.verifier.bytes).toBe(1_000);

    // From the Verifier: one chunk over the cap is not forwarded at all.
    const second = h.bought({ payer: OTHER.address });
    const down = (await h.httpAttach(port, second, { signer: OTHER, ip: "198.51.100.2" }))!;
    expect(down.status).toBe(101);
    await until(() => h.verifier.sockets.length === 2);
    h.verifier.sockets[1]!.write(pattern(1_001));
    await down.closed;
    expect(down.after().length).toBe(0);
    expect(await ended(h, second)).toMatchObject({ state: "closed", end: { reason: "byte_cap" }, bytes: { toVerifier: 0, fromVerifier: 0 } });
    expect(h.gateway.sessionDrainStatus().ended).toEqual({ byte_cap: 2 });
  });

  it("the idle timeout a session is given is the published one, and an idle session is recorded `idle_timeout`", async () => {
    const { h, port } = await served({}, (harness) => (harness.idleMs = 200));
    expect(((h.gateway.describe().body as Record<string, unknown>)["verifierSessions"] as { idleMs: number }).idleMs).toBe(200);
    const p = h.bought();
    const response = (await h.httpAttach(port, p))!;
    expect(response.status).toBe(101);
    response.socket.write("hello");
    await until(() => h.verifier.bytes === 5);
    h.verifier.sockets[0]!.write("hi");
    await until(() => response.after().length === 2);
    const quietSince = performance.now();
    await response.closed;
    expect(performance.now() - quietSince).toBeGreaterThanOrEqual(175);
    expect(await ended(h, p)).toMatchObject({ state: "closed", end: { reason: "idle_timeout" }, bytes: { toVerifier: 5, fromVerifier: 2 } });
    await until(() => h.verifier.closed === 1);
    expect(h.gateway.sessionDrainStatus().ended).toEqual({ idle_timeout: 1 });
  });

  it("without the test seam a session gets the protocol's 30 s", async () => {
    const { h } = await served({});
    const session = await h.attach(h.bought());
    if (!session.ok) throw new Error("attach refused");
    expect(session.idleMs).toBe(30_000);
    expect(session.maxLifetimeMs).toBe(180_000);
    expect(session.maxBytesEachWay).toBe(8 * 1024 * 1024);
  });
});

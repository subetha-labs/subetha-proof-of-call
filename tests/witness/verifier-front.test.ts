/**
 * The Verifier front (requester-executor design 3.6, 4.2, 4.3; task B1): admission, the claim, the stream and the
 * session records. Test ids of design 10: RT-2, RT-3, RT-4, RT-6, RT-16, RT-17 (front), RT-18, RT-21, RT-22 (front),
 * RT-24. The Verifier is a counting TCP server (`VerifierDouble`): accepts and bytes are counted outside the gateway.
 * Storage failures and process kills (RT-29) are in `verifier-front-failures.test.ts`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import net, { type AddressInfo } from "node:net";

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { executionRequestText } from "../../packages/protocol/src/witness.js";
import {
  parseSwitchingProtocols,
  parseVerifierSessionView,
  readSessionAnswer,
  SESSION_UPGRADE_TOKEN,
  sessionErrorBody,
  switchingProtocolsHead,
  type SessionAnswer,
  type VerifierSessionView,
} from "../../packages/protocol/src/verifier-session.js";
import { dialVerifierSocket, SESSION_SOCKET_HIGH_WATER_MARK, VERIFIER_SESSION_LIMITS, type Answer, type AttachSessionResult } from "../../witness/src/gateway.js";
import { SESSION_RECORD_VERSION } from "../../witness/src/session-store.js";
import { MAX_SESSION_RETAINED_BYTES, relaySession } from "../../witness/src/verifier-front.js";
import { encodeRaw, frontHarness, gate, newAccount, rawRequest, requestText, sleep, turns, until, type FrontHarness, type RawResponse } from "./front-harness.js";
import { ORIGIN, OTHER, PAYER, PRINCIPAL, type Purchase } from "./harness.js";

// Generous outer limits: every wait below is a barrier on an observed state, never a guess at a duration.
vi.setConfig({ testTimeout: 120_000 });

const NONCE = "b".repeat(32);
const originalFsyncDir = fsHooks.fsyncDir;
const open: FrontHarness[] = [];
afterEach(async () => {
  fsHooks.fsyncDir = originalFsyncDir;
  for (const h of open.splice(0)) await h.cleanup();
});

async function setup(configure: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  const h = await frontHarness(configure);
  open.push(h);
  return h;
}

function codeOf(result: AttachSessionResult | Answer): { status: number; code: unknown; body: Record<string, unknown> } {
  const answer = "ok" in result ? (result.ok ? { status: 101, body: {} } : result.answer) : result;
  const body = answer.body as Record<string, unknown>;
  return { status: answer.status, code: body["error"], body };
}

function viewOf(answer: Answer): VerifierSessionView {
  expect(answer.status).toBe(200);
  const parsed = parseVerifierSessionView(answer.body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value;
}

function rawHeadersOf(response: RawResponse): string[] {
  const out: string[] = [];
  for (const line of response.head.split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) out.push(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return out;
}

/** R's own reading of a JSON answer (design 3.6), for this purchase and nonce. */
function read(response: RawResponse | undefined, p: Purchase, nonce = NONCE): SessionAnswer & { status: number } {
  if (response === undefined) throw new Error("no response");
  return { status: response.status, ...readSessionAnswer(response.status, response.headers, rawHeadersOf(response), response.after(), { paymentId: p.paymentId, nonce, finalOrderSha256: p.finalOrderSha256, witnessOrigin: ORIGIN }) };
}

/** Nothing reached the Verifier, nothing was dialed, nothing was recorded. */
function expectUntouched(h: FrontHarness): void {
  expect(h.verifier.accepts).toBe(0);
  expect(h.verifier.bytes).toBe(0);
  expect(h.dials).toEqual([]);
  expect(readdirSync(h.sessions.sessionsDir)).toEqual([]);
  expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
}

/**
 * Exactly `count` connections were accepted by the Verifier double. The double learns of a connection an event-loop
 * turn after the dialing side does, so the count is awaited. An excess is excluded by the dial seam, which records
 * every dial synchronously: the double cannot accept more than was dialed.
 */
async function expectAccepts(h: FrontHarness, count: number): Promise<void> {
  await until(() => h.verifier.accepts >= count, 20_000, "the Verifier double's accept");
  await turns();
  if (!h.defaultDial) expect(h.dials).toHaveLength(count);
  expect(h.verifier.accepts).toBe(count);
}

async function terminalView(h: FrontHarness, p: Purchase): Promise<VerifierSessionView> {
  let view = viewOf(await h.view(p));
  const started = Date.now();
  while (view.state === "attaching" || view.state === "attached") {
    if (Date.now() - started > 20_000) throw new Error("the session did not end");
    await sleep(10);
    view = viewOf(await h.view(p));
  }
  return view;
}

describe("the attach and the stream", () => {
  it("a valid attach: the exact 101, bytes both ways unchanged, a close from the client ends both legs and is recorded with the forwarded counts", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const response = (await h.httpAttach(port, p))!;
    expect(response.status).toBe(101);
    expect(response.head).toBe(switchingProtocolsHead(NONCE));
    expect(parseSwitchingProtocols(response.status, response.headers, rawHeadersOf(response), NONCE)).toBe(true);
    expect(h.dials).toEqual([h.verifier.address]);
    await expectAccepts(h, 1);
    expect(h.verifier.bytes).toBe(0);
    expect(viewOf(await h.view(p))).toMatchObject({ state: "attached", nonce: NONCE, finalOrderSha256: p.finalOrderSha256, witness: { origin: ORIGIN } });
    expect(viewOf(await h.view(p)).bytes).toBeUndefined();
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });

    const up = Buffer.from([0, 1, 2, 255, 13, 10, 13, 10, 71, 69, 84]);
    response.socket.write(up);
    await until(() => h.verifier.bytes === up.length);
    expect(h.verifier.receivedBytes().equals(up)).toBe(true);
    const down = Buffer.alloc(200_000, 7);
    h.verifier.sockets[0]!.write(down);
    await until(() => response.after().length === down.length);
    expect(response.after().equals(down)).toBe(true);

    response.socket.destroy();
    await until(() => h.verifier.closed === 1);
    const view = await terminalView(h, p);
    expect(view).toMatchObject({ state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: up.length, fromVerifier: down.length } });
    expect(view.attachedAtMs).toBeGreaterThanOrEqual(view.createdAtMs);
    expect(view.endedAtMs).toBeGreaterThanOrEqual(view.attachedAtMs!);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    await expectAccepts(h, 1);
  });

  it("a close from the Verifier fully closes the client leg and is recorded as verifier_closed", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const response = (await h.httpAttach(port, p))!;
    expect(response.status).toBe(101);
    response.socket.write("abc");
    await until(() => h.verifier.bytes === 3);
    h.verifier.sockets[0]!.end("bye");
    await response.closed;
    expect(response.after().toString()).toBe("bye");
    expect(await terminalView(h, p)).toMatchObject({ state: "closed", end: { reason: "verifier_closed" }, bytes: { toVerifier: 3, fromVerifier: 3 } });
    expect(h.gateway.sessionLoad.sessions).toBe(0);
  });

  it("both legs carry the session's high-water mark (the listener's sockets and the gateway's own dial)", async () => {
    const h = await setup((harness) => (harness.defaultDial = true));
    const port = await h.serve();
    const p = h.bought();
    const direct = await h.attach(p, { ip: "198.51.100.1" });
    if (!direct.ok) throw new Error("attach refused");
    expect(SESSION_SOCKET_HIGH_WATER_MARK).toBe(32 * 1024);
    expect(direct.verifier.readableHighWaterMark).toBe(SESSION_SOCKET_HIGH_WATER_MARK);
    expect(direct.verifier.writableHighWaterMark).toBe(SESSION_SOCKET_HIGH_WATER_MARK);
    expect(direct.verifier.remoteAddress).toBe("127.0.0.1");
    expect(direct.verifier.remotePort).toBe(h.verifier.port);
    const q = h.bought({ payer: OTHER.address });
    expect((await h.httpAttach(port, q, { signer: OTHER, ip: "198.51.100.2" }))!.status).toBe(101);
    const client = h.accepted[0]!;
    expect(client.readableHighWaterMark).toBe(SESSION_SOCKET_HIGH_WATER_MARK);
    expect(client.writableHighWaterMark).toBe(SESSION_SOCKET_HIGH_WATER_MARK);
  });

  it("the view read: the exact wire form for each answer; ownership before anything; never served to another owner", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const none = (await h.httpView(port, p))!;
    expect(none.status).toBe(404);
    expect(none.after().toString()).toBe(sessionErrorBody("session_not_found"));
    expect(none.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(none.headers["cache-control"]).toBe("no-store");
    expect(read(await h.httpView(port, p, { credentials: { ownerKey: "not-the-owner" } }), p)).toMatchObject({ status: 404, answer: "error", code: "purchase_not_found" });
    expect((await h.httpAttach(port, p))!.status).toBe(101);
    const seen = read(await h.httpView(port, p), p);
    expect(seen).toMatchObject({ status: 200, answer: "view", view: { state: "attached", paymentId: p.paymentId } });
    // A record exists now; a caller who does not own the purchase still learns nothing.
    expect(read(await h.httpView(port, p, { credentials: { ownerKey: "not-the-owner" } }), p)).toMatchObject({ status: 404, code: "purchase_not_found" });
    expect(read(await h.httpView(port, p, { credentials: { token: "wrong-token" } }), p)).toMatchObject({ status: 404, code: "purchase_not_found" });
    // 3.6 on the view read: no credentials 401; a session request without an upgrade 426 (with the Upgrade header).
    expect(read(await rawRequest(port, requestText(p.paymentId, [["connection", "close"]])), p)).toMatchObject({ status: 401, code: "unauthorized" });
    const lone = (await rawRequest(port, requestText(p.paymentId, [...h.credentialHeaders(p), ["x-subetha-session-request", await h.sessionHeader(p)], ["connection", "close"]])))!;
    expect(lone.status).toBe(426);
    expect(lone.headers["upgrade"]).toBe(SESSION_UPGRADE_TOKEN);
    expect(read(await rawRequest(port, requestText(p.paymentId, [...h.credentialHeaders(p), ["connection", "close"]], { host: "evil.test" })), p)).toMatchObject({ status: 421, code: "host_not_allowed" });
    expect((await rawRequest(port, requestText(p.paymentId, [...h.credentialHeaders(p), ["connection", "close"]], { target: "/v1/verifier-sessions/.hidden" })))!.status).toBe(404);
    expect((await rawRequest(port, requestText(p.paymentId, [...h.credentialHeaders(p), ["connection", "close"]], { method: "DELETE" })))!.status).toBe(404);
    await expectAccepts(h, 1);
  });
});

describe("RT-2: nobody but the purchase's authenticated payer reaches the Verifier", () => {
  it("each failed authentication: its fixed code, zero accepts, zero bytes, no record", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const q = h.bought();
    const theirs = h.bought({ payer: OTHER.address });
    const now = h.now();
    const header = await h.sessionHeader(p);
    const executionText = executionRequestText({ witnessOrigin: ORIGIN, paymentId: p.paymentId, orderId: p.orderId, intentSha256: p.intentSha256, finalOrderSha256: p.finalOrderSha256, idempotencyKey: NONCE, expiresAtMs: now + 60_000 });
    const cases: readonly (readonly [string, Purchase, () => Promise<RawResponse | undefined>, number, string])[] = [
      ["no credentials", p, () => rawRequest(port, requestText(p.paymentId, [["connection", "Upgrade"], ["upgrade", SESSION_UPGRADE_TOKEN], ["x-subetha-session-request", header]])), 401, "unauthorized"],
      ["no owner key", p, () => rawRequest(port, requestText(p.paymentId, [["connection", "Upgrade"], ["upgrade", SESSION_UPGRADE_TOKEN], ...h.credentialHeaders(p).slice(0, 2), ["x-subetha-session-request", header]])), 401, "unauthorized"],
      ["a wrong token", p, () => h.httpAttach(port, p, { credentials: { token: "wrong-token" }, ip: "198.51.100.1" }), 404, "purchase_not_found"],
      ["a wrong owner key", p, () => h.httpAttach(port, p, { credentials: { ownerKey: "wrong-owner-key" }, ip: "198.51.100.2" }), 404, "purchase_not_found"],
      ["another principal", p, () => h.httpAttach(port, p, { credentials: { principalId: "stranger" }, ip: "198.51.100.3" }), 404, "purchase_not_found"],
      ["a signature by another key", p, () => h.httpAttach(port, p, { signer: OTHER, ip: "198.51.100.4" }), 403, "payer_mismatch"],
      ["a valid principal on another payer's purchase", theirs, () => h.httpAttach(port, theirs, { signer: PAYER, ip: "198.51.100.5" }), 403, "payer_mismatch"],
      ["an expired signature", p, () => h.httpAttach(port, p, { expiresAtMs: now - 1, ip: "198.51.100.6" }), 400, "signature_expired"],
      ["a signature expiring more than 120 s ahead", p, () => h.httpAttach(port, p, { expiresAtMs: now + 200_000, ip: "198.51.100.7" }), 400, "signature_expired"],
      ["another purchase's order id", p, () => h.httpAttach(port, p, { orderId: q.orderId, ip: "198.51.100.8" }), 409, "order_mismatch"],
      ["another purchase's intent digest", p, () => h.httpAttach(port, p, { intentSha256: q.intentSha256, ip: "198.51.100.9" }), 409, "order_mismatch"],
      ["a differing final-order digest", p, () => h.httpAttach(port, p, { finalOrderSha256: q.finalOrderSha256, ip: "198.51.100.10" }), 409, "final_order_mismatch"],
      ["an execution signature (the 7.3 text) used as a session request", p, () => h.httpAttach(port, p, { signedText: executionText, expiresAtMs: now + 60_000, ip: "198.51.100.11" }), 403, "payer_mismatch"],
      ["a signature made for another witness origin", p, () => h.httpAttach(port, p, { origin: "https://other-witness.example.com", ip: "198.51.100.12" }), 403, "payer_mismatch"],
      ["another purchase's request on this purchase's path", p, async () => h.httpAttach(port, p, { header: await h.sessionHeader(q), ip: "198.51.100.13" }), 400, "session_request_invalid"],
      // Precedence step 1 of 3.6 on the upgrade path: the Host allowlist, before anything else is looked at.
      ["a Host that is not allowed", p, async () => rawRequest(port, (await h.attachText(p, { ip: "198.51.100.14" })).replace("host: witness.test", "host: evil.test")), 421, "host_not_allowed"],
      ["another upgrade token", p, async () => rawRequest(port, (await h.attachText(p, { ip: "198.51.100.16" })).replace(`upgrade: ${SESSION_UPGRADE_TOKEN}`, "upgrade: websocket")), 426, "upgrade_required"],
    ];
    for (const [name, purchase, send, status, code] of cases) {
      const response = await send();
      const answer = read(response, purchase);
      expect({ name, status: answer.status, answer: answer.answer, code: "code" in answer ? answer.code : undefined }).toEqual({ name, status, answer: "error", code });
      expect(response!.after().toString(), name).toBe(sessionErrorBody(code as "unauthorized"));
      await response!.closed;
      expectUntouched(h);
    }
    for (const purchase of [p, q, theirs]) expect(codeOf(await h.view(purchase))).toMatchObject({ status: 404, code: "session_not_found" });
    // An upgrade to anything that is not the session route is "not this route": 404, whatever it carries.
    const elsewhere = (await rawRequest(port, (await h.attachText(p, { ip: "198.51.100.17" })).replace(`/v1/verifier-sessions/${p.paymentId}`, "/v1/witness")))!;
    expect(elsewhere.status).toBe(404);
    expect(elsewhere.after().toString()).toBe('{"error":"not_found"}');
    await elsewhere.closed;
    expectUntouched(h);
    // The same purchase, the same listener: the real payer still attaches.
    expect((await h.httpAttach(port, p, { ip: "198.51.100.50" }))!.status).toBe(101);
    await expectAccepts(h, 1);
  });

  it("a purchase without a recorded payer, not executable, or in another TLS mode is refused before anything connects", async () => {
    const h = await setup();
    const unrecorded = h.bought();
    h.facts.without(unrecorded.paymentId, "payer");
    expect(codeOf(await h.attach(unrecorded, { ip: "198.51.100.1" }))).toMatchObject({ status: 503, code: "final_order_unavailable" });
    const noOrder = h.bought();
    h.facts.without(noOrder.paymentId, "finalOrderB64");
    expect(codeOf(await h.attach(noOrder, { ip: "198.51.100.2" }))).toMatchObject({ status: 503, code: "final_order_unavailable" });
    const done = h.bought({ status: "delivered_private" });
    expect(codeOf(await h.attach(done, { ip: "198.51.100.3" }))).toMatchObject({ status: 409, code: "purchase_not_executable" });
    const mpc = h.bought({ tlsMode: "mpc" });
    expect(codeOf(await h.attach(mpc, { ip: "198.51.100.4" }))).toMatchObject({ status: 409, code: "purchase_not_executable" });
    const refused = h.bought();
    h.facts.refusals.set(refused.paymentId, "facts_not_available");
    expect(codeOf(await h.attach(refused, { ip: "198.51.100.5" }))).toMatchObject({ status: 503, code: "final_order_unavailable" });
    h.facts.unreachable = true;
    expect(codeOf(await h.attach(h.bought(), { ip: "198.51.100.6" }))).toMatchObject({ status: 503, code: "final_order_unavailable" });
    expectUntouched(h);
  });

  it("logs and records carry ids, states, reasons and counts only: no credential, signature, header value, address or payload byte [F-7]", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const request = await h.sessionRequest(p);
    const header = await h.sessionHeader(p);
    await h.httpAttach(port, p, { signer: OTHER, ip: "198.51.100.1" });
    await h.httpAttach(port, p, { credentials: { ownerKey: "wrong-owner-key" }, ip: "198.51.100.2" });
    const response = (await h.httpAttach(port, p, { header, ip: "198.51.100.3" }))!;
    expect(response.status).toBe(101);
    const payload = "PAYLOAD-MARKER-91c2";
    response.socket.write(payload);
    await until(() => h.verifier.bytes === payload.length);
    h.verifier.sockets[0]!.write(`reply-${payload}`);
    await until(() => response.after().length > 0);
    response.socket.destroy();
    await terminalView(h, p);
    const logs = h.logs.join("\n");
    const record = readFileSync(h.recordFile(p), "utf8");
    for (const secret of [p.owner.ownerKey, PRINCIPAL.token, header, request.payerSignature, request.payerSignature.slice(2), payload, h.verifier.address, String(h.verifier.port), "wrong-owner-key", p.paymentId]) {
      expect(logs.includes(secret), `log: ${secret.slice(0, 12)}`).toBe(false);
    }
    for (const secret of [p.owner.ownerKey, PRINCIPAL.token, header, request.payerSignature.slice(2), payload, h.verifier.address, PAYER.address]) {
      expect(record.includes(secret), `record: ${secret.slice(0, 12)}`).toBe(false);
    }
    expect(Object.keys(JSON.parse(record) as object).sort()).toEqual(["attachedAtMs", "bytes", "createdAtMs", "end", "endedAtMs", "finalOrderSha256", "nonce", "paymentId", "state", "version"]);
    expect(logs).toContain('"event":"session_refused","code":"payer_mismatch"');
    expect(logs).toContain('"reason":"peer_closed"');
  });
});

describe("RT-3: nothing the caller sends selects the dial target", () => {
  it("host- and port-like headers are ignored, a query is refused, and the dial is always the facts' address", async () => {
    const h = await setup();
    const port = await h.serve();
    const decoy = new net.Server();
    let decoyAccepts = 0;
    decoy.on("connection", (socket) => {
      decoyAccepts += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => decoy.listen(0, "127.0.0.1", () => resolve()));
    const decoyAddress = `127.0.0.1:${(decoy.address() as AddressInfo).port}`;
    try {
      const p = h.bought();
      const withQuery = await rawRequest(port, (await h.attachText(p, { ip: "198.51.100.1" })).replace(` HTTP/1.1`, `?verifier=${decoyAddress} HTTP/1.1`));
      expect(read(withQuery, p)).toMatchObject({ status: 400, code: "session_request_invalid" });
      expectUntouched(h);
      const response = (await h.httpAttach(port, p, {
        ip: "198.51.100.2",
        more: [
          ["x-verifier-address", decoyAddress],
          ["x-forwarded-host", decoyAddress],
          ["forwarded", `host=${decoyAddress}`],
          ["x-subetha-verifier", decoyAddress],
        ],
      }))!;
      expect(response.status).toBe(101);
      expect(h.dials).toEqual([h.verifier.address]);
      await expectAccepts(h, 1);
      expect(decoyAccepts).toBe(0);
    } finally {
      await new Promise<void>((resolve) => decoy.close(() => resolve()));
    }
  });

  it("a request object with any key beyond the eight (an address, a port, a deadline) is refused", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const request = await h.sessionRequest(p);
    let index = 0;
    for (const extra of [{ verifierAddress: "127.0.0.1:9" }, { port: 9 }, { host: "example.com" }, { sessionBy: Date.now() + 900_000 }]) {
      index += 1;
      const response = await h.httpAttach(port, p, { header: encodeRaw({ ...request, ...extra }), ip: `198.51.100.${index}` });
      expect(read(response, p)).toMatchObject({ status: 400, code: "session_request_invalid" });
    }
    expectUntouched(h);
  });

  it("an address in the facts that is not a loopback one is never dialed (the gateway's own dial refuses it as well)", async () => {
    const h = await setup((harness) => (harness.defaultDial = true));
    let index = 0;
    for (const verifierAddress of ["10.0.0.5:4000", "example.com:443", "127.0.0.2:4000", "[::1]:4000", "127.0.0.1:0", "127.0.0.1:70000"]) {
      index += 1;
      const p = h.bought({ verifierAddress });
      expect(codeOf(await h.attach(p, { ip: `198.51.100.${index}` }))).toMatchObject({ status: 503, code: "final_order_unavailable" });
    }
    expectUntouched(h);
  });
});

describe("RT-4: one claim per purchase (M-3)", () => {
  it("a second attach and a replay of the same request are refused 409 with the view: one accept in total", async () => {
    const h = await setup();
    const p = h.bought();
    const header = await h.sessionHeader(p);
    const first = await h.attach(p, { header, ip: "198.51.100.1" });
    expect(first.ok).toBe(true);
    const replay = codeOf(await h.attach(p, { header, ip: "198.51.100.2" }));
    expect(replay).toMatchObject({ status: 409, code: "session_exists", body: { view: { state: "attached", nonce: NONCE, paymentId: p.paymentId } } });
    const second = codeOf(await h.attach(p, { nonce: "c".repeat(32), ip: "198.51.100.3" }));
    expect(second).toMatchObject({ status: 409, code: "session_exists", body: { view: { nonce: NONCE } } });
    if (first.ok) first.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    // The claim outlives the session: it is never released or reset.
    expect(codeOf(await h.attach(p, { nonce: "d".repeat(32), ip: "198.51.100.4" }))).toMatchObject({ status: 409, code: "session_exists", body: { view: { state: "closed" } } });
    await expectAccepts(h, 1);
    expect(h.dials).toHaveLength(1);
  });

  it("two concurrent attaches: one is attached, the other gets 409; a single accept", async () => {
    const h = await setup();
    const p = h.bought();
    const headers = [await h.sessionHeader(p, { nonce: "1".repeat(32) }), await h.sessionHeader(p, { nonce: "2".repeat(32) })];
    const results = await Promise.all(headers.map((header, index) => h.attach(p, { header, ip: `198.51.100.${index + 1}` })));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const loser = results.find((result) => !result.ok)!;
    expect(codeOf(loser)).toMatchObject({ status: 409, code: "session_exists" });
    await expectAccepts(h, 1);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
  });

  it("an attach after an execution is refused 409 execution_exists and connects nothing", async () => {
    const h = await setup();
    const p = h.bought();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    expect(codeOf(await h.attach(p))).toMatchObject({ status: 409, code: "execution_exists" });
    await h.scheduler.drain();
    expect(codeOf(await h.attach(p, { ip: "198.51.100.2" }))).toMatchObject({ status: 409, code: "execution_exists" });
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
    expect(existsSync(h.recordFile(p))).toBe(false);
    expect(h.runs("executor-session")).toHaveLength(1);
  });

  it("an execution after an attach is refused 409 session_exists with the view and starts nothing", async () => {
    const h = await setup();
    const p = h.bought();
    expect((await h.attach(p)).ok).toBe(true);
    const answer = await h.post(p, await h.request(p));
    expect(codeOf(answer)).toMatchObject({ status: 409, code: "session_exists", body: { view: { state: "attached", paymentId: p.paymentId } } });
    expect(parseVerifierSessionView((answer.body as { view: unknown }).view).ok).toBe(true);
    // Also while new executions are otherwise admitted with a slot, a retry, or after the session ended.
    h.attached[0]!.onEnd("verifier_closed", { toVerifier: 1, fromVerifier: 2 });
    expect(codeOf(await h.post(p, await h.request(p, { idempotencyKey: "e".repeat(32) })))).toMatchObject({ status: 409, code: "session_exists", body: { view: { state: "closed" } } });
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    expect(h.store.read(p.paymentId)).toBeUndefined();
    expect(codeOf(await h.get(p))).toMatchObject({ status: 404, code: "execution_not_found" });
    await expectAccepts(h, 1);
  });

  it("an attach and an execution at the same moment: exactly one of them takes the purchase", async () => {
    const h = await setup();
    for (const attachFirst of [true, false]) {
      const p = h.bought({ payer: attachFirst ? PAYER.address : OTHER.address });
      const header = await h.sessionHeader(p, { signer: attachFirst ? PAYER : OTHER });
      const body = await h.request(p, { signer: attachFirst ? PAYER : OTHER });
      const acceptsBefore = h.verifier.accepts;
      const runsBefore = h.runs("executor-session").length;
      const attach = (): Promise<AttachSessionResult> => h.attach(p, { header, ip: attachFirst ? "198.51.100.1" : "198.51.100.2" });
      let attaching: Promise<AttachSessionResult>;
      let posting: Promise<Answer>;
      if (attachFirst) {
        attaching = attach();
        posting = h.post(p, body);
      } else {
        posting = h.post(p, body);
        attaching = attach();
      }
      const [attached, posted] = await Promise.all([attaching, posting]);
      await h.scheduler.drain();
      // Every dial is recorded synchronously by the seam; the double's accept of it is awaited.
      await until(() => h.verifier.accepts === h.dials.length);
      const accepts = h.verifier.accepts - acceptsBefore;
      const runs = h.runs("executor-session").length - runsBefore;
      expect(accepts + runs).toBe(1);
      if (attached.ok) {
        expect(codeOf(posted)).toMatchObject({ status: 409, code: "session_exists" });
        expect(runs).toBe(0);
      } else {
        expect(codeOf(attached)).toMatchObject({ status: 409, code: "execution_exists" });
        expect(posted.status).toBe(202);
        expect(accepts).toBe(0);
      }
    }
  });
});

describe("RT-6: restart recovery and the switch", () => {
  it("attaching and attached records become failed{interrupted} on restart; nothing is re-dialed; terminal records are kept as they are", async () => {
    const h = await setup();
    const a = h.bought();
    const createdAtMs = Date.now() - 5_000;
    h.sessions.write({ version: SESSION_RECORD_VERSION, paymentId: a.paymentId, nonce: NONCE, finalOrderSha256: a.finalOrderSha256, state: "attaching", createdAtMs });
    const second = newAccount();
    const b = h.bought({ payer: second.address });
    const live = await h.attach(b, { signer: second, ip: "198.51.100.2" });
    expect(live.ok).toBe(true);
    const third = newAccount();
    const c = h.bought({ payer: third.address });
    const ended = await h.attach(c, { signer: third, ip: "198.51.100.3" });
    if (!ended.ok) throw new Error("attach refused");
    ended.onEnd("verifier_closed", { toVerifier: 10, fromVerifier: 20 });
    const terminalBytes = readFileSync(h.recordFile(c));
    const attachedAtMs = viewOf(await h.view(b)).attachedAtMs!;

    // The process dies: its sockets go with it, nothing is written.
    for (const session of h.attached.splice(0)) session.verifier.destroy();
    const dials = h.dials.length;
    const accepts = h.verifier.accepts;
    const restarted = h.build();
    const result = await restarted.start();
    expect(result.ok && result.recovered).toMatchObject({ sessionsInterrupted: 2, sessionsKept: 1, sessionsUnreadable: 0 });

    const fromAttaching = viewOf(await h.view(a));
    expect(fromAttaching).toMatchObject({ state: "failed", end: { reason: "interrupted" }, createdAtMs });
    expect(fromAttaching.attachedAtMs).toBeUndefined();
    expect(fromAttaching.bytes).toBeUndefined();
    const fromAttached = viewOf(await h.view(b));
    expect(fromAttached).toMatchObject({ state: "failed", end: { reason: "interrupted" }, attachedAtMs });
    expect(fromAttached.bytes).toBeUndefined();
    expect(fromAttached.endedAtMs).toBeGreaterThanOrEqual(attachedAtMs);
    expect(readFileSync(h.recordFile(c)).equals(terminalBytes)).toBe(true);
    expect(viewOf(await h.view(c))).toMatchObject({ state: "closed", end: { reason: "verifier_closed" }, bytes: { toVerifier: 10, fromVerifier: 20 } });

    // The claims are kept: a new attach or an execution for these purchases is refused; nothing connects.
    expect(codeOf(await h.attach(a, { ip: "198.51.100.4" }))).toMatchObject({ status: 409, code: "session_exists", body: { view: { state: "failed" } } });
    expect(codeOf(await h.attach(b, { signer: second, ip: "198.51.100.5" }))).toMatchObject({ status: 409, code: "session_exists" });
    expect(codeOf(await h.post(a, await h.request(a)))).toMatchObject({ status: 409, code: "session_exists" });
    expect(h.dials.length).toBe(dials);
    expect(h.verifier.accepts).toBe(accepts);
    expect(restarted.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    // A second restart changes nothing more.
    const again = await h.build().start();
    expect(again.ok && again.recovered).toMatchObject({ sessionsInterrupted: 0, sessionsKept: 3 });
  });

  it("the mode off: a new attach gets 503 mode_off and connects nothing; the view read is still served; an attached session goes on", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const response = (await h.httpAttach(port, p, { ip: "198.51.100.1" }))!;
    expect(response.status).toBe(101);
    h.gateway.setRequesterExecutor(false);
    const second = newAccount();
    const q = h.bought({ payer: second.address });
    const refused = await h.httpAttach(port, q, { signer: second, ip: "198.51.100.2" });
    expect(read(refused, q)).toMatchObject({ status: 503, answer: "error", code: "mode_off" });
    expect(existsSync(h.recordFile(q))).toBe(false);
    expect(read(await h.httpView(port, q), q)).toMatchObject({ status: 404, code: "session_not_found" });
    expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 200, answer: "view", view: { state: "attached" } });
    // The session that was attached before the switch still forwards and ends normally.
    response.socket.write("still-here");
    await until(() => h.verifier.bytes === 10);
    response.socket.destroy();
    expect(await terminalView(h, p)).toMatchObject({ state: "closed", bytes: { toVerifier: 10, fromVerifier: 0 } });
    await expectAccepts(h, 1);
    // Its claim is kept while the mode is off; and on again, new purchases attach.
    expect(codeOf(await h.attach(p, { ip: "198.51.100.3" }))).toMatchObject({ status: 409, code: "session_exists" });
    h.gateway.setRequesterExecutor(true);
    expect((await h.httpAttach(port, q, { signer: second, ip: "198.51.100.4" }))!.status).toBe(101);
  });

  it("a gateway configured without the mode (the default) refuses every attach, and still serves an existing record", async () => {
    const h = await setup((harness) => (harness.config = {}));
    const p = h.bought();
    expect(h.gateway.requesterExecutorOn).toBe(false);
    expect(codeOf(await h.attach(p))).toMatchObject({ status: 503, code: "mode_off" });
    expectUntouched(h);
    const q = h.bought();
    h.sessions.write({ version: SESSION_RECORD_VERSION, paymentId: q.paymentId, nonce: NONCE, finalOrderSha256: q.finalOrderSha256, state: "failed", createdAtMs: 1_000, endedAtMs: 2_000, end: { reason: "verifier_unreachable" } });
    expect(viewOf(await h.view(q))).toMatchObject({ state: "failed", end: { reason: "verifier_unreachable" } });
    expect(codeOf(await h.attach(q, { ip: "198.51.100.2" }))).toMatchObject({ status: 409, code: "session_exists" });
  });
});

describe("RT-16: capacity across purchases", () => {
  it("more paid purchases than places, the facts answering slowly and out of order: accepts never exceed the cap and every exit returns its units", async () => {
    const h = await setup();
    const buyers = Array.from({ length: 6 }, () => newAccount());
    const purchases = buyers.map((buyer) => h.bought({ payer: buyer.address }));
    const headers = await Promise.all(purchases.map((p, index) => h.sessionHeader(p, { signer: buyers[index]! })));
    // All six requests are pending at once, each on its own Router answer. The test then lets the answers arrive
    // in an order that is not the order of the requests, one at a time: each attach is settled before the next
    // answer is released (explicit barriers; no delay decides the order).
    const gates = purchases.map(() => gate());
    purchases.forEach((p, index) => h.factsWait.set(p.paymentId, gates[index]!.wait));
    const attempts = purchases.map((p, index) => h.attach(p, { header: headers[index]!, ip: `198.51.100.${index + 1}` }));
    await until(() => h.factsStarted.length === 6);
    expect(h.gateway.sessionLoad).toEqual({ pending: 6, sessions: 0 });
    expect(h.dials).toEqual([]);
    const results: AttachSessionResult[] = [];
    for (const index of [3, 1, 5, 2, 0, 4]) {
      gates[index]!.open();
      results[index] = await attempts[index]!;
      expect(h.gateway.sessionLoad.sessions).toBeLessThanOrEqual(2);
      expect(h.dials.length).toBeLessThanOrEqual(2);
    }
    expect(results.map((result) => result.ok)).toEqual([false, true, false, true, false, false]);
    for (const refused of results.filter((result) => !result.ok)) {
      const answer = codeOf(refused);
      expect(answer).toMatchObject({ status: 429, code: "no_capacity" });
      expect(answer.body["retryAfterMs"]).toBeGreaterThanOrEqual(1);
      expect(answer.body["retryAfterMs"]).toBeLessThanOrEqual(60_000);
    }
    await expectAccepts(h, 2);
    expect(h.verifier.maxOpen).toBe(2);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 2 });
    // A refusal for capacity consumed nothing: no record, so the view read is an authoritative 404.
    for (const index of [0, 2, 4, 5]) expect(codeOf(await h.view(purchases[index]!))).toMatchObject({ status: 404, code: "session_not_found" });

    // The two sessions end; their units come back exactly once (a repeated call changes nothing).
    for (const session of h.attached) {
      session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
      session.releaseCapacity();
    }
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    await until(() => h.verifier.open === 0);
    h.factsWait.clear();
    const later = await Promise.all([0, 2, 4, 5].map((index) => h.attach(purchases[index]!, { header: headers[index]!, ip: `198.51.100.${index + 1}` })));
    expect(later.filter((result) => result.ok)).toHaveLength(2);
    await expectAccepts(h, 4);
    expect(h.verifier.maxOpen).toBe(2);
    expect(h.gateway.sessionLoad.sessions).toBe(2);
  });

  it("one session per client address and one per payer; a configured total is enforced", async () => {
    const h = await setup((harness) => (harness.config = { requesterExecutor: true, verifierSessions: 3 }));
    const [one, two, three, four] = [newAccount(), newAccount(), newAccount(), newAccount()];
    const first = h.bought({ payer: one.address });
    expect((await h.attach(first, { signer: one, ip: "198.51.100.1" })).ok).toBe(true);
    // The same address, another payer.
    const sameAddress = h.bought({ payer: two.address });
    expect(codeOf(await h.attach(sameAddress, { signer: two, ip: "198.51.100.1" }))).toMatchObject({ status: 429, code: "no_capacity" });
    // The same payer, another address and another purchase.
    const samePayer = h.bought({ payer: one.address });
    expect(codeOf(await h.attach(samePayer, { signer: one, ip: "198.51.100.2" }))).toMatchObject({ status: 429, code: "no_capacity" });
    expect((await h.attach(sameAddress, { signer: two, ip: "198.51.100.3" })).ok).toBe(true);
    expect((await h.attach(h.bought({ payer: three.address }), { signer: three, ip: "198.51.100.4" })).ok).toBe(true);
    expect(codeOf(await h.attach(h.bought({ payer: four.address }), { signer: four, ip: "198.51.100.5" }))).toMatchObject({ status: 429, code: "no_capacity" });
    await expectAccepts(h, 3);
    expect(h.gateway.sessionLoad.sessions).toBe(3);
    // The address and the payer are free again once their session has ended.
    h.attached[0]!.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    expect((await h.attach(samePayer, { signer: one, ip: "198.51.100.1" })).ok).toBe(true);
  });

  it("a Verifier that cannot be reached: 502, the claim consumed and recorded, the units returned", async () => {
    const h = await setup();
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const p = h.bought({ verifierAddress: `127.0.0.1:${deadPort}` });
    expect(codeOf(await h.attach(p))).toMatchObject({ status: 502, code: "verifier_unreachable" });
    const view = viewOf(await h.view(p));
    expect(view).toMatchObject({ state: "failed", end: { reason: "verifier_unreachable" } });
    expect(view.attachedAtMs).toBeUndefined();
    expect(view.bytes).toBeUndefined();
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.verifier.accepts).toBe(0);
    expect(codeOf(await h.attach(p, { ip: "198.51.100.2" }))).toMatchObject({ status: 409, code: "session_exists" });
  });
});

describe("RT-17 (front): deadlines", () => {
  it("an authentication that outlasts the margins is refused deadline_too_close: zero accepts, no record", async () => {
    const h = await setup();
    // The credential lapses while the Router is slow (step 11a; step 7 looks at the session deadline only).
    const credential = h.bought({ deadlines: { sessionBy: Date.now() + 600_000, credentialExpiresAt: Date.now() + 30_000 } });
    let release!: () => void;
    h.factsWait.set(credential.paymentId, new Promise<void>((resolve) => (release = resolve)));
    const pending = h.attach(credential, { ip: "198.51.100.1" });
    await until(() => h.factsStarted.includes(credential.paymentId));
    h.offsetMs += 21_000;
    release();
    expect(codeOf(await pending)).toMatchObject({ status: 409, code: "deadline_too_close" });
    // The session deadline itself (step 7: 15 s; step 11a: 10 s).
    const session = h.bought({ deadlines: { sessionBy: h.now() + 14_000, credentialExpiresAt: h.now() + 600_000 } });
    expect(codeOf(await h.attach(session, { ip: "198.51.100.2" }))).toMatchObject({ status: 409, code: "deadline_too_close" });
    const boundary = h.bought({ deadlines: { sessionBy: h.now() + 600_000, credentialExpiresAt: h.now() + 9_000 } });
    expect(codeOf(await h.attach(boundary, { ip: "198.51.100.3" }))).toMatchObject({ status: 409, code: "deadline_too_close" });
    expectUntouched(h);
  });

  it("forwarding stops at sessionBy: a chunk arriving after it is not forwarded and the session ends `deadline`", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought({ deadlines: { sessionBy: Date.now() + 60_000, credentialExpiresAt: Date.now() + 60_000 } });
    const response = (await h.httpAttach(port, p))!;
    expect(response.status).toBe(101);
    response.socket.write("before");
    await until(() => h.verifier.bytes === 6);
    h.verifier.sockets[0]!.write("ok");
    await until(() => response.after().length === 2);
    h.offsetMs += 60_001;
    response.socket.write("after-the-deadline");
    await response.closed;
    await until(() => h.verifier.closed === 1);
    expect(h.verifier.bytes).toBe(6);
    expect(await terminalView(h, p)).toMatchObject({ state: "closed", end: { reason: "deadline" }, bytes: { toVerifier: 6, fromVerifier: 2 } });
    expect(h.gateway.sessionLoad.sessions).toBe(0);
  });

  it("the deadline ends an idle session by itself, and nothing is forwarded afterwards in either direction", async () => {
    const h = await setup();
    const sessionBy = Date.now() + 600_000;
    // The front's clock stands `leadMs` before `sessionBy` at its first reading and runs in real time from there. The
    // front reads its clock first when the relay starts (`relaySession`, after the 101), so the deadline timer fires
    // `leadMs` after the relay started, however long the attach took. (Anchored at the test's own start instead, a
    // loaded machine spent the whole window on the attach and the relay began past `sessionBy`.) The gateway keeps the
    // harness clock, so the attach's own deadline checks see a session ten minutes away.
    const leadMs = 1_000;
    let relayStartedAt: number | undefined;
    const port = await h.serve({
      now: () => {
        relayStartedAt ??= Date.now();
        return sessionBy - leadMs + (Date.now() - relayStartedAt);
      },
    });
    const p = h.bought({ deadlines: { sessionBy, credentialExpiresAt: sessionBy } });
    const response = (await h.httpAttach(port, p))!;
    expect(response.status).toBe(101);
    expect(relayStartedAt).toBeDefined();
    response.socket.write("x");
    await until(() => h.verifier.bytes === 1);
    const verifierLeg = h.verifier.sockets[0]!;
    await response.closed;
    // Ended by the deadline timer: not before it (a timer may fire up to a millisecond early, hence the 10 ms), and
    // within 2 s of it.
    const elapsed = Date.now() - relayStartedAt!;
    expect(elapsed).toBeGreaterThanOrEqual(leadMs - 10);
    expect(elapsed).toBeLessThan(leadMs + 2_000);
    await until(() => h.verifier.closed === 1);
    // The teardown grace forwards nothing: both legs are gone.
    expect(verifierLeg.destroyed).toBe(true);
    expect(h.verifier.bytes).toBe(1);
    expect(response.after().length).toBe(0);
    expect(await terminalView(h, p)).toMatchObject({ state: "closed", end: { reason: "deadline" }, bytes: { toVerifier: 1, fromVerifier: 0 } });
  });
});

describe("RT-18: no byte before the 101", () => {
  it("bytes sent with the upgrade request are refused 400 and nothing connects", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const response = await h.httpAttach(port, p, { extra: Buffer.from("EARLY-BYTES") });
    expect(read(response, p)).toMatchObject({ status: 400, answer: "error", code: "session_request_invalid" });
    await response!.closed;
    expectUntouched(h);
  });

  /** A raw client that has sent a well-formed attach whose authentication is blocked on the Router's answer. */
  async function pendingAttach(h: FrontHarness, port: number, p: Purchase): Promise<{ socket: net.Socket; received: () => Buffer; closed: Promise<void>; release: () => void }> {
    const blocked = gate();
    h.factsWait.set(p.paymentId, blocked.wait);
    // Half-open allowed: `end()` then sends a FIN only and keeps this side reading (the graceful-close case).
    const socket = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    socket.on("end", () => socket.end());
    h.clients.push(socket);
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", () => undefined);
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    socket.setNoDelay(true);
    socket.write(await h.attachText(p));
    await until(() => h.factsStarted.includes(p.paymentId));
    expect(h.gateway.sessionLoad).toEqual({ pending: 1, sessions: 0 });
    return { socket, received: () => Buffer.concat(chunks), closed, release: blocked.open };
  }

  it("bytes sent right after the request, while authentication is pending, cancel the attach: 400 at once, and the late Router answer claims and dials nothing", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const client = await pendingAttach(h, port, p);
    client.socket.write("sent-before-the-101");
    // Answered while the Router is still silent: the refusal does not wait for authentication.
    await until(() => client.received().includes("\r\n\r\n"));
    expect(client.received().toString("latin1").startsWith("HTTP/1.1 400 ")).toBe(true);
    expect(client.received().toString("latin1").endsWith(sessionErrorBody("session_request_invalid"))).toBe(true);
    expect(h.factsDone).toEqual([]);
    expect(h.dials).toEqual([]);
    await client.closed;
    // The Router answers after all, for a request that was valid in every other respect.
    client.release();
    await until(() => h.factsDone.includes(p.paymentId) && h.gateway.sessionLoad.pending === 0);
    await turns();
    expectUntouched(h);
    expect(codeOf(await h.view(p))).toMatchObject({ status: 404, code: "session_not_found" });
  });

  it("a client that closes gracefully (FIN) while authentication is pending gets no claim and consumes no Verifier accept", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const client = await pendingAttach(h, port, p);
    const serverSide = h.accepted.at(-1)!;
    // A FIN only: the client's write side is shut, nothing is reset, its read side stays open.
    client.socket.end();
    // The front notices the FIN by itself, while the Router is still silent, and drops the connection.
    await until(() => serverSide.destroyed);
    await client.closed;
    expect(client.received().length).toBe(0);
    expect(h.factsDone).toEqual([]);
    client.release();
    await until(() => h.factsDone.includes(p.paymentId) && h.gateway.sessionLoad.pending === 0);
    await turns();
    expectUntouched(h);
    expect(codeOf(await h.view(p))).toMatchObject({ status: 404, code: "session_not_found" });
    // Nothing was consumed: the payer attaches afterwards.
    h.factsWait.clear();
    expect((await h.httpAttach(port, p, { ip: "198.51.100.9" }))!.status).toBe(101);
    await expectAccepts(h, 1);
  });

  it("a client that closes while the Verifier is being dialed: no 101, nothing forwarded, the session recorded as ended with zero bytes", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const client = await pendingAttach(h, port, p);
    const serverSide = h.accepted.at(-1)!;
    // The claim is published and the re-check passes with the client still there; then it leaves during the dial.
    fsHooks.fsyncDir = (dir: string) => {
      originalFsyncDir(dir);
      if (dir === h.sessions.sessionsDir) client.socket.end();
    };
    client.release();
    await until(() => serverSide.destroyed);
    await client.closed;
    fsHooks.fsyncDir = originalFsyncDir;
    const view = await terminalView(h, p);
    expect(["closed", "failed"]).toContain(view.state);
    if (view.state === "closed") expect(view).toMatchObject({ end: { reason: "peer_closed" }, bytes: { toVerifier: 0, fromVerifier: 0 } });
    else expect(view).toMatchObject({ end: { reason: "lapsed_before_dial" } });
    expect(client.received().length).toBe(0);
    expect(h.verifier.bytes).toBe(0);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    await until(() => h.verifier.open === 0);
  });
});

describe("RT-21: the re-check after the durable claim", () => {
  function duringPublication(h: FrontHarness, action: () => void): void {
    let fired = false;
    fsHooks.fsyncDir = (dir: string) => {
      if (dir === h.sessions.sessionsDir && !fired) {
        fired = true;
        action();
      }
      originalFsyncDir(dir);
    };
  }

  async function expectLapsed(h: FrontHarness, p: Purchase, result: AttachSessionResult): Promise<void> {
    expect(codeOf(result)).toMatchObject({ status: 409, code: "claim_lapsed" });
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
    const view = viewOf(await h.view(p));
    expect(view).toMatchObject({ state: "failed", end: { reason: "lapsed_before_dial" }, nonce: NONCE });
    expect(view.attachedAtMs).toBeUndefined();
    expect(view.bytes).toBeUndefined();
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    // The claim is kept: no second attach, no execution.
    expect(codeOf(await h.attach(p, { nonce: "c".repeat(32), ip: "198.51.100.9" }))).toMatchObject({ status: 409, code: "session_exists", body: { view: { state: "failed" } } });
    expect(codeOf(await h.post(p, await h.request(p, { expiresAtMs: h.now() + 60_000 })))).toMatchObject({ status: 409, code: "session_exists" });
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
  }

  it("the signature expires while the record is being made durable: claim kept, zero accepts, 409 claim_lapsed", async () => {
    const h = await setup();
    const p = h.bought();
    duringPublication(h, () => (h.offsetMs += 61_000));
    await expectLapsed(h, p, await h.attach(p));
  });

  it("the credential margin lapses during the publication", async () => {
    const h = await setup();
    const p = h.bought({ deadlines: { sessionBy: Date.now() + 600_000, credentialExpiresAt: Date.now() + 12_000 } });
    duringPublication(h, () => (h.offsetMs += 3_000));
    await expectLapsed(h, p, await h.attach(p));
  });

  it("the session margin lapses during the publication", async () => {
    const h = await setup();
    const p = h.bought({ deadlines: { sessionBy: Date.now() + 17_000, credentialExpiresAt: Date.now() + 600_000 } });
    duringPublication(h, () => (h.offsetMs += 8_000));
    await expectLapsed(h, p, await h.attach(p));
  });

  it("the client goes away during the publication", async () => {
    const h = await setup();
    const p = h.bought();
    let alive = true;
    duringPublication(h, () => (alive = false));
    await expectLapsed(h, p, await h.attach(p, { clientAlive: () => alive }));
  });
});

describe("RT-22 (front): a replay after the claim is published", () => {
  it("refused at step 2 (rate_limited) and at step 3 (final_order_unavailable) although a record exists; only the view read says so", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const header = await h.sessionHeader(p);
    const first = (await h.httpAttach(port, p, { header, ip: "198.51.100.1" }))!;
    expect(first.status).toBe(101);
    // The 101 is lost on the way: R's connection drops.
    first.socket.destroy();
    await terminalView(h, p);

    // Step 2: the address has used its attach rate. The answer does not mention the record.
    for (let sent = 1; sent < VERIFIER_SESSION_LIMITS.attachesPerMinutePerAddress; sent += 1) {
      expect(read(await h.httpAttach(port, p, { header, ip: "198.51.100.1" }), p)).toMatchObject({ status: 409, code: "session_exists" });
    }
    const limited = (await h.httpAttach(port, p, { header, ip: "198.51.100.1" }))!;
    const limitedAnswer = read(limited, p);
    expect(limitedAnswer).toMatchObject({ status: 429, answer: "error", code: "rate_limited" });
    const retryAfterMs = (limitedAnswer as { retryAfterMs: number }).retryAfterMs;
    expect(retryAfterMs).toBeGreaterThanOrEqual(1);
    expect(retryAfterMs).toBeLessThanOrEqual(60_000);
    expect(limited.headers["retry-after"]).toBe(String(Math.ceil(retryAfterMs / 1000)));
    expect((limitedAnswer as { view?: unknown }).view).toBeUndefined();

    // Step 3: the Router does not answer. Again nothing about the record.
    h.facts.unreachable = true;
    const unavailable = read(await h.httpAttach(port, p, { header, ip: "198.51.100.2" }), p);
    expect(unavailable).toMatchObject({ status: 503, answer: "error", code: "final_order_unavailable" });
    h.facts.unreachable = false;

    // The view read is what tells R that the claim is taken.
    expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 200, answer: "view", view: { state: "closed", end: { reason: "peer_closed" }, nonce: NONCE } });
    await expectAccepts(h, 1);
    expect(h.dials).toHaveLength(1);
  });

  it("control: the view read answers 404 session_not_found only when no record exists", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    h.facts.unreachable = true;
    expect(read(await h.httpAttach(port, p, { ip: "198.51.100.1" }), p)).toMatchObject({ status: 503, code: "final_order_unavailable" });
    // While the Router is unreachable the view read does not claim "not found" either.
    expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 503, code: "final_order_unavailable" });
    h.facts.unreachable = false;
    expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 404, answer: "error", code: "session_not_found" });
    expectUntouched(h);
    // And the attach that was refused consumed nothing: the same request now attaches.
    expect((await h.httpAttach(port, p, { ip: "198.51.100.1" }))!.status).toBe(101);
    expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 200, answer: "view" });
  });
});

describe("RT-24: bounded authentication", () => {
  it("the enforced bounds are the single published source", () => {
    expect(VERIFIER_SESSION_LIMITS).toEqual({
      attachesPerMinutePerAddress: 12,
      attachesPerMinutePerPrincipal: 60,
      pendingTotal: 16,
      pendingPerAddress: 2,
      pendingPerPrincipal: 8,
      authenticationBudgetMs: 15_000,
      sessionsDefault: 2,
      sessionsPerAddress: 1,
      sessionsPerPayer: 1,
      dialTimeoutMs: 2_000,
    });
  });

  it("a valid principal attaching from many addresses with a slow Router: pending never exceeds 8 per principal, 2 per address, 16 in total; excess is refused at once; zero accepts; a real attach still succeeds", async () => {
    const h = await setup();
    const blocked = gate();
    const release = blocked.open;
    const stuck: Promise<AttachSessionResult>[] = [];
    const answered: AttachSessionResult[] = [];
    let ipCounter = 0;
    /** One more attach; returns once it is either pending on the Router or answered (a barrier, not a delay). */
    const fire = async (principalId: string, ip = `198.51.100.${(ipCounter += 1)}`): Promise<void> => {
      const p = h.ownedBy(h.bought(), principalId);
      // Signed by a key that is not the payer: even when the Router finally answers, none of these may attach.
      const header = await h.sessionHeader(p, { signer: OTHER });
      h.factsWait.set(p.paymentId, blocked.wait);
      const accounted = h.gateway.sessionLoad.pending + answered.length;
      const attempt = h.attach(p, { header, ip });
      stuck.push(attempt);
      void attempt.then((result) => answered.push(result));
      await until(() => h.gateway.sessionLoad.pending + answered.length === accounted + 1);
    };
    let peak = 0;
    const sample = (): void => void (peak = Math.max(peak, h.gateway.sessionLoad.pending));

    for (let index = 0; index < 11; index += 1) {
      await fire("alice");
      sample();
    }
    expect(h.gateway.sessionLoad.pending).toBe(VERIFIER_SESSION_LIMITS.pendingPerPrincipal);
    expect(answered).toHaveLength(3);
    for (const result of answered) expect(codeOf(result)).toMatchObject({ status: 429, code: "rate_limited" });

    // Per address: a third pending request from one address is refused, whoever the principal is.
    await fire("bob", "203.0.113.50");
    await fire("carol", "203.0.113.50");
    await fire("dave", "203.0.113.50");
    sample();
    expect(h.gateway.sessionLoad.pending).toBe(10);
    expect(answered).toHaveLength(4);

    // Meanwhile a real attach of another principal goes through.
    const real = h.ownedBy(h.bought(), "erin");
    expect((await h.attach(real, { ip: "203.0.113.60" })).ok).toBe(true);
    await expectAccepts(h, 1);

    // In total: 16.
    for (let index = 0; index < 7; index += 1) {
      await fire("bob");
      sample();
    }
    await fire("carol");
    await fire("carol");
    sample();
    expect(h.gateway.sessionLoad.pending).toBe(VERIFIER_SESSION_LIMITS.pendingTotal);
    expect(peak).toBe(VERIFIER_SESSION_LIMITS.pendingTotal);
    const before = answered.length;
    await fire("frank");
    expect(answered.length).toBe(before + 1);
    expect(codeOf(answered.at(-1)!)).toMatchObject({ status: 429, code: "rate_limited" });
    expect((codeOf(answered.at(-1)!).body["retryAfterMs"] as number) >= 1).toBe(true);
    // None of the pending requests took a session unit or reached the Verifier.
    expect(h.gateway.sessionLoad).toEqual({ pending: 16, sessions: 1 });
    await expectAccepts(h, 1);
    expect(h.dials).toHaveLength(1);

    release();
    const results = await Promise.all(stuck);
    expect(results.every((result) => !result.ok)).toBe(true);
    expect(results.filter((result) => codeOf(result).code === "payer_mismatch")).toHaveLength(16);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
    await expectAccepts(h, 1);
    expect(readdirSync(h.sessions.sessionsDir)).toHaveLength(1);
  });

  it("the budget ends a stuck authentication with 503 and returns its unit; the late Router answer is discarded: no capacity, no claim, no dial", async () => {
    const h = await setup((harness) => (harness.authBudgetMs = 150));
    const p = h.bought();
    const blocked = gate();
    h.factsWait.set(p.paymentId, blocked.wait);
    const startedAt = performance.now();
    const pending = h.attach(p);
    await until(() => h.factsStarted.includes(p.paymentId));
    expect(h.gateway.sessionLoad).toEqual({ pending: 1, sessions: 0 });
    expect(codeOf(await pending)).toMatchObject({ status: 503, code: "final_order_unavailable" });
    // Not before the budget (a lower bound only: a loaded machine may be late, never early).
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(149);
    expect(h.factsDone).toEqual([]);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    // The Router answers after all, with a purchase this request would have been entitled to.
    blocked.open();
    await until(() => h.factsDone.includes(p.paymentId));
    await turns();
    expectUntouched(h);
    // The attempt consumed nothing: the same purchase attaches afterwards.
    h.factsWait.clear();
    expect((await h.attach(p, { ip: "198.51.100.2" })).ok).toBe(true);
    await expectAccepts(h, 1);
  });

  it("the budget counts from the end of the header block: a request handed over late has only the remainder, and one already over budget authenticates nothing", async () => {
    const h = await setup((harness) => (harness.authBudgetMs = 60_000));
    const p = h.bought();
    const blocked = gate();
    h.factsWait.set(p.paymentId, blocked.wait);
    const header = await h.sessionHeader(p);
    const input = { paymentId: p.paymentId, sessionRequestHeader: header, headers: h.headers(p), ip: "198.51.100.1", clientAlive: () => true, cancelled: () => false };
    // Received 59.9 s ago: 100 ms of the budget are left, although the timer of a fresh request would be 60 s.
    const startedAt = performance.now();
    const late = h.gateway.attachSession({ ...input, receivedAt: startedAt - 59_900 });
    expect(codeOf(await late)).toMatchObject({ status: 503, code: "final_order_unavailable" });
    expect(performance.now() - startedAt).toBeLessThan(30_000);
    // Already over budget when handed over, and the Router answers at once: the elapsed-time check refuses it
    // even if the timer has not run yet.
    h.factsWait.clear();
    const q = h.bought({ payer: OTHER.address });
    const over = h.gateway.attachSession({ ...input, paymentId: q.paymentId, sessionRequestHeader: await h.sessionHeader(q, { signer: OTHER }), headers: h.headers(q), ip: "198.51.100.2", receivedAt: performance.now() - 60_001 });
    expect(codeOf(await over)).toMatchObject({ status: 503, code: "final_order_unavailable" });
    blocked.open();
    await until(() => h.factsDone.includes(p.paymentId) && h.factsDone.includes(q.paymentId));
    await turns();
    expectUntouched(h);
  });

  it("a client that went away, and a fatal stop, during a pending authentication: nothing is taken, published or dialed", async () => {
    const h = await setup();
    const gone = h.bought();
    let releaseGone!: () => void;
    h.factsWait.set(gone.paymentId, new Promise<void>((resolve) => (releaseGone = resolve)));
    let cancelled = false;
    const first = h.attach(gone, { cancelled: () => cancelled, ip: "198.51.100.1" });
    await until(() => h.factsStarted.includes(gone.paymentId));
    cancelled = true;
    releaseGone();
    expect((await first).ok).toBe(false);
    expectUntouched(h);

    const second = newAccount();
    const waiting = h.bought({ payer: second.address });
    let releaseWaiting!: () => void;
    h.factsWait.set(waiting.paymentId, new Promise<void>((resolve) => (releaseWaiting = resolve)));
    const pending = h.attach(waiting, { signer: second, ip: "198.51.100.2" });
    await until(() => h.factsStarted.includes(waiting.paymentId));
    h.gateway.cleanupFailed();
    releaseWaiting();
    expect(codeOf(await pending)).toMatchObject({ status: 503, code: "mode_off" });
    expectUntouched(h);
    expect(h.fatals).toEqual(["executor_cleanup_failed"]);
  });

  it("slow unauthenticated clients over HTTP hold no pending unit beyond the bounds and no Verifier accept; a real attach succeeds meanwhile", async () => {
    const h = await setup((harness) => (harness.authBudgetMs = 3_000));
    const port = await h.serve();
    // Headers trickled and never completed: they do not reach admission at all.
    const trickling: net.Socket[] = [];
    for (let index = 0; index < 6; index += 1) {
      const socket = net.connect({ host: "127.0.0.1", port });
      socket.on("error", () => undefined);
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      socket.write(`GET /v1/verifier-sessions/pay-slow-${index} HTTP/1.1\r\nhost: witness.test\r\nconnection: Upg`);
      trickling.push(socket);
      h.clients.push(socket);
    }
    // Barrier: the listener has accepted all six and has had its turns to parse what they sent.
    await until(() => h.accepted.length === 6);
    await turns();
    const tricklingServerSide = h.accepted.slice(0, 6);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.factsStarted).toEqual([]);

    // Many at once, headers complete, then silence: wrong tokens against a Router that does not answer.
    const victim = h.bought();
    const blocked = gate();
    const release = blocked.open;
    h.factsWait.set(victim.paymentId, blocked.wait);
    const header = await h.sessionHeader(victim);
    const responses: Promise<RawResponse | undefined>[] = [];
    let refusedAtOnce = 0;
    for (let index = 0; index < 30; index += 1) {
      const response = h.httpAttach(port, h.ownedBy(victim, `p${index % 5}`), { header, credentials: { token: `guess-${index}` }, ip: `198.51.100.${index + 1}` });
      void response.then((answer) => {
        if (answer?.status === 429) refusedAtOnce += 1;
      });
      responses.push(response);
    }
    // Barrier: all thirty are accounted for — sixteen pending on the Router, fourteen already refused.
    await until(() => h.gateway.sessionLoad.pending === VERIFIER_SESSION_LIMITS.pendingTotal && refusedAtOnce === 14);
    expect(h.gateway.sessionLoad).toEqual({ pending: 16, sessions: 0 });
    expect(h.factsStarted).toHaveLength(16);
    expect(h.dials).toEqual([]);
    expect(h.verifier.accepts).toBe(0);

    // The bound in total is reached, so a newcomer is refused at once (no queue) ...
    const real = h.ownedBy(h.bought(), "real-principal");
    expect(read(await h.httpAttach(port, real, { ip: "203.0.113.70" }), real)).toMatchObject({ status: 429, code: "rate_limited" });
    // ... until the budget has ended the stuck ones and returned their units; then it attaches.
    await until(() => h.gateway.sessionLoad.pending === 0);
    expect((await h.httpAttach(port, real, { ip: "203.0.113.70" }))!.status).toBe(101);

    const settled = await Promise.all(responses);
    const statuses = settled.map((response) => response?.status);
    expect(statuses.filter((status) => status === 429)).toHaveLength(14);
    expect(statuses.filter((status) => status === 503)).toHaveLength(16);
    // Every refused connection is torn down by the front, not left to the client.
    await Promise.all(settled.map((response) => response!.closed));
    release();
    // Barrier: the sixteen late Router answers have all arrived and been discarded.
    await until(() => h.factsDone.filter((id) => id === victim.paymentId).length === 16);
    await turns();
    await expectAccepts(h, 1);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
    expect(readdirSync(h.sessions.sessionsDir)).toHaveLength(1);
    // The trickling clients held nothing but their own connections; when they give up, the listener's side closes.
    // (That a client which never gives up is cut off is the proxy's header deadline: task B3.)
    for (const socket of tricklingServerSide) expect(socket.destroyed).toBe(false);
    for (const socket of trickling) socket.destroy();
    await until(() => tricklingServerSide.every((socket) => socket.destroyed));
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 1 });
  });
});

describe("the dial's connect timeout cancels the connection", () => {
  it("the production dial destroys its connecting socket when the timeout fires: it cannot connect afterwards", async () => {
    // A socket whose connect never completes (it is never even started: the handshake hangs forever).
    const hanging = new net.Socket();
    const seen: net.TcpNetConnectOpts[] = [];
    const outcome = dialVerifierSocket("127.0.0.1:47001", 50, (options) => {
      seen.push(options);
      return hanging;
    }).then(
      () => "connected",
      (error: Error) => error.message,
    );
    expect(await outcome).toBe("verifier dial timeout");
    expect(hanging.destroyed).toBe(true);
    // The target was the loopback address of the facts and nothing else.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ host: "127.0.0.1", port: 47001 });
    // A connect event arriving after the timeout (a handshake that completes late) does not hand out the socket.
    hanging.emit("connect");
    await turns();
    expect(hanging.destroyed).toBe(true);
    // An address that is not loopback is refused before any socket exists.
    let created = 0;
    await expect(
      dialVerifierSocket("10.0.0.1:443", 50, () => {
        created += 1;
        return new net.Socket();
      }),
    ).rejects.toThrow("verifier address is not loopback");
    expect(created).toBe(0);
  });

  it("the production dial against a real listener: connects with the session's mark; a refused port rejects and leaves no socket", async () => {
    const h = await setup();
    const socket = await dialVerifierSocket(h.verifier.address, 2_000);
    h.clients.push(socket);
    await until(() => h.verifier.accepts === 1);
    expect(socket.remotePort).toBe(h.verifier.port);
    expect(socket.readableHighWaterMark).toBe(SESSION_SOCKET_HIGH_WATER_MARK);
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    let made: net.Socket | undefined;
    await expect(dialVerifierSocket(`127.0.0.1:${deadPort}`, 2_000, (options) => (made = net.connect(options)))).rejects.toThrow();
    expect(made!.destroyed).toBe(true);
  });

  it("an injected dial that answers after the timeout: 502 and the failure recorded at the timeout; the late socket is destroyed, never handed to a session", async () => {
    const h = await setup();
    const late = gate();
    h.dialHold = late.wait;
    const p = h.bought();
    const startedAt = performance.now();
    expect(codeOf(await h.attach(p))).toMatchObject({ status: 502, code: "verifier_unreachable" });
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(VERIFIER_SESSION_LIMITS.dialTimeoutMs - 1);
    expect(viewOf(await h.view(p))).toMatchObject({ state: "failed", end: { reason: "verifier_unreachable" } });
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(h.dialed).toHaveLength(1);
    expect(h.dialed[0]!.destroyed).toBe(false);
    // The injected dial finally resolves: its socket is closed at once and nothing is forwarded on it.
    late.open();
    await until(() => h.dialed[0]!.destroyed);
    await until(() => h.verifier.closed === 1);
    expect(h.verifier.bytes).toBe(0);
    expect(h.attached).toEqual([]);
    expect(viewOf(await h.view(p))).toMatchObject({ state: "failed", end: { reason: "verifier_unreachable" } });
  });
});

describe("F-5 (as amended): bytes retained per direction with a blocked destination", () => {
  const teardown: (() => void)[] = [];
  afterEach(() => {
    for (const step of teardown.splice(0)) step();
  });

  /** A loopback listener and its next accepted socket. */
  async function listener(options: net.ServerOpts): Promise<{ port: number; accepted: Promise<net.Socket> }> {
    const server = net.createServer(options);
    const accepted = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    teardown.push(() => server.close());
    return { port: (server.address() as AddressInfo).port, accepted };
  }

  for (const direction of ["toVerifier", "fromVerifier"] as const) {
    it(`${direction}: one large TCP write against a peer that does not read — the front retains a bounded amount, the backlog stays with the sender, and every byte arrives once the peer reads`, async () => {
      // The client leg as the witness listener accepts it (its mark, half-open allowed, not read until relayed);
      // the Verifier leg as the gateway's own dial makes it.
      const clientSide = await listener({ highWaterMark: SESSION_SOCKET_HIGH_WATER_MARK, allowHalfOpen: true, pauseOnConnect: true });
      const verifierSide = await listener({ pauseOnConnect: true });
      const requester = net.connect({ host: "127.0.0.1", port: clientSide.port });
      const clientLeg = await clientSide.accepted;
      const verifierLeg = await dialVerifierSocket(`127.0.0.1:${verifierSide.port}`, 2_000);
      const verifierPeer = await verifierSide.accepted;
      const sockets = [requester, clientLeg, verifierLeg, verifierPeer];
      for (const socket of sockets) socket.on("error", () => undefined);
      teardown.push(() => sockets.forEach((socket) => socket.destroy()));
      requester.pause();

      let ended: string | undefined;
      const handle = relaySession(clientLeg, verifierLeg, { sessionBy: Date.now() + 600_000, now: Date.now, onEnd: (reason) => (ended = reason) });
      const [sender, blockedPeer, destinationLeg] = direction === "toVerifier" ? [requester, verifierPeer, verifierLeg] : [verifierPeer, requester, clientLeg];

      // Just under the 8 MiB each-way ceiling, in ONE write.
      const total = 7 * 1024 * 1024 + 12_345;
      const payload = Buffer.alloc(total);
      for (let index = 0; index < total; index += 1) payload[index] = (index * 31 + (index >> 8)) % 251;
      sender.write(payload);

      // Sample what the front retains on every loop turn. Barrier for "blocked": the front's destination leg holds a
      // write the kernel does not take, and nothing has moved for 500 consecutive turns.
      let peak = 0;
      let unchanged = 0;
      let last = "";
      const deadline = Date.now() + 60_000;
      while (unchanged < 500) {
        if (Date.now() > deadline) throw new Error("the destination never blocked: the kernel took the whole stream, so this run measured nothing");
        await turns(1);
        const retained = handle.retained()[direction];
        peak = Math.max(peak, retained);
        const state = `${retained}/${sender.writableLength}/${destinationLeg.writableLength}`;
        unchanged = destinationLeg.writableLength > 0 && state === last ? unchanged + 1 : 0;
        last = state;
      }
      expect(ended).toBeUndefined();
      // Retained while blocked: the chunk in flight plus the paused source's buffer. Never more than one socket read
      // in flight, the mark minus one, and one more read — and inside F-5's amended bound.
      const blockedNow = handle.retained()[direction];
      expect(blockedNow).toBeGreaterThan(0);
      expect(peak).toBeGreaterThanOrEqual(blockedNow);
      expect(peak).toBeLessThanOrEqual(64 * 1024 + (SESSION_SOCKET_HIGH_WATER_MARK - 1) + 64 * 1024);
      expect(peak).toBeLessThanOrEqual(MAX_SESSION_RETAINED_BYTES);
      // The backlog did not move into the front, counted on the sockets themselves rather than by the relay's own
      // figure. What the front's source leg has read, minus the bytes of the destination leg's completed writes
      // (`bytesWritten - writableLength`; a write still outstanding counts whole in `writableLength`, even if the kernel
      // has accepted part of it), is what the front holds: exactly what it reports. Everything else is outside it.
      const sourceLeg = direction === "toVerifier" ? clientLeg : verifierLeg;
      const completedWrites = destinationLeg.bytesWritten - destinationLeg.writableLength;
      expect(sourceLeg.bytesRead - completedWrites).toBe(blockedNow);
      // Megabytes have not entered the front at all. Whether they are still in the sender's own write queue or in the
      // kernel's buffers between the sender and the front depends on the kernel's buffer autotuning (on macOS loopback
      // it sometimes takes the whole write, leaving `sender.writableLength` at 0), so the count is what the front has
      // not read, not where the rest happens to wait.
      expect(total - sourceLeg.bytesRead).toBeGreaterThan(1024 * 1024);
      // The other direction retains nothing.
      expect(handle.retained()[direction === "toVerifier" ? "fromVerifier" : "toVerifier"]).toBe(0);

      // The peer starts reading: everything arrives, unchanged, and the front holds nothing afterwards.
      const received: Buffer[] = [];
      let receivedBytes = 0;
      blockedPeer.on("data", (chunk: Buffer) => {
        received.push(chunk);
        receivedBytes += chunk.length;
        peak = Math.max(peak, handle.retained()[direction]);
      });
      blockedPeer.resume();
      await until(() => receivedBytes === total, 60_000, "the whole stream");
      expect(Buffer.concat(received).equals(payload)).toBe(true);
      expect(peak).toBeLessThanOrEqual(MAX_SESSION_RETAINED_BYTES);
      await until(() => handle.retained()[direction] === 0);
      expect(ended).toBeUndefined();
      measuredPeaks[direction] = peak;
    });
  }

  it("a direction found retaining more than the bound ends the session instead of growing", async () => {
    const { PassThrough } = await import("node:stream");
    // A source that delivers one chunk larger than the bound (no real socket read does; the rule is enforced anyway).
    const client = new PassThrough({ highWaterMark: 1024 * 1024 });
    const verifier = new PassThrough();
    const forwarded: Buffer[] = [];
    verifier.on("data", (chunk: Buffer) => forwarded.push(chunk));
    let ended: { reason: string; bytes: { toVerifier: number; fromVerifier: number } } | undefined;
    client.pause();
    client.write(Buffer.alloc(MAX_SESSION_RETAINED_BYTES + 1, 1));
    relaySession(client, verifier, { sessionBy: Date.now() + 600_000, now: Date.now, onEnd: (reason, bytes) => (ended = { reason, bytes }) });
    await until(() => ended !== undefined);
    expect(ended).toEqual({ reason: "internal_error", bytes: { toVerifier: 0, fromVerifier: 0 } });
    expect(client.destroyed).toBe(true);
    expect(verifier.destroyed).toBe(true);
    expect(Buffer.concat(forwarded).length).toBe(0);
  });
});

/** Filled by the measurement above; printed once so that the run's own figure is on record. */
const measuredPeaks: Record<string, number> = {};
afterAll(() => {
  if (Object.keys(measuredPeaks).length > 0) process.stderr.write(`retained peak per direction (bytes): ${JSON.stringify(measuredPeaks)}\n`);
});

/**
 * RT-29: storage failures of the session store, row by row of requester-executor design 4.3's table — with injected
 * write failures (`fsHooks`, the store's publication seam) in this process, and with REAL KILLS (SIGKILL) of a
 * gateway process paused at each step of a publication. Each case asserts the stated answer, that the sockets are
 * destroyed and the capacity is back even when the write failed, the state after a restart, and the Verifier's
 * accepts as its double counted them.
 */
import { chmodSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { parseVerifierSessionView, readSessionAnswer, type SessionAnswer, type VerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import type { Answer, AttachSessionResult } from "../../witness/src/gateway.js";
import { SESSION_RECORD_VERSION, SessionStore, type SessionRecord } from "../../witness/src/session-store.js";
import { recordKey } from "../../witness/src/store.js";
import { FrontHarness, frontHarness, HOST, newAccount, startDaemon, turns, until, type Daemon, type DaemonConfig, type PausePoint, type RawResponse } from "./front-harness.js";
import { ORIGIN, type Purchase } from "./harness.js";

// Generous outer limits: every wait below is a barrier on an observed state, never a guess at a duration.
vi.setConfig({ testTimeout: 180_000 });

const NONCE = "b".repeat(32);
const originalFsyncDir = fsHooks.fsyncDir;
const originalWrite = fsHooks.write;
const open: FrontHarness[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
  fsHooks.fsyncDir = originalFsyncDir;
  fsHooks.write = originalWrite;
  for (const daemon of daemons.splice(0)) await daemon.kill();
  for (const h of open.splice(0)) await h.cleanup();
});

async function setup(): Promise<FrontHarness> {
  const h = await frontHarness();
  open.push(h);
  return h;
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

/** R's own reading of a JSON answer (design 3.6). */
function read(response: RawResponse | undefined, p: Purchase): SessionAnswer & { status: number } {
  if (response === undefined) throw new Error("no response");
  const rawHeaders: string[] = [];
  for (const line of response.head.split("\r\n").slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) rawHeaders.push(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  return { status: response.status, ...readSessionAnswer(response.status, response.headers, rawHeaders, response.after(), { paymentId: p.paymentId, nonce: NONCE, finalOrderSha256: p.finalOrderSha256, witnessOrigin: ORIGIN }) };
}

/** The directory fsync of the session store fails from its `from`-th call on (the rename has happened by then). */
function failSessionDirSync(h: FrontHarness, from = 1): void {
  let calls = 0;
  fsHooks.fsyncDir = (dir: string) => {
    if (dir === h.sessions.sessionsDir) {
      calls += 1;
      if (calls >= from) throw new Error("EIO");
    }
    originalFsyncDir(dir);
  };
}

/** The publication of a record in `state` fails before its rename (the temp file is written; the rename throws). */
function failBeforeRename(h: FrontHarness, states: readonly SessionRecord["state"][]): void {
  h.sessions.crashAt = (point, record) => {
    if (point === "record_tmp_written" && states.includes(record.state)) throw new Error("EIO");
  };
}

async function expectAccepts(h: FrontHarness, count: number): Promise<void> {
  await until(() => h.verifier.accepts >= count, 20_000, "the Verifier double's accept");
  await turns();
  // The dial seam records every dial synchronously: the double cannot have accepted more than was dialed.
  expect(h.dials).toHaveLength(count);
  expect(h.verifier.accepts).toBe(count);
}

/** While fatal: admission is off for everyone, and nobody is told "not found". */
async function expectFatal(h: FrontHarness, port: number, p: Purchase): Promise<void> {
  expect(h.fatals).toEqual(["store_durability_unknown"]);
  expect(h.gateway.fatal).toBe("store_durability_unknown");
  expect(h.scheduler.fenced).toBe(true);
  expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
  expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 500, answer: "error", code: "internal" });
  expect(codeOf(await h.view(p))).toEqual({ status: 500, code: "internal" });
  expect(codeOf(await h.attach(p, { ip: "198.51.100.90" }))).toEqual({ status: 503, code: "mode_off" });
  expect((await h.post(p, await h.request(p))).status).toBe(503);
  const other = h.bought({ payer: newAccount().address });
  expect(codeOf(await h.attach(other, { ip: "198.51.100.91" })).status).toBe(503);
  expect((await h.post(other, await h.request(other))).status).toBe(503);
  expect(codeOf(await h.view(other))).toEqual({ status: 500, code: "internal" });
  await h.scheduler.drain();
  expect(h.runs()).toEqual([]);
}

/** The service exits and the unit restarts into recovery: a new gateway on the same directories. */
async function restart(h: FrontHarness): Promise<Readonly<Record<string, number>>> {
  fsHooks.fsyncDir = originalFsyncDir;
  fsHooks.write = originalWrite;
  for (const session of h.attached.splice(0)) session.verifier.destroy();
  h.fatals.length = 0;
  const result = await h.build().start();
  if (!result.ok) throw new Error(result.reason);
  return result.recovered;
}

describe("RT-29: injected failures of the session store", () => {
  it("12a, before the rename (the temp write fails; the rename itself fails): 500 internal, not fatal, nothing published, no dial; the view read says 404 truthfully", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    let failing = true;
    fsHooks.write = (fd, bytes, offset, length) => {
      if (failing) throw new Error("EIO");
      return originalWrite(fd, bytes, offset, length);
    };
    const first = await h.httpAttach(port, p, { ip: "198.51.100.1" });
    failing = false;
    expect(read(first, p)).toMatchObject({ status: 500, answer: "error", code: "internal" });
    failBeforeRename(h, ["attaching"]);
    expect(codeOf(await h.attach(p, { ip: "198.51.100.2" }))).toEqual({ status: 500, code: "internal" });
    h.sessions.crashAt = undefined;

    expect(h.fatals).toEqual([]);
    expect(h.gateway.fatal).toBeUndefined();
    // Neither a record nor a temp file is left.
    expect(readdirSync(h.sessions.sessionsDir)).toEqual([]);
    expect(h.dials).toEqual([]);
    expect(h.verifier.accepts).toBe(0);
    expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 404, answer: "error", code: "session_not_found" });
    // After a restart as well: no record, no claim.
    expect(await restart(h)).toMatchObject({ sessionsInterrupted: 0, sessionsKept: 0, sessionsUnreadable: 0 });
    expect(codeOf(await h.view(p))).toEqual({ status: 404, code: "session_not_found" });
    // Nothing was claimed: the purchase's payer attaches now.
    expect((await h.attach(p, { ip: "198.51.100.3" })).ok).toBe(true);
    await expectAccepts(h, 1);
  });

  it("12a, after the rename (the directory fsync fails): fatal; the client socket is destroyed without a 101; no dial; after restart the surviving record is failed{interrupted}", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    failSessionDirSync(h);
    // No response at all: the connection just ends.
    expect(await h.httpAttach(port, p, { ip: "198.51.100.1" })).toBeUndefined();
    expect(h.dials).toEqual([]);
    expect(h.verifier.accepts).toBe(0);
    // The record is visible, its durability unknown: the view read must not call it "not found", nor serve it.
    expect(existsSync(h.recordFile(p))).toBe(true);
    await expectFatal(h, port, p);

    expect(await restart(h)).toMatchObject({ sessionsInterrupted: 1, sessionsKept: 0 });
    const view = viewOf(await h.view(p));
    expect(view).toMatchObject({ state: "failed", end: { reason: "interrupted" }, nonce: NONCE });
    expect(view.attachedAtMs).toBeUndefined();
    expect(view.bytes).toBeUndefined();
    expect(codeOf(await h.attach(p, { ip: "198.51.100.2" }))).toEqual({ status: 409, code: "session_exists" });
    expect(h.dials).toEqual([]);
    expect(h.verifier.accepts).toBe(0);
  });

  it("12a, the record did not survive the uncertain publication: after restart there is no record and no claim (nothing was dialed)", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    failSessionDirSync(h);
    expect(await h.httpAttach(port, p, { ip: "198.51.100.1" })).toBeUndefined();
    expect(h.fatals).toEqual(["store_durability_unknown"]);
    // The crash loses the directory entry.
    rmSync(h.recordFile(p));
    expect(await restart(h)).toMatchObject({ sessionsInterrupted: 0, sessionsKept: 0 });
    expect(codeOf(await h.view(p))).toEqual({ status: 404, code: "session_not_found" });
    expect(h.verifier.accepts).toBe(0);
    expect(h.dials).toEqual([]);
  });

  for (const variant of ["before the rename", "after the rename"] as const) {
    it(`after the dial, writing \`attached\` fails ${variant}: fatal; both sockets destroyed at once; no 101; one accept; recovery reads what survived`, async () => {
      const h = await setup();
      const port = await h.serve();
      const p = h.bought();
      if (variant === "before the rename") failBeforeRename(h, ["attached"]);
      else failSessionDirSync(h, 2);
      expect(await h.httpAttach(port, p, { ip: "198.51.100.1" })).toBeUndefined();
      await expectAccepts(h, 1);
      await until(() => h.verifier.closed === 1);
      expect(h.verifier.bytes).toBe(0);
      expect(h.dials).toEqual([h.verifier.address]);
      h.sessions.crashAt = undefined;
      await expectFatal(h, port, p);

      expect(await restart(h)).toMatchObject({ sessionsInterrupted: 1 });
      const view = viewOf(await h.view(p));
      expect(view).toMatchObject({ state: "failed", end: { reason: "interrupted" } });
      // Before the rename the old state (`attaching`) is what exists; after it the new one (`attached`) survived here.
      expect(view.attachedAtMs === undefined).toBe(variant === "before the rename");
      expect(view.bytes).toBeUndefined();
      expect(codeOf(await h.attach(p, { ip: "198.51.100.2" }))).toEqual({ status: 409, code: "session_exists" });
      expect(codeOf(await h.post(p, await h.request(p)))).toMatchObject({ status: 409, code: "session_exists" });
      await expectAccepts(h, 1);
      expect(h.dials).toHaveLength(1);
    });
  }

  for (const variant of ["before the rename", "after the rename"] as const) {
    it(`writing the terminal state fails ${variant}: fatal; both sockets destroyed; capacity returned; recovery keeps a surviving terminal record exactly and interrupts an attached one`, async () => {
      const h = await setup();
      const port = await h.serve();
      const p = h.bought();
      const response = (await h.httpAttach(port, p, { ip: "198.51.100.1" }))!;
      expect(response.status).toBe(101);
      response.socket.write("hello");
      await until(() => h.verifier.bytes === 5);
      h.verifier.sockets[0]!.write("ok");
      await until(() => response.after().length === 2);
      const attachedAtMs = viewOf(await h.view(p)).attachedAtMs!;
      expect(h.gateway.sessionLoad.sessions).toBe(1);
      if (variant === "before the rename") failBeforeRename(h, ["closed", "failed"]);
      else failSessionDirSync(h);
      response.socket.destroy();
      await until(() => h.fatals.length === 1);
      await until(() => h.verifier.closed === 1);
      await response.closed;
      h.sessions.crashAt = undefined;
      await expectFatal(h, port, p);

      const recovered = await restart(h);
      const view = viewOf(await h.view(p));
      if (variant === "before the rename") {
        expect(recovered).toMatchObject({ sessionsInterrupted: 1, sessionsKept: 0 });
        expect(view).toMatchObject({ state: "failed", end: { reason: "interrupted" }, attachedAtMs });
        expect(view.bytes).toBeUndefined();
        expect(view.endedAtMs).toBeGreaterThanOrEqual(attachedAtMs);
      } else {
        // The terminal record survived instead: it is complete and true, and is kept exactly as it is.
        expect(recovered).toMatchObject({ sessionsInterrupted: 0, sessionsKept: 1 });
        expect(view).toMatchObject({ state: "closed", end: { reason: "peer_closed" }, attachedAtMs, bytes: { toVerifier: 5, fromVerifier: 2 } });
      }
      expect(codeOf(await h.attach(p, { ip: "198.51.100.2" }))).toEqual({ status: 409, code: "session_exists" });
      await expectAccepts(h, 1);
    });
  }

  it("an unreadable record is never 'not found': the view read answers 500, an attach and an execution are refused 503, also after a restart; the file is kept", async () => {
    const h = await setup();
    const port = await h.serve();
    const garbage = h.bought();
    writeFileSync(h.recordFile(garbage), "{ this is not json", { mode: 0o600 });
    const impossible = h.bought();
    // Parses as JSON, breaks the contract's combinations (closed without bytes).
    writeFileSync(h.recordFile(impossible), JSON.stringify({ version: SESSION_RECORD_VERSION, paymentId: impossible.paymentId, nonce: NONCE, finalOrderSha256: impossible.finalOrderSha256, state: "closed", createdAtMs: 1_000, attachedAtMs: 2_000, endedAtMs: 3_000, end: { reason: "peer_closed" } }));
    const foreign = h.bought();
    // A valid record of ANOTHER purchase under this purchase's file name.
    writeFileSync(h.recordFile(foreign), JSON.stringify({ version: SESSION_RECORD_VERSION, paymentId: "pay-someone-else", nonce: NONCE, finalOrderSha256: foreign.finalOrderSha256, state: "attaching", createdAtMs: 1_000 }));
    const planted = [garbage, impossible, foreign];
    const before = planted.map((p) => readFileSync(h.recordFile(p)));

    const check = async (): Promise<void> => {
      let index = 0;
      for (const p of planted) {
        index += 1;
        expect(codeOf(await h.view(p))).toEqual({ status: 500, code: "internal" });
        expect(codeOf(await h.attach(p, { ip: `198.51.100.${index}` }))).toEqual({ status: 503, code: "mode_off" });
        expect((await h.post(p, await h.request(p))).status).toBe(503);
      }
      await h.scheduler.drain();
      expect(h.runs()).toEqual([]);
      expect(h.verifier.accepts).toBe(0);
      expect(h.dials).toEqual([]);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      expect(h.fatals).toEqual([]);
    };
    expect(read(await h.httpView(port, garbage), garbage)).toMatchObject({ status: 500, answer: "error", code: "internal" });
    await check();
    expect(await restart(h)).toMatchObject({ sessionsUnreadable: 3, sessionsInterrupted: 0, sessionsKept: 0 });
    await check();
    planted.forEach((p, index) => expect(readFileSync(h.recordFile(p)).equals(before[index]!)).toBe(true));
    // Other purchases are not affected.
    expect((await h.attach(h.bought(), { ip: "198.51.100.50" })).ok).toBe(true);
    await expectAccepts(h, 1);
  });

  it("session storage that cannot be looked up is not 'no claim': the view read answers 500, an execution is not admitted, an attach is refused — for a directory without access and for a directory that vanished", async () => {
    const h = await setup();
    const port = await h.serve();
    // A purchase whose session is recorded (its claim is on disk), and one that has no record at all.
    const claimed = h.bought();
    const session = await h.attach(claimed, { ip: "198.51.100.1" });
    if (!session.ok) throw new Error("attach refused");
    session.onEnd("verifier_closed", { toVerifier: 3, fromVerifier: 4 });
    const fresh = h.bought({ payer: newAccount().address });
    await expectAccepts(h, 1);
    const dir = h.sessions.sessionsDir;
    const moved = `${dir}.moved`;
    const executionFile = (p: Purchase): string => path.join(h.store.executionsDir, `${recordKey(p.paymentId)}.json`);

    const expectRefused = async (): Promise<void> => {
      let index = 10;
      for (const p of [claimed, fresh]) {
        index += 1;
        // Never "not found": that answer would be read as "no claim exists".
        expect(read(await h.httpView(port, p), p)).toMatchObject({ status: 500, answer: "error", code: "internal" });
        expect(codeOf(await h.view(p))).toEqual({ status: 500, code: "internal" });
        // M-3: without a readable session store no execution may be published for the purchase.
        expect(codeOf(await h.post(p, await h.request(p)))).toEqual({ status: 503, code: "admission_off" });
        expect(existsSync(executionFile(p))).toBe(false);
        expect(codeOf(await h.attach(p, { ip: `198.51.100.${index}` }))).toEqual({ status: 503, code: "mode_off" });
      }
      await h.scheduler.drain();
      expect(h.runs()).toEqual([]);
      expect(h.dials).toHaveLength(1);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      expect(h.fatals).toEqual([]);
    };

    // 1. The directory is there, but may not be searched or listed (permission error, not ENOENT). Root is not
    //    stopped by permissions, so this part needs an ordinary user; the next part does not.
    const ordinaryUser = typeof process.getuid === "function" && process.getuid() !== 0;
    if (ordinaryUser) {
      chmodSync(dir, 0o000);
      try {
        await expectRefused();
      } finally {
        chmodSync(dir, 0o700);
      }
    }
    // 2. The directory vanished: every lookup answers ENOENT, which is not proof that no record was written.
    renameSync(dir, moved);
    try {
      await expectRefused();
    } finally {
      renameSync(moved, dir);
    }
    // Readable again: the truth is served — the recorded claim, and an authoritative 404 for the other purchase.
    expect(viewOf(await h.view(claimed))).toMatchObject({ state: "closed", bytes: { toVerifier: 3, fromVerifier: 4 } });
    expect(codeOf(await h.post(claimed, await h.request(claimed)))).toEqual({ status: 409, code: "session_exists" });
    expect(codeOf(await h.view(fresh))).toEqual({ status: 404, code: "session_not_found" });
    expect(ordinaryUser).toBe(true);
  });

  it("execution storage that cannot be looked up is not 'no execution': an attach publishes no session claim and dials nothing, an execution is not admitted, the execution read answers its internal error", async () => {
    const h = await setup();
    const port = await h.serve();
    const p = h.bought();
    const dir = h.store.executionsDir;
    const moved = `${dir}.moved`;
    const call = (pathname: string): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: pathname, method: "GET", headers: { host: HOST, "x-router-principal": p.owner.principalId, authorization: `Bearer ${p.owner.token}`, "x-router-owner-key": p.owner.ownerKey } }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        });
        req.on("error", reject);
        req.end();
      });

    const expectRefused = async (ip: string): Promise<void> => {
      expect(codeOf(await h.attach(p, { ip }))).toEqual({ status: 503, code: "mode_off" });
      expect(readdirSync(h.sessions.sessionsDir)).toEqual([]);
      expect(codeOf(await h.post(p, await h.request(p)))).toEqual({ status: 503, code: "admission_off" });
      // The existing execution read: its internal error, never "execution not found".
      await expect(h.get(p)).rejects.toThrow();
      expect(await call(`/v1/executions/${p.paymentId}`)).toBe(500);
      await h.scheduler.drain();
      expect(h.runs()).toEqual([]);
      expect(h.dials).toEqual([]);
      expect(h.verifier.accepts).toBe(0);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
      expect(h.fatals).toEqual([]);
    };

    const ordinaryUser = typeof process.getuid === "function" && process.getuid() !== 0;
    if (ordinaryUser) {
      chmodSync(dir, 0o000);
      try {
        await expectRefused("198.51.100.1");
      } finally {
        chmodSync(dir, 0o700);
      }
    }
    renameSync(dir, moved);
    try {
      await expectRefused("198.51.100.2");
    } finally {
      renameSync(moved, dir);
    }
    // Readable again: no record exists, truthfully, and the purchase can be taken once.
    expect(codeOf(await h.get(p))).toEqual({ status: 404, code: "execution_not_found" });
    expect((await h.attach(p, { ip: "198.51.100.3" })).ok).toBe(true);
    await expectAccepts(h, 1);
    expect(ordinaryUser).toBe(true);
  });

  it("a simultaneous POST /v1/executions and attach, the first publication's durability unknown: neither a second claim nor a start", async () => {
    for (const attachFirst of [true, false]) {
      const h = await setup();
      const p = h.bought();
      const header = await h.sessionHeader(p);
      const body = await h.request(p);
      // Whichever of the two publishes first fails after its rename.
      fsHooks.fsyncDir = (dir: string) => {
        if (dir === h.sessions.sessionsDir || dir === h.store.executionsDir) throw new Error("EIO");
        originalFsyncDir(dir);
      };
      let attaching: Promise<AttachSessionResult>;
      let posting: Promise<Answer>;
      if (attachFirst) {
        attaching = h.attach(p, { header });
        posting = h.post(p, body);
      } else {
        posting = h.post(p, body);
        attaching = h.attach(p, { header });
      }
      const [attached, posted] = await Promise.all([attaching, posting]);
      await h.scheduler.drain();
      await turns();
      expect(h.fatals).toEqual(["store_durability_unknown"]);
      expect(attached.ok).toBe(false);
      expect([500, 503]).toContain(codeOf(attached).status);
      expect(posted.status).toBe(503);
      // Exactly one record is visible (the first publisher's); the other party published nothing and started nothing.
      const sessionRecord = existsSync(h.recordFile(p));
      const executionRecord = existsSync(path.join(h.store.executionsDir, `${recordKey(p.paymentId)}.json`));
      expect(sessionRecord !== executionRecord).toBe(true);
      expect(h.verifier.accepts).toBe(0);
      expect(h.dials).toEqual([]);
      expect(h.runs()).toEqual([]);
      expect(h.gateway.sessionLoad).toEqual({ pending: 0, sessions: 0 });
    }
  });

  it("a simultaneous POST /v1/executions and attach, the first publication failing before its rename: the other one takes the purchase, once", async () => {
    for (const attachFirst of [true, false]) {
      const h = await setup();
      const p = h.bought();
      const header = await h.sessionHeader(p);
      const body = await h.request(p);
      let failures = 1;
      fsHooks.write = (fd, bytes, offset, length) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("EIO");
        }
        return originalWrite(fd, bytes, offset, length);
      };
      let attaching: Promise<AttachSessionResult>;
      let posting: Promise<Answer>;
      if (attachFirst) {
        attaching = h.attach(p, { header });
        posting = h.post(p, body);
      } else {
        posting = h.post(p, body);
        attaching = h.attach(p, { header });
      }
      const [attached, posted] = await Promise.allSettled([attaching, posting]);
      await h.scheduler.drain();
      // Every dial is recorded synchronously by the seam; the double's accept of it is awaited.
      await until(() => h.verifier.accepts === h.dials.length);
      expect(h.fatals).toEqual([]);
      const sessionWon = attached.status === "fulfilled" && attached.value.ok;
      const executionWon = posted.status === "fulfilled" && posted.value.status === 202;
      expect(sessionWon !== executionWon).toBe(true);
      expect(h.verifier.accepts).toBe(sessionWon ? 1 : 0);
      expect(h.runs("executor-session")).toHaveLength(executionWon ? 1 : 0);
      expect(existsSync(h.recordFile(p))).toBe(sessionWon);
      expect(h.store.read(p.paymentId) !== undefined).toBe(executionWon);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Real kills of the gateway process
// ---------------------------------------------------------------------------------------------------------------

interface KillCase {
  readonly name: string;
  readonly point: PausePoint;
  /** Which publication of the session's record: 1 `attaching` (the claim), 2 `attached`, 3 the terminal state. */
  readonly write: 1 | 2 | 3;
  readonly accepts: 0 | 1;
  readonly after: "no_record" | "interrupted_unattached" | "interrupted_attached" | "terminal_kept";
}

const KILLS: readonly KillCase[] = [
  { name: "12a, before the rename", point: "record_tmp_written", write: 1, accepts: 0, after: "no_record" },
  { name: "12a, between the rename and the directory fsync", point: "record_renamed", write: 1, accepts: 0, after: "interrupted_unattached" },
  { name: "after the dial, before `attached` is renamed into place", point: "record_tmp_written", write: 2, accepts: 1, after: "interrupted_unattached" },
  { name: "after the dial, `attached` renamed but its directory not synced", point: "record_renamed", write: 2, accepts: 1, after: "interrupted_attached" },
  { name: "during the terminal write, before its rename", point: "record_tmp_written", write: 3, accepts: 1, after: "interrupted_attached" },
  { name: "during the terminal write, after its rename", point: "record_renamed", write: 3, accepts: 1, after: "terminal_kept" },
];

describe("RT-29: the gateway process killed at each point of a session-record publication", () => {
  for (const kill of KILLS) {
    it(`SIGKILL ${kill.name}: ${kill.accepts} accept(s); after restart ${kill.after}`, { timeout: 90_000 }, async () => {
      const h = new FrontHarness();
      open.push(h);
      await h.verifier.start();
      h.sessions = new SessionStore(h.dataDir);
      const p = h.bought();
      const entry = h.facts.purchases.get(p.paymentId)!;
      const config: DaemonConfig = { dataDir: h.dataDir, runDir: h.runDir, controlFile: h.controlFile, stateDir: path.join(h.root, "daemon"), purchases: [{ facts: entry.facts, owner: entry.owner }] };

      const first = await startDaemon({ ...config, pause: { point: kill.point, write: kill.write } });
      daemons.push(first);
      const attaching = h.httpAttach(first.port, p);
      let attachedAtMs: number | undefined;
      if (kill.write === 3) {
        const response = (await attaching)!;
        expect(response.status).toBe(101);
        response.socket.write("hello");
        await until(() => h.verifier.bytes === 5);
        const view = read(await h.httpView(first.port, p), p);
        if (view.answer !== "view") throw new Error("no view");
        attachedAtMs = view.view.attachedAtMs;
        // The client leaves: the front ends the session and starts writing its terminal record.
        response.socket.destroy();
      }
      await first.paused();
      // The gateway is stopped dead at its pause point. An accept it caused is awaited; that it caused no other is
      // checked once the process is gone (it can connect nothing any more) and the double has had its loop turns.
      await until(() => h.verifier.accepts >= kill.accepts);
      await first.kill();
      await turns();
      expect(h.verifier.accepts).toBe(kill.accepts);
      // Nothing answered the attach that was in flight: no 101 for a claim that was not completed.
      if (kill.write !== 3) expect(await attaching).toBeUndefined();
      if (kill.accepts === 1) await until(() => h.verifier.closed === 1);
      const onDisk = readdirSync(h.sessions.sessionsDir);
      expect(onDisk.some((name) => name.endsWith(".tmp"))).toBe(kill.point === "record_tmp_written");

      const second = await startDaemon(config);
      daemons.push(second);
      expect(second.pid).not.toBe(first.pid);
      expect(readdirSync(h.sessions.sessionsDir).some((name) => name.endsWith(".tmp"))).toBe(false);
      const answer = read(await h.httpView(second.port, p), p);
      if (kill.after === "no_record") {
        expect(second.recovered).toMatchObject({ sessionTemps: 1, sessionsInterrupted: 0, sessionsKept: 0, sessionsUnreadable: 0 });
        expect(answer).toMatchObject({ status: 404, answer: "error", code: "session_not_found" });
        // Truthful: nothing was connected, so the purchase can still be attached, once.
        const response = (await h.httpAttach(second.port, p))!;
        expect(response.status).toBe(101);
        await until(() => h.verifier.accepts === 1);
      } else {
        expect(answer).toMatchObject({ status: 200, answer: "view" });
        if (answer.answer !== "view") throw new Error("no view");
        const view = answer.view;
        if (kill.after === "terminal_kept") {
          expect(second.recovered).toMatchObject({ sessionsInterrupted: 0, sessionsKept: 1 });
          expect(view).toMatchObject({ state: "closed", end: { reason: "peer_closed" }, bytes: { toVerifier: 5, fromVerifier: 0 }, attachedAtMs });
        } else {
          expect(second.recovered).toMatchObject({ sessionsInterrupted: 1, sessionsKept: 0 });
          expect(view).toMatchObject({ state: "failed", end: { reason: "interrupted" } });
          expect(view.bytes).toBeUndefined();
          expect(view.attachedAtMs !== undefined).toBe(kill.after === "interrupted_attached");
          if (attachedAtMs !== undefined) expect(view.attachedAtMs).toBe(attachedAtMs);
        }
        // The claim is kept: a new attach is refused and connects nothing.
        expect(read(await h.httpAttach(second.port, p, { nonce: "c".repeat(32) }), p)).toMatchObject({ status: 409, answer: "error", code: "session_exists" });
        // The second gateway is stopped as well: whatever it connected has reached the double by now.
        await second.kill();
        await turns();
        expect(h.verifier.accepts).toBe(kill.accepts);
      }
    });
  }
});

/**
 * The per-payer and per-grantee-key limits of the worker-executor mode (task WS0): the counter unit part of WET-5.
 * Each row of design 5.4 that is charged after authentication, by its published number; where each is charged and
 * released; that a refusal or a failed publication leaves no charge behind; that memory is bounded.
 *
 * The clock is injected (`t`); nothing here waits.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { GRANT_VERSION, grantErrorBody, MAX_GRANT_AHEAD_MS } from "../../packages/protocol/src/execution-grant.js";
import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { MAX_RETRY_AFTER_MS } from "../../packages/protocol/src/verifier-session.js";
import { toChecksumAddress } from "../../packages/protocol/src/witness.js";
import { GRANT_LIMITS_V1, GRANT_RATE_WINDOW_MS, GrantLimits, MAX_TRACKED_KEYS, type GrantLimitValues } from "../../witness/src/grant-limits.js";
import { grantRegistrationOf, GrantStore } from "../../witness/src/grant-store.js";
import { PublishUncertain } from "../../witness/src/store.js";

const T0 = 1_800_000_000_000;
const WINDOW = GRANT_RATE_WINDOW_MS;
let t = T0;
const now = (): number => t;

const originalWrite = fsHooks.write;
const originalFsyncDir = fsHooks.fsyncDir;
const dirs: string[] = [];
afterEach(() => {
  t = T0;
  fsHooks.write = originalWrite;
  fsHooks.fsyncDir = originalFsyncDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const address = (n: number): string => toChecksumAddress(`0x${n.toString(16).padStart(40, "0")}`);
const payer = (n: number): string => address(0x1000_0000 + n);
const key = (n: number): string => address(0x2000_0000 + n);
let serial = 0;
/** A fresh open registration lapsing `aheadMs` from now. */
const reg = (aheadMs = MAX_GRANT_AHEAD_MS, paymentId = `pay_${(serial += 1)}`): { paymentId: string; expiresAtMs: number } => ({ paymentId, expiresAtMs: t + aheadMs });

const EMPTY = { openRegistrations: 0, granteeSessions: 0, trackedKeys: 0 };
/** Limits far above anything a test reaches, so that one row can be exercised alone. */
const WIDE: GrantLimitValues = { registrationsPerMinute: { perPayer: 1000, perGranteeKey: 1000 }, openRegistrations: { perPayer: 1000, perGranteeKey: 1000 }, attachesPerMinute: { perGranteeKey: 1000 }, concurrent: { perGranteeKey: 1000 } };
const withValues = (change: (values: GrantLimitValues) => void): GrantLimitValues => {
  const values = structuredClone(WIDE);
  change(values);
  return values;
};

describe("published = enforced [WET-5, WF-5]", () => {
  it("the S1 values are design 5.4's, frozen, and are what an instance publishes", () => {
    expect(GRANT_LIMITS_V1).toEqual({ registrationsPerMinute: { perPayer: 6, perGranteeKey: 6 }, openRegistrations: { perPayer: 2, perGranteeKey: 2 }, attachesPerMinute: { perGranteeKey: 6 }, concurrent: { perGranteeKey: 1 } });
    expect(GRANT_RATE_WINDOW_MS).toBe(60_000);
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const published = limits.published();
    expect(published).toEqual(GRANT_LIMITS_V1);
    expect(limits.published()).toBe(published);
    for (const part of [published, published.registrationsPerMinute, published.openRegistrations, published.attachesPerMinute, published.concurrent]) expect(Object.isFrozen(part)).toBe(true);
    expect(() => ((published.concurrent as { perGranteeKey: number }).perGranteeKey = 99)).toThrow();
  });

  it("an instance keeps its own copy: changing the object it was given changes neither what it publishes nor what it enforces", () => {
    const given = structuredClone(WIDE);
    given.concurrent.perGranteeKey = 2;
    const limits = new GrantLimits(given, now);
    given.concurrent.perGranteeKey = 50;
    expect(limits.published().concurrent.perGranteeKey).toBe(2);
    expect([limits.takeGranteeSession(key(1)), limits.takeGranteeSession(key(1)), limits.takeGranteeSession(key(1))]).toEqual([true, true, false]);
  });

  // Each row, alone, by the number `published()` returns: exactly that many are admitted, and the next is refused.
  const sets: [string, GrantLimitValues][] = [
    ["the S1 values", GRANT_LIMITS_V1],
    ["other values", { registrationsPerMinute: { perPayer: 3, perGranteeKey: 4 }, openRegistrations: { perPayer: 5, perGranteeKey: 3 }, attachesPerMinute: { perGranteeKey: 2 }, concurrent: { perGranteeKey: 3 } }],
  ];
  for (const [name, values] of sets) {
    it(`${name}: registrations per minute per payer`, () => {
      const limits = new GrantLimits(values, now);
      const n = limits.published().registrationsPerMinute.perPayer;
      for (let i = 0; i < n; i += 1) {
        const r = reg();
        // Each to another grantee key, and claimed at once: only the payer's rate accumulates.
        expect(limits.chargeRegistration(payer(1), key(i), r)).toEqual({ ok: true });
        expect(limits.closeRegistration(payer(1), key(i), r.paymentId)).toBe(true);
      }
      expect(limits.chargeRegistration(payer(1), key(99), reg())).toEqual({ ok: false, retryAfterMs: WINDOW });
      expect(limits.chargeRegistration(payer(2), key(99), reg())).toEqual({ ok: true });
    });

    it(`${name}: registrations per minute per grantee key, spent by several payers`, () => {
      const limits = new GrantLimits(values, now);
      const n = limits.published().registrationsPerMinute.perGranteeKey;
      for (let i = 0; i < n; i += 1) {
        const r = reg();
        expect(limits.chargeRegistration(payer(i), key(1), r)).toEqual({ ok: true });
        expect(limits.closeRegistration(payer(i), key(1), r.paymentId)).toBe(true);
      }
      expect(limits.chargeRegistration(payer(99), key(1), reg())).toEqual({ ok: false, retryAfterMs: WINDOW });
      expect(limits.chargeRegistration(payer(99), key(2), reg())).toEqual({ ok: true });
    });

    it(`${name}: open registrations per payer`, () => {
      const limits = new GrantLimits(withValues((v) => (v.openRegistrations.perPayer = values.openRegistrations.perPayer)), now);
      const n = limits.published().openRegistrations.perPayer;
      expect(n).toBe(values.openRegistrations.perPayer);
      for (let i = 0; i < n; i += 1) expect(limits.chargeRegistration(payer(1), key(i), reg(50_000))).toEqual({ ok: true });
      expect(limits.chargeRegistration(payer(1), key(99), reg())).toEqual({ ok: false, retryAfterMs: 50_000 });
      expect(limits.chargeRegistration(payer(2), key(99), reg())).toEqual({ ok: true });
      expect(limits.load().openRegistrations).toBe(n + 1);
    });

    it(`${name}: open registrations per grantee key, held by several payers`, () => {
      const limits = new GrantLimits(withValues((v) => (v.openRegistrations.perGranteeKey = values.openRegistrations.perGranteeKey)), now);
      const n = limits.published().openRegistrations.perGranteeKey;
      for (let i = 0; i < n; i += 1) expect(limits.chargeRegistration(payer(i), key(1), reg(40_000))).toEqual({ ok: true });
      expect(limits.chargeRegistration(payer(99), key(1), reg())).toEqual({ ok: false, retryAfterMs: 40_000 });
      expect(limits.chargeRegistration(payer(99), key(2), reg())).toEqual({ ok: true });
    });

    it(`${name}: grantee attaches per minute per grantee key`, () => {
      const limits = new GrantLimits(values, now);
      const n = limits.published().attachesPerMinute.perGranteeKey;
      for (let i = 0; i < n; i += 1) expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
      expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: WINDOW });
      expect(limits.chargeAttach(key(2))).toEqual({ ok: true });
    });

    it(`${name}: concurrent sessions per grantee key`, () => {
      const limits = new GrantLimits(values, now);
      const n = limits.published().concurrent.perGranteeKey;
      for (let i = 0; i < n; i += 1) expect(limits.takeGranteeSession(key(1))).toBe(true);
      expect(limits.takeGranteeSession(key(1))).toBe(false);
      expect(limits.takeGranteeSession(key(2))).toBe(true);
      expect(limits.load().granteeSessions).toBe(n + 1);
    });
  }

  it("refuses values that are not positive integers, or not exactly the published shape", () => {
    const bad: ((v: Record<string, Record<string, unknown>>) => void)[] = [
      (v) => (v["concurrent"]!["perGranteeKey"] = 0),
      (v) => (v["concurrent"]!["perGranteeKey"] = -1),
      (v) => (v["attachesPerMinute"]!["perGranteeKey"] = 1.5),
      (v) => (v["registrationsPerMinute"]!["perPayer"] = "6"),
      (v) => (v["openRegistrations"]!["perPayer"] = Infinity),
      (v) => delete v["openRegistrations"]!["perGranteeKey"],
      (v) => (v["openRegistrations"]!["perAddress"] = 2),
      (v) => delete v["concurrent"],
      (v) => (v["extra"] = {}),
    ];
    for (const change of bad) {
      const values = structuredClone(GRANT_LIMITS_V1) as unknown as Record<string, Record<string, unknown>>;
      change(values);
      expect(() => new GrantLimits(values as unknown as GrantLimitValues, now)).toThrow("grant limit values invalid");
    }
    expect(() => new GrantLimits(GRANT_LIMITS_V1, now, { maxTrackedKeys: 0 })).toThrow("grant limit values invalid");
  });
});

describe("registrations: rate windows [WET-5]", () => {
  it("a hit counts for 60 s exactly, and the wait is the time until the oldest one leaves", () => {
    const limits = new GrantLimits(withValues((v) => (v.registrationsPerMinute.perPayer = 3)), now);
    const at = [0, 10_000, 25_000];
    for (const offset of at) {
      t = T0 + offset;
      expect(limits.chargeRegistration(payer(1), key(offset), reg())).toEqual({ ok: true });
    }
    t = T0 + 30_000;
    expect(limits.chargeRegistration(payer(1), key(7), reg())).toEqual({ ok: false, retryAfterMs: 30_000 });
    t = T0 + WINDOW - 1;
    expect(limits.chargeRegistration(payer(1), key(7), reg())).toEqual({ ok: false, retryAfterMs: 1 });
    // At T0 + 60 s the first hit has left; the second leaves at T0 + 70 s.
    t = T0 + WINDOW;
    expect(limits.chargeRegistration(payer(1), key(7), reg())).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(8), reg())).toEqual({ ok: false, retryAfterMs: 10_000 });
    t = T0 + WINDOW + 10_000;
    expect(limits.chargeRegistration(payer(1), key(8), reg())).toEqual({ ok: true });
  });

  it("a claim releases the open registration, never the rate: six registered and claimed, the seventh waits for the window", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    for (let i = 0; i < 6; i += 1) {
      t = T0 + i * 1_000;
      const r = reg();
      expect(limits.chargeRegistration(payer(1), key(1), r)).toEqual({ ok: true });
      limits.closeRegistration(payer(1), key(1), r.paymentId);
    }
    expect(limits.load().openRegistrations).toBe(0);
    expect(limits.chargeRegistration(payer(1), key(1), reg())).toEqual({ ok: false, retryAfterMs: WINDOW - 5_000 });
    // Both the payer's and the key's window are full; each alone refuses.
    expect(limits.chargeRegistration(payer(1), key(2), reg()).ok).toBe(false);
    expect(limits.chargeRegistration(payer(2), key(1), reg()).ok).toBe(false);
    expect(limits.chargeRegistration(payer(2), key(2), reg()).ok).toBe(true);
  });

  it("addresses are one key whatever their case", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const p = payer(1);
    const g = key(1);
    const a = reg();
    expect(limits.chargeRegistration(p, g, a)).toEqual({ ok: true });
    expect(limits.chargeRegistration(p.toLowerCase(), g.toLowerCase(), reg())).toEqual({ ok: true });
    expect(limits.chargeRegistration(`0x${p.slice(2).toUpperCase()}`, key(2), reg()).ok).toBe(false);
    expect(limits.chargeRegistration(payer(2), `0x${g.slice(2).toUpperCase()}`, reg()).ok).toBe(false);
    expect(limits.closeRegistration(p.toLowerCase(), g.toLowerCase(), a.paymentId)).toBe(true);
    expect(limits.takeGranteeSession(g)).toBe(true);
    expect(limits.takeGranteeSession(g.toLowerCase())).toBe(false);
    limits.releaseGranteeSession(g.toLowerCase());
    expect(limits.takeGranteeSession(g)).toBe(true);
  });
});

describe("open registrations: released at the claim and at the grant's expiry [WET-5, WF-5]", () => {
  it("released at the claim, by any path: the place is free at once", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const a = reg();
    const b = reg();
    expect(limits.chargeRegistration(payer(1), key(1), a)).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), b)).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), reg()).ok).toBe(false);
    expect(limits.closeRegistration(payer(1), key(1), a.paymentId)).toBe(true);
    expect(limits.load().openRegistrations).toBe(1);
    expect(limits.chargeRegistration(payer(1), key(1), reg())).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), reg()).ok).toBe(false);
  });

  it("released at the grant's expiry by the clock, without any call — at the expiry, not a millisecond before", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    expect(limits.chargeRegistration(payer(1), key(1), reg(20_000))).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), reg(35_000))).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(2), reg())).toEqual({ ok: false, retryAfterMs: 20_000 });
    t = T0 + 19_999;
    expect(limits.load().openRegistrations).toBe(2);
    expect(limits.chargeRegistration(payer(1), key(2), reg())).toEqual({ ok: false, retryAfterMs: 1 });
    t = T0 + 20_000;
    expect(limits.load().openRegistrations).toBe(1);
    expect(limits.chargeRegistration(payer(1), key(2), reg(10_000))).toEqual({ ok: true });
    // Open again at two (expiring at +30 s and +35 s): the wait is to the first of them.
    expect(limits.chargeRegistration(payer(1), key(3), reg())).toEqual({ ok: false, retryAfterMs: 10_000 });
    t = T0 + 35_000;
    expect(limits.load().openRegistrations).toBe(0);
  });

  it("a registration never claimed and never closed does not stay open: nothing is held once every grant has lapsed", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    for (let i = 0; i < 50; i += 1) expect(limits.chargeRegistration(payer(i), key(i), reg())).toEqual({ ok: true });
    expect(limits.load().openRegistrations).toBe(50);
    t = T0 + MAX_GRANT_AHEAD_MS - 1;
    expect(limits.load().openRegistrations).toBe(50);
    t = T0 + MAX_GRANT_AHEAD_MS;
    expect(limits.load()).toEqual(EMPTY);
  });

  it("closing is by payment id and idempotent: a second close, or a close after the expiry, never releases another registration", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const a = reg(10_000);
    const b = reg(60_000);
    limits.chargeRegistration(payer(1), key(1), a);
    limits.chargeRegistration(payer(1), key(1), b);
    expect(limits.closeRegistration(payer(1), key(1), a.paymentId)).toBe(true);
    expect(limits.closeRegistration(payer(1), key(1), a.paymentId)).toBe(false);
    expect(limits.load().openRegistrations).toBe(1);
    const c = reg(5_000);
    expect(limits.chargeRegistration(payer(1), key(1), c)).toEqual({ ok: true });
    t = T0 + 5_000;
    // `c` lapsed by the clock; the close that arrives for it afterwards (the caller's own expiry handling) frees nothing.
    expect(limits.closeRegistration(payer(1), key(1), c.paymentId)).toBe(false);
    expect(limits.closeRegistration(payer(1), key(1), "pay_unknown")).toBe(false);
    expect(limits.load().openRegistrations).toBe(1);
    expect(limits.chargeRegistration(payer(1), key(1), reg())).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), reg()).ok).toBe(false);
    // A close that names the payment with another payer or grantee releases nothing.
    expect(limits.closeRegistration(payer(2), key(1), b.paymentId)).toBe(false);
    expect(limits.closeRegistration(payer(1), key(2), b.paymentId)).toBe(false);
    expect(limits.load().openRegistrations).toBe(2);
    expect(limits.closeRegistration(payer(1), key(1), b.paymentId)).toBe(true);
  });

  it("the wait of an open-registration refusal is a wire value: at most 60,000 ms even when the grant lapses later", () => {
    const limits = new GrantLimits(withValues((v) => (v.openRegistrations.perPayer = 1)), now);
    expect(limits.chargeRegistration(payer(1), key(1), reg(MAX_GRANT_AHEAD_MS))).toEqual({ ok: true });
    const refused = limits.chargeRegistration(payer(1), key(2), reg());
    expect(refused).toEqual({ ok: false, retryAfterMs: MAX_RETRY_AFTER_MS });
    if (!refused.ok) expect(() => grantErrorBody("rate_limited", { retryAfterMs: refused.retryAfterMs })).not.toThrow();
    // It is a hint: after it, the registration is still open and the answer is another, shorter wait.
    t = T0 + MAX_RETRY_AFTER_MS;
    expect(limits.chargeRegistration(payer(1), key(2), reg())).toEqual({ ok: false, retryAfterMs: MAX_GRANT_AHEAD_MS - MAX_RETRY_AFTER_MS });
  });

  it("an expiry at or before the clock holds no place; an expiry beyond the grant bound is refused outright", () => {
    const limits = new GrantLimits(withValues((v) => (v.openRegistrations.perPayer = 1)), now);
    expect(limits.chargeRegistration(payer(1), key(1), reg(0))).toEqual({ ok: true });
    expect(limits.load().openRegistrations).toBe(0);
    expect(limits.chargeRegistration(payer(1), key(1), reg(-5))).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), reg(1))).toEqual({ ok: true });
    expect(limits.load().openRegistrations).toBe(1);
    const before = limits.load();
    expect(() => limits.chargeRegistration(payer(2), key(2), reg(MAX_GRANT_AHEAD_MS + 1))).toThrow(RangeError);
    for (const bad of [{ paymentId: "", expiresAtMs: t + 1 }, { paymentId: "pay_x", expiresAtMs: 1.5 }, { paymentId: "pay_x", expiresAtMs: 0 }, { paymentId: 7, expiresAtMs: t + 1 }, undefined]) {
      expect(() => limits.chargeRegistration(payer(2), key(2), bad as unknown as { paymentId: string; expiresAtMs: number })).toThrow(TypeError);
    }
    expect(() => limits.chargeRegistration("", key(2), reg())).toThrow(TypeError);
    expect(() => limits.chargeRegistration(payer(2), undefined as unknown as string, reg())).toThrow(TypeError);
    expect(limits.load()).toEqual(before);
    expect(limits.chargeRegistration(payer(2), key(2), reg(MAX_GRANT_AHEAD_MS))).toEqual({ ok: true });
  });
});

describe("no charge is left behind on any failure path [WET-5, WT-8]", () => {
  /** N more registrations of `p` to fresh keys, each closed at once; how many were admitted before the rate refused. */
  function rateLeft(limits: GrantLimits, who: { payer?: string; grantee?: string }): number {
    let admitted = 0;
    for (let i = 0; i < 20; i += 1) {
      const r = reg(1);
      const p = who.payer ?? payer(5_000 + (serial += 1));
      const g = who.grantee ?? key(5_000 + (serial += 1));
      if (!limits.chargeRegistration(p, g, r).ok) break;
      limits.closeRegistration(p, g, r.paymentId);
      admitted += 1;
    }
    return admitted;
  }

  it("a refusal charges none of the four counters, whichever of them refused", () => {
    const cases: [string, (limits: GrantLimits) => void][] = [
      // Fill, in turn: the payer's rate; the grantee key's rate; the payer's open count; the grantee key's open count.
      ["payer rate", (limits) => { for (let i = 0; i < 6; i += 1) { const r = reg(); limits.chargeRegistration(payer(1), key(100 + i), r); limits.closeRegistration(payer(1), key(100 + i), r.paymentId); } }],
      ["grantee rate", (limits) => { for (let i = 0; i < 6; i += 1) { const r = reg(); limits.chargeRegistration(payer(100 + i), key(1), r); limits.closeRegistration(payer(100 + i), key(1), r.paymentId); } }],
      ["payer open", (limits) => { for (let i = 0; i < 2; i += 1) limits.chargeRegistration(payer(1), key(100 + i), reg()); }],
      ["grantee open", (limits) => { for (let i = 0; i < 2; i += 1) limits.chargeRegistration(payer(100 + i), key(1), reg()); }],
    ];
    for (const [name, fill] of cases) {
      t = T0;
      const limits = new GrantLimits(GRANT_LIMITS_V1, now);
      fill(limits);
      const before = limits.load();
      const refusedId = `pay_refused_${name}`;
      for (let i = 0; i < 10; i += 1) expect(limits.chargeRegistration(payer(1), key(1), { paymentId: refusedId, expiresAtMs: t + 1_000 }).ok, name).toBe(false);
      expect(limits.load(), name).toEqual(before);
      // The refused payment id is not held: closing or cancelling it finds nothing.
      expect(limits.cancelRegistration(payer(1), key(1), refusedId), name).toBe(false);
      expect(limits.closeRegistration(payer(1), key(1), refusedId), name).toBe(false);
      // The side that did NOT refuse still has its whole budget: the ten refusals cost it nothing.
      if (name.startsWith("payer")) {
        expect(limits.chargeRegistration(payer(2), key(1), reg()), name).toEqual({ ok: true });
        expect(limits.chargeRegistration(payer(3), key(1), reg()), name).toEqual({ ok: true });
        expect(rateLeft(limits, { grantee: key(1) }), name).toBe(0); // its open count is now 2 of 2 ...
        t += MAX_GRANT_AHEAD_MS; // ... and once those two lapsed and every window passed, all six are there.
        expect(rateLeft(limits, { grantee: key(1) }), name).toBe(6);
      } else {
        expect(limits.chargeRegistration(payer(1), key(2), reg()), name).toEqual({ ok: true });
        expect(limits.chargeRegistration(payer(1), key(3), reg()), name).toEqual({ ok: true });
        t += MAX_GRANT_AHEAD_MS;
        expect(rateLeft(limits, { payer: payer(1) }), name).toBe(6);
      }
    }
  });

  it("the untouched side is exact: after a refusal by the payer's rate, the grantee key has all six of its registrations", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    for (let i = 0; i < 6; i += 1) {
      const r = reg();
      limits.chargeRegistration(payer(1), key(100 + i), r);
      limits.closeRegistration(payer(1), key(100 + i), r.paymentId);
    }
    for (let i = 0; i < 25; i += 1) expect(limits.chargeRegistration(payer(1), key(1), reg()).ok).toBe(false);
    expect(rateLeft(limits, { grantee: key(1) })).toBe(6);
  });

  it("cancelRegistration undoes a charge exactly: the open registration and both window hits", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    for (let round = 0; round < 40; round += 1) {
      const r = reg();
      expect(limits.chargeRegistration(payer(1), key(1), r)).toEqual({ ok: true });
      expect(limits.cancelRegistration(payer(1), key(1), r.paymentId)).toBe(true);
      // Once only.
      expect(limits.cancelRegistration(payer(1), key(1), r.paymentId)).toBe(false);
    }
    expect(limits.load()).toEqual(EMPTY);
    // Forty charged and cancelled registrations later, the whole budget of both is there.
    expect(rateLeft(limits, { payer: payer(1) })).toBe(6);
    expect(rateLeft(limits, { grantee: key(1) })).toBe(6);
  });

  it("cancelRegistration takes back its own hit only: not an earlier one, not after a close, not for another payer or grantee", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const kept = reg();
    limits.chargeRegistration(payer(1), key(1), kept);
    limits.closeRegistration(payer(1), key(1), kept.paymentId);
    // After the claim there is nothing to cancel, and the hit stays.
    expect(limits.cancelRegistration(payer(1), key(1), kept.paymentId)).toBe(false);
    t = T0 + 1_000;
    const failed = reg();
    limits.chargeRegistration(payer(1), key(1), failed);
    expect(limits.cancelRegistration(payer(2), key(1), failed.paymentId)).toBe(false);
    expect(limits.cancelRegistration(payer(1), key(2), failed.paymentId)).toBe(false);
    expect(limits.load().openRegistrations).toBe(1);
    expect(limits.cancelRegistration(payer(1), key(1), failed.paymentId)).toBe(true);
    // One hit (the kept one, at T0) remains with each: five more are admitted, and the wait is to T0 + 60 s.
    expect(rateLeft(limits, { payer: payer(1) })).toBe(5);
    expect(limits.chargeRegistration(payer(1), key(50), reg())).toEqual({ ok: false, retryAfterMs: WINDOW - 1_000 });
  });

  it("a cancel still returns the hits of a registration that lapsed in the meantime", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const r = reg(0); // expires at the very instant it is charged
    expect(limits.chargeRegistration(payer(1), key(1), r)).toEqual({ ok: true });
    t = T0 + 1;
    expect(limits.cancelRegistration(payer(1), key(1), r.paymentId)).toBe(true);
    expect(limits.load()).toEqual(EMPTY);
    expect(rateLeft(limits, { payer: payer(1) })).toBe(6);
  });

  it("with the store: a publication that fails before the rename is cancelled and leaves nothing; an uncertain one stays charged", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "grant-limits-"));
    dirs.push(dir);
    const store = new GrantStore(dir);
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const grantee = key(1);
    const record = (paymentId: string) =>
      grantRegistrationOf(
        { version: GRANT_VERSION, paymentId, orderId: `${"0".repeat(32)}${"a".repeat(32)}`, intentSha256: "b".repeat(64), finalOrderSha256: "c".repeat(64), grantee, nonce: "d".repeat(32), expiresAtMs: t + 60_000, payerSignature: `0x${"11".repeat(32)}${"12".repeat(32)}1b` },
        { witnessOrigin: "https://witness.example", payer: payer(1), registeredAtMs: t },
      );
    /** Design 5.1 steps 4a and 11 as one synchronous step, as the gateway is to make it. */
    const admit = (paymentId: string): "created" | "rate_limited" | "failed" | "uncertain" => {
      const r = record(paymentId);
      const charge = limits.chargeRegistration(r.payer, r.grantee, { paymentId, expiresAtMs: r.expiresAtMs });
      if (!charge.ok) return "rate_limited";
      try {
        store.write(r);
      } catch (error) {
        if (error instanceof PublishUncertain) return "uncertain";
        limits.cancelRegistration(r.payer, r.grantee, paymentId);
        return "failed";
      }
      return "created";
    };
    fsHooks.write = () => {
      throw new Error("ENOSPC");
    };
    for (let i = 0; i < 30; i += 1) expect(admit(`pay_fail_${i}`)).toBe("failed");
    expect(limits.load()).toEqual(EMPTY);
    expect(store.list()).toEqual({ records: [], unreadable: [] });
    fsHooks.write = originalWrite;
    // Thirty failed publications cost the payer and the grantee key nothing: both open places and all six hits are there.
    expect(admit("pay_ok_1")).toBe("created");
    fsHooks.fsyncDir = () => {
      throw new Error("EIO");
    };
    expect(admit("pay_uncertain")).toBe("uncertain");
    fsHooks.fsyncDir = originalFsyncDir;
    // The uncertain record is visible, so its charge stands: two open, the third is refused.
    expect(store.read("pay_uncertain")).toBeDefined();
    expect(limits.load().openRegistrations).toBe(2);
    expect(admit("pay_third")).toBe("rate_limited");
    expect(store.read("pay_third")).toBeUndefined();
  });

  it("a second charge under a payment id that is still open throws and charges nothing", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const r = reg();
    limits.chargeRegistration(payer(1), key(1), r);
    const before = limits.load();
    for (let i = 0; i < 10; i += 1) {
      expect(() => limits.chargeRegistration(payer(1), key(1), r)).toThrow("registration already charged");
      expect(() => limits.chargeRegistration(payer(2), key(2), r)).toThrow("registration already charged");
    }
    expect(limits.load()).toEqual(before);
    limits.closeRegistration(payer(1), key(1), r.paymentId);
    expect(rateLeft(limits, { payer: payer(1) })).toBe(5);
    expect(rateLeft(limits, { payer: payer(2) })).toBe(6);
  });
});

describe("grantee attaches and sessions [WET-5]", () => {
  it("the attach rate is the key's own, slides with the window, and a refused attach is not charged", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    for (let i = 0; i < 6; i += 1) {
      t = T0 + i * 2_000;
      expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
    }
    for (let i = 0; i < 20; i += 1) expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: WINDOW - 10_000 });
    expect(limits.chargeAttach(key(2))).toEqual({ ok: true });
    // The registration rows are other counters: the key's attaches spend none of its registrations, and the reverse.
    for (let i = 0; i < 6; i += 1) {
      const r = reg();
      expect(limits.chargeRegistration(payer(i), key(1), r)).toEqual({ ok: true });
      limits.closeRegistration(payer(i), key(1), r.paymentId);
    }
    expect(limits.chargeAttach(key(3))).toEqual({ ok: true });
    // The twenty refusals did not extend the wait: at T0 + 60 s exactly one place is back, at T0 + 62 s the next.
    t = T0 + WINDOW;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
    expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: 2_000 });
  });

  it("the grantee session pool of one: taken, refused, returned; never below zero; each key its own", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    expect(limits.takeGranteeSession(key(1))).toBe(true);
    for (let i = 0; i < 5; i += 1) expect(limits.takeGranteeSession(key(1))).toBe(false);
    expect(limits.load().granteeSessions).toBe(1);
    expect(limits.takeGranteeSession(key(2))).toBe(true);
    limits.releaseGranteeSession(key(1));
    expect(limits.load().granteeSessions).toBe(1);
    expect(limits.takeGranteeSession(key(1))).toBe(true);
    limits.releaseGranteeSession(key(1));
    limits.releaseGranteeSession(key(2));
    expect(limits.load()).toEqual(EMPTY);
    // A release with nothing held (a refused take must not be released) changes nothing: the pool is still one.
    limits.releaseGranteeSession(key(1));
    limits.releaseGranteeSession(key(9));
    expect(limits.load()).toEqual(EMPTY);
    expect(limits.takeGranteeSession(key(1))).toBe(true);
    expect(limits.takeGranteeSession(key(1))).toBe(false);
    // Sessions are not a window: time does not return one.
    t = T0 + 10 * WINDOW;
    expect(limits.takeGranteeSession(key(1))).toBe(false);
    limits.releaseGranteeSession(key(1));
    expect(limits.load()).toEqual(EMPTY);
  });

  it("capacity is back to full after every exit: a whole call, and each way it can stop early", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const exits = ["registration lapses unattached", "attach refused after authentication", "no session capacity", "session ends"] as const;
    for (const exit of exits) {
      const r = reg(60_000);
      expect(limits.chargeRegistration(payer(1), key(1), r), exit).toEqual({ ok: true });
      if (exit !== "registration lapses unattached") {
        expect(limits.chargeAttach(key(1)), exit).toEqual({ ok: true });
        if (exit === "no session capacity") {
          // Another session of the key is running: this attach takes nothing and so returns nothing.
          expect(limits.takeGranteeSession(key(1))).toBe(true);
          expect(limits.takeGranteeSession(key(1))).toBe(false);
          limits.releaseGranteeSession(key(1));
        }
        if (exit === "session ends") {
          expect(limits.takeGranteeSession(key(1))).toBe(true);
          limits.closeRegistration(payer(1), key(1), r.paymentId); // the claim
          expect(limits.load()).toEqual({ openRegistrations: 0, granteeSessions: 1, trackedKeys: 4 });
          limits.releaseGranteeSession(key(1));
        }
      }
      // Whatever happened, once the grant has lapsed and the window has passed nothing at all is held.
      t += MAX_GRANT_AHEAD_MS;
      expect(limits.load(), exit).toEqual(EMPTY);
    }
  });
});

describe("restart [design 5.4, 5.2]", () => {
  it("restoreRegistration counts what is still open without charging a window; lapsed and repeated ones are ignored", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const a = reg(30_000);
    const b = reg(40_000);
    expect(limits.restoreRegistration(payer(1), key(1), a)).toBe(true);
    expect(limits.restoreRegistration(payer(1), key(1), a)).toBe(false);
    expect(limits.restoreRegistration(payer(1), key(1), b)).toBe(true);
    expect(limits.restoreRegistration(payer(1), key(1), reg(0))).toBe(false);
    expect(limits.restoreRegistration(payer(1), key(1), reg(-1))).toBe(false);
    expect(() => limits.restoreRegistration(payer(1), key(1), reg(MAX_GRANT_AHEAD_MS + 1))).toThrow(RangeError);
    expect(limits.load()).toEqual({ openRegistrations: 2, granteeSessions: 0, trackedKeys: 2 });
    // Both places are taken ...
    expect(limits.chargeRegistration(payer(1), key(2), reg())).toEqual({ ok: false, retryAfterMs: 30_000 });
    // ... a restored registration is counted even above the limit (it exists) ...
    expect(limits.restoreRegistration(payer(1), key(3), reg(50_000))).toBe(true);
    expect(limits.load().openRegistrations).toBe(3);
    // ... it is released like any other, and it charged no window: all six registrations per minute are there.
    expect(limits.closeRegistration(payer(1), key(1), a.paymentId)).toBe(true);
    expect(limits.cancelRegistration(payer(1), key(1), b.paymentId)).toBe(true);
    t = T0 + 50_000;
    expect(limits.load()).toEqual(EMPTY);
    for (let i = 0; i < 6; i += 1) {
      const r = reg();
      expect(limits.chargeRegistration(payer(1), key(10 + i), r)).toEqual({ ok: true });
      limits.closeRegistration(payer(1), key(10 + i), r.paymentId);
    }
    expect(limits.chargeRegistration(payer(1), key(20), reg()).ok).toBe(false);
  });
});

describe("bounded memory [WT-8]", () => {
  it("nothing is kept for a key once its windows have passed and its registrations have lapsed", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    let peak = 0;
    // 5,000 different payers and grantee keys, one registration and one attach each, ten per second.
    for (let i = 0; i < 5_000; i += 1) {
      t = T0 + i * 100;
      expect(limits.chargeRegistration(payer(i), key(i), reg(30_000))).toEqual({ ok: true });
      expect(limits.chargeAttach(key(i))).toEqual({ ok: true });
      if (i % 250 === 0) peak = Math.max(peak, limits.load().trackedKeys);
    }
    // At any moment: at most the 600 hits of the last minute in each of three windows, and 300 open (two tables).
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(3 * 600 + 2 * 300);
    t += MAX_GRANT_AHEAD_MS;
    expect(limits.load()).toEqual(EMPTY);
  });

  it("each table has a hard bound: at it, a new key is refused with nothing charged, and admitted when room appears", () => {
    expect(MAX_TRACKED_KEYS).toBe(10_000);
    const limits = new GrantLimits(WIDE, now, { maxTrackedKeys: 3 });
    for (let i = 0; i < 3; i += 1) {
      t = T0 + i * 1_000;
      expect(limits.chargeAttach(key(i))).toEqual({ ok: true });
    }
    // A fourth key has no room until the first leaves its window; a key already tracked is still served.
    expect(limits.chargeAttach(key(3))).toEqual({ ok: false, retryAfterMs: WINDOW - 2_000 });
    expect(limits.chargeAttach(key(0))).toEqual({ ok: true });
    expect(limits.load().trackedKeys).toBe(3);
    t = T0 + WINDOW + 2_000; // key(0)'s second hit (at T0 + 2 s) has just left as well
    expect(limits.chargeAttach(key(3))).toEqual({ ok: true });

    // Sessions.
    for (let i = 0; i < 3; i += 1) expect(limits.takeGranteeSession(key(i))).toBe(true);
    expect(limits.takeGranteeSession(key(3))).toBe(false);
    expect(limits.takeGranteeSession(key(0))).toBe(true);
    limits.releaseGranteeSession(key(1));
    expect(limits.takeGranteeSession(key(3))).toBe(true);

    // Registrations: the payers' window, the keys' window and the open table are each bounded, all or nothing.
    const regs = new GrantLimits(WIDE, now, { maxTrackedKeys: 3 });
    const open = [reg(10_000), reg(20_000), reg(30_000)];
    open.forEach((r, i) => expect(regs.chargeRegistration(payer(i), key(i), r)).toEqual({ ok: true }));
    const before = regs.load();
    // New payer and new key: refused by the windows (60 s) — and by the open table (10 s); the longest wait is told.
    expect(regs.chargeRegistration(payer(7), key(7), reg())).toEqual({ ok: false, retryAfterMs: WINDOW });
    // Known payer and key: only the open table is full; its first entry lapses in 10 s.
    expect(regs.chargeRegistration(payer(0), key(0), reg())).toEqual({ ok: false, retryAfterMs: 10_000 });
    // New payer with a known key: the payers' window has no room, and nothing was charged to the key.
    regs.closeRegistration(payer(0), key(0), open[0]!.paymentId);
    expect(regs.chargeRegistration(payer(7), key(0), reg())).toEqual({ ok: false, retryAfterMs: WINDOW });
    expect(regs.load()).toEqual({ ...before, openRegistrations: 2, trackedKeys: before.trackedKeys - 2 });
    expect(regs.chargeRegistration(payer(0), key(0), reg(5_000))).toEqual({ ok: true });
    expect(() => regs.restoreRegistration(payer(0), key(0), reg(5_000))).toThrow("too many open registrations");
    t += MAX_GRANT_AHEAD_MS;
    expect(regs.load()).toEqual(EMPTY);
    expect(regs.chargeRegistration(payer(7), key(7), reg())).toEqual({ ok: true });
  });

  it("a clock that steps back AFTER lapsed registrations were dropped: time does not go back, and nothing is admitted until it has caught up", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    expect(limits.chargeRegistration(payer(1), key(1), reg(30_000))).toEqual({ ok: true });
    expect(limits.chargeRegistration(payer(1), key(1), reg(30_000))).toEqual({ ok: true });
    t = T0 + 30_000;
    expect(limits.load().openRegistrations).toBe(0); // both lapsed, and were dropped
    // The clock goes back 20 s: by it, the two grants on disk are unexpired again. A third must not get in.
    t = T0 + 10_000;
    const third = { paymentId: "pay_third", expiresAtMs: T0 + 40_000 };
    for (let i = 0; i < 5; i += 1) expect(limits.chargeRegistration(payer(1), key(1), third)).toEqual({ ok: false, retryAfterMs: 20_000 });
    // Not for another payer and key either, and no attach; a restore is refused outright.
    expect(limits.chargeRegistration(payer(2), key(2), reg(30_000))).toEqual({ ok: false, retryAfterMs: 20_000 });
    expect(limits.chargeAttach(key(3))).toEqual({ ok: false, retryAfterMs: 20_000 });
    expect(() => limits.restoreRegistration(payer(2), key(2), reg(30_000))).toThrow("clock behind");
    // None of that charged anything; what does not depend on time still works, and releases are never held back.
    expect(limits.load()).toEqual({ openRegistrations: 0, granteeSessions: 0, trackedKeys: 2 });
    expect(limits.takeGranteeSession(key(1))).toBe(true);
    limits.releaseGranteeSession(key(1));
    expect(limits.closeRegistration(payer(1), key(1), third.paymentId)).toBe(false);
    t = T0 + 29_999;
    expect(limits.chargeRegistration(payer(1), key(1), third)).toEqual({ ok: false, retryAfterMs: 1 });
    // Caught up: admitted, and counted from here on as any other.
    t = T0 + 30_000;
    expect(limits.chargeRegistration(payer(1), key(1), third)).toEqual({ ok: true });
    expect(limits.chargeAttach(key(3))).toEqual({ ok: true });
    expect(limits.load().openRegistrations).toBe(1);
  });

  it("one far-future clock reading blocks admission until the clock catches up — or the process restarts and restores from disk", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    const held = reg(60_000);
    expect(limits.chargeRegistration(payer(1), key(1), held)).toEqual({ ok: true });
    // A single reading one hour ahead (any call that reads the clock takes it), then the clock is right again.
    const HOUR = 3_600_000;
    t = T0 + HOUR;
    expect(limits.load()).toEqual(EMPTY);
    t = T0 + 1_000;
    for (let i = 0; i < 3; i += 1) {
      expect(limits.chargeRegistration(payer(2), key(2), reg(60_000))).toEqual({ ok: false, retryAfterMs: MAX_RETRY_AFTER_MS });
      expect(limits.chargeAttach(key(2))).toEqual({ ok: false, retryAfterMs: MAX_RETRY_AFTER_MS });
    }
    expect(() => limits.restoreRegistration(payer(1), key(1), held)).toThrow("clock behind");
    // Still blocked a millisecond before the mark, with the true remaining wait; admitted at it.
    t = T0 + HOUR - 1;
    expect(limits.chargeAttach(key(2))).toEqual({ ok: false, retryAfterMs: 1 });
    t = T0 + HOUR;
    expect(limits.chargeAttach(key(2))).toEqual({ ok: true });

    // The other way out: a restart. A new instance has no mark; what is still open on disk is put back.
    t = T0 + 1_000;
    const restarted = new GrantLimits(GRANT_LIMITS_V1, now);
    expect(restarted.restoreRegistration(payer(1), key(1), held)).toBe(true);
    expect(restarted.load().openRegistrations).toBe(1);
    expect(restarted.chargeRegistration(payer(2), key(2), reg(60_000))).toEqual({ ok: true });
    expect(restarted.chargeAttach(key(2))).toEqual({ ok: true });
    // The restored registration counts: the payer's second place is its last.
    expect(restarted.chargeRegistration(payer(1), key(3), reg(60_000))).toEqual({ ok: true });
    expect(restarted.chargeRegistration(payer(1), key(4), reg(60_000)).ok).toBe(false);
  });

  it("the same step back when nothing had been dropped yet: the registrations are still held", () => {
    const limits = new GrantLimits(GRANT_LIMITS_V1, now);
    limits.chargeRegistration(payer(1), key(1), reg(30_000));
    limits.chargeRegistration(payer(1), key(1), reg(30_000));
    t = T0 + 20_000;
    expect(limits.load().openRegistrations).toBe(2);
    t = T0 + 10_000;
    // Refused by the open count (10 s left by the counters' time) — and the clock is 10 s behind.
    expect(limits.chargeRegistration(payer(1), key(1), reg())).toEqual({ ok: false, retryAfterMs: 10_000 });
    expect(limits.load().openRegistrations).toBe(2);
    // A window does not reopen early either: six attaches at T0 + 20 s by the counters' time ...
    t = T0 + 20_000;
    for (let i = 0; i < 6; i += 1) expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
    // ... are not forgotten when the clock later reads a time at which, by itself, they would lie in the future.
    t = T0 - 50_000;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: MAX_RETRY_AFTER_MS });
    t = T0 + 20_000 + WINDOW - 1;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: 1 });
    t = T0 + 20_000 + WINDOW;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
  });

  it("a clock that is not an integer is refused; a clock that steps back releases nothing early", () => {
    let value: number = T0;
    const limits = new GrantLimits(GRANT_LIMITS_V1, () => value);
    for (let i = 0; i < 6; i += 1) expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
    value = T0 - 30_000;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: MAX_RETRY_AFTER_MS });
    value = T0 + WINDOW - 1;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: false, retryAfterMs: 1 });
    value = Number.NaN;
    expect(() => limits.chargeAttach(key(1))).toThrow("clock invalid");
    expect(() => limits.load()).toThrow("clock invalid");
    value = T0 + WINDOW;
    expect(limits.chargeAttach(key(1))).toEqual({ ok: true });
  });
});

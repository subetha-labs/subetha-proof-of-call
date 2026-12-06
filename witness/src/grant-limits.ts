/**
 * The per-payer and per-grantee-key limits of the worker-executor mode (specs/worker-executor-design.md 5.4): the
 * four rows that are charged only AFTER authentication. The rows charged before it (per address, per claimed
 * principal, the pending-authentication count and the 15 s budget) and the session pools per payer, per address and
 * in total are the gateway's own, shared with payer attaches, and are not here.
 *
 * | Limit                                                 | Charged by                 | Released                          |
 * |-------------------------------------------------------|----------------------------|-----------------------------------|
 * | Registrations per minute, per payer / per grantee key | `chargeRegistration`       | the window (60 s)                 |
 * | Open registrations, per payer / per grantee key       | `chargeRegistration`       | `closeRegistration` (the claim, by |
 * |                                                       |                            | any path); the grant's expiry, by |
 * |                                                       |                            | the clock, without any call       |
 * | Grantee attaches per minute, per grantee key          | `chargeAttach`             | the window (60 s)                 |
 * | Concurrent sessions per grantee key                   | `takeGranteeSession`       | `releaseGranteeSession`           |
 *
 * WHEN a caller may charge (the caller's obligation; nothing here can check it):
 *  - `chargeRegistration`: design 5.1 step 4a — only after the facts read named the payer and the grant's signature
 *    recovered to it, in the same synchronous step as the record's publication. If the publication fails and
 *    nothing was published, `cancelRegistration` undoes the charge exactly.
 *  - `chargeAttach`: design 5.3 step G4a — only after the grantee's 7.6 signature verified against the registration.
 *  - `takeGranteeSession`: design 5.3 step G10, with the capacity units; returned by `releaseGranteeSession`.
 *    `releaseGranteeSession` is anonymous (the frozen contract): it is safe ONLY when called through B1's idempotent
 *    `releaseCapacity` closure, once per successful take. A second release for one take would return another
 *    session's unit of the same key.
 *  - `PublishUncertain` from the store: the charge STAYS (the record is visible), and the gateway makes admission
 *    fatal / unready — not a `503` after which it keeps serving.
 * A request refused before authentication never reaches this module: it is charged to its address only.
 *
 * TIME NEVER GOES BACK for these counters. Every decision uses the highest value the injected clock has ever shown
 * (a high-water mark), so a release by time — a lapsed open registration, a hit that left its window — is
 * irreversible and is made the same way by every counter. In addition, while the clock reads BEHIND that mark
 * nothing new is admitted: `chargeRegistration` and `chargeAttach` refuse (the wait is at least the distance to
 * the mark) and `restoreRegistration` throws. Otherwise a grant that is unexpired by the gateway's stepped-back
 * clock, but lapsed by the mark, would be registered without holding an open place. Releases (`closeRegistration`,
 * `cancelRegistration`, `releaseGranteeSession`) and `takeGranteeSession`, which does not depend on time, are not
 * affected.
 * Operationally: ONE far-future clock reading therefore blocks registrations and grantee attaches until the clock
 * has caught up with it — or until the process is restarted: the mark is in memory only, a restart clears it, and
 * the open registrations are then restored from the records on disk (`restoreRegistration`).
 *
 * In memory, as `limits.ts`: a restart forgets the windows and the grantee sessions (no session survives one);
 * `restoreRegistration` puts back the open registrations that are still on disk. Every charge is all-or-nothing, a
 * refusal changes nothing, and memory is bounded (`maxTrackedKeys` per table; a table at its bound refuses).
 * Nothing is logged. Keys are addresses, compared without regard to case.
 */
import { MAX_GRANT_AHEAD_MS } from "../../packages/protocol/src/execution-grant.js";
import { MAX_RETRY_AFTER_MS } from "../../packages/protocol/src/verifier-session.js";

export interface GrantLimitValues {
  registrationsPerMinute: { perPayer: number; perGranteeKey: number };
  openRegistrations: { perPayer: number; perGranteeKey: number };
  attachesPerMinute: { perGranteeKey: number };
  concurrent: { perGranteeKey: number };
}

/** The window of the three "per minute" rows, in ms. */
export const GRANT_RATE_WINDOW_MS = 60_000;

/** Design 5.4's values for S1: the numbers `GET /v1/witness` prints and the numbers enforced are these. */
export const GRANT_LIMITS_V1: GrantLimitValues = Object.freeze({
  registrationsPerMinute: Object.freeze({ perPayer: 6, perGranteeKey: 6 }),
  openRegistrations: Object.freeze({ perPayer: 2, perGranteeKey: 2 }),
  attachesPerMinute: Object.freeze({ perGranteeKey: 6 }),
  concurrent: Object.freeze({ perGranteeKey: 1 }),
});

/** The default bound on the entries of each table (keys of a window, open registrations, grantee keys in session). */
export const MAX_TRACKED_KEYS = 10_000;

export type GrantCharge = { ok: true } | { ok: false; retryAfterMs: number };

/** What identifies one open registration: the purchase, and when its grant lapses (ms since epoch). */
export interface OpenRegistration {
  readonly paymentId: string;
  readonly expiresAtMs: number;
}

interface OpenEntry {
  readonly payer: string;
  readonly grantee: string;
  readonly expiresAtMs: number;
  /** The instant of the two window hits of this charge; absent for a restored registration (it charged no window). */
  readonly chargedAtMs?: number;
}

function limit(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error("grant limit values invalid");
  return value;
}
function members(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("grant limit values invalid");
  const raw = value as Record<string, unknown>;
  const own = Object.keys(raw);
  if (own.length !== keys.length || !keys.every((key) => Object.hasOwn(raw, key))) throw new Error("grant limit values invalid");
  return raw;
}
/** A validated, deeply frozen copy: exactly the members of `GrantLimitValues`, each a positive integer. */
function checkedValues(values: GrantLimitValues): GrantLimitValues {
  const top = members(values, ["registrationsPerMinute", "openRegistrations", "attachesPerMinute", "concurrent"]);
  const rate = members(top["registrationsPerMinute"], ["perPayer", "perGranteeKey"]);
  const open = members(top["openRegistrations"], ["perPayer", "perGranteeKey"]);
  const attach = members(top["attachesPerMinute"], ["perGranteeKey"]);
  const concurrent = members(top["concurrent"], ["perGranteeKey"]);
  return Object.freeze({
    registrationsPerMinute: Object.freeze({ perPayer: limit(rate["perPayer"]), perGranteeKey: limit(rate["perGranteeKey"]) }),
    openRegistrations: Object.freeze({ perPayer: limit(open["perPayer"]), perGranteeKey: limit(open["perGranteeKey"]) }),
    attachesPerMinute: Object.freeze({ perGranteeKey: limit(attach["perGranteeKey"]) }),
    concurrent: Object.freeze({ perGranteeKey: limit(concurrent["perGranteeKey"]) }),
  });
}

function keyOf(address: string): string {
  if (typeof address !== "string" || address.length < 1 || address.length > 128) throw new TypeError("limit key invalid");
  return address.toLowerCase();
}
function bump(map: Map<string, number>, key: string, by: number): void {
  const next = (map.get(key) ?? 0) + by;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}
/** A wait as it can be put on the wire: whole ms, 1 to `MAX_RETRY_AFTER_MS`. A hint, never a promise of admission. */
function refusal(waitMs: number): { ok: false; retryAfterMs: number } {
  return { ok: false, retryAfterMs: Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(waitMs))) };
}

/** Hits per key within the last `GRANT_RATE_WINDOW_MS`. A hit made at `t` counts until `t + window`, exclusive. */
class Windows {
  readonly #hits = new Map<string, number[]>();
  constructor(private readonly max: number, private readonly maxKeys: number) {}

  get size(): number {
    return this.#hits.size;
  }

  /** The key's hits still in the window (the key is dropped when none is). */
  #live(key: string, nowMs: number): number[] {
    const hits = this.#hits.get(key);
    if (hits === undefined) return [];
    const live = hits.filter((at) => at > nowMs - GRANT_RATE_WINDOW_MS);
    if (live.length === 0) this.#hits.delete(key);
    else this.#hits.set(key, live);
    return live;
  }

  prune(nowMs: number): void {
    for (const key of [...this.#hits.keys()]) this.#live(key, nowMs);
  }

  /** 0 when one more hit of `key` is within the limit and the table has room for it; else how long to wait, in ms. */
  wait(key: string, nowMs: number): number {
    const live = this.#live(key, nowMs);
    if (live.length >= this.max) return Math.min(...live) + GRANT_RATE_WINDOW_MS - nowMs;
    if (live.length > 0 || this.#hits.size < this.maxKeys) return 0;
    this.prune(nowMs);
    if (this.#hits.size < this.maxKeys) return 0;
    // Full of other keys' live hits: room appears when the first of them leaves its window.
    let first = Infinity;
    for (const hits of this.#hits.values()) first = Math.min(first, ...hits);
    return first + GRANT_RATE_WINDOW_MS - nowMs;
  }

  /** Records a hit. Only after `wait` answered 0 for the same key at the same instant. */
  hit(key: string, nowMs: number): void {
    const hits = this.#hits.get(key);
    if (hits === undefined) this.#hits.set(key, [nowMs]);
    else hits.push(nowMs);
  }

  /** Takes back one hit made at `atMs`, if it is still held. */
  refund(key: string, atMs: number): void {
    const hits = this.#hits.get(key);
    if (hits === undefined) return;
    const index = hits.lastIndexOf(atMs);
    if (index < 0) return;
    hits.splice(index, 1);
    if (hits.length === 0) this.#hits.delete(key);
  }
}

export class GrantLimits {
  readonly #values: GrantLimitValues;
  readonly #now: () => number;
  readonly #maxKeys: number;
  readonly #registrationsByPayer: Windows;
  readonly #registrationsByGrantee: Windows;
  readonly #attachesByGrantee: Windows;
  /** Open registrations by payment id, and their number per payer and per grantee key. */
  readonly #open = new Map<string, OpenEntry>();
  readonly #openByPayer = new Map<string, number>();
  readonly #openByGrantee = new Map<string, number>();
  readonly #sessions = new Map<string, number>();
  #prunedAtMs: number | undefined;
  /** The highest value the clock has shown. */
  #highWaterMs: number | undefined;

  constructor(values: GrantLimitValues, now: () => number = Date.now, options: { readonly maxTrackedKeys?: number } = {}) {
    this.#values = checkedValues(values);
    this.#now = now;
    this.#maxKeys = options.maxTrackedKeys === undefined ? MAX_TRACKED_KEYS : limit(options.maxTrackedKeys);
    this.#registrationsByPayer = new Windows(this.#values.registrationsPerMinute.perPayer, this.#maxKeys);
    this.#registrationsByGrantee = new Windows(this.#values.registrationsPerMinute.perGranteeKey, this.#maxKeys);
    this.#attachesByGrantee = new Windows(this.#values.attachesPerMinute.perGranteeKey, this.#maxKeys);
  }

  /**
   * The counters' time, read once per call: the highest value the clock has ever shown (it never goes back), and how
   * far the clock is behind it right now. Also drops what that time has released: lapsed registrations, old windows.
   */
  #tick(): { readonly nowMs: number; readonly behindMs: number } {
    const clockMs = this.#now();
    if (!Number.isSafeInteger(clockMs)) throw new Error("clock invalid");
    if (this.#highWaterMs === undefined || clockMs > this.#highWaterMs) this.#highWaterMs = clockMs;
    const nowMs = this.#highWaterMs;
    for (const [paymentId, entry] of this.#open) if (entry.expiresAtMs <= nowMs) this.#drop(paymentId, entry);
    if (this.#prunedAtMs === undefined || nowMs >= this.#prunedAtMs + GRANT_RATE_WINDOW_MS) {
      this.#prunedAtMs = nowMs;
      this.#registrationsByPayer.prune(nowMs);
      this.#registrationsByGrantee.prune(nowMs);
      this.#attachesByGrantee.prune(nowMs);
    }
    return { nowMs, behindMs: nowMs - clockMs };
  }

  #drop(paymentId: string, entry: OpenEntry): void {
    this.#open.delete(paymentId);
    bump(this.#openByPayer, entry.payer, -1);
    bump(this.#openByGrantee, entry.grantee, -1);
  }

  #hold(paymentId: string, entry: OpenEntry): void {
    this.#open.set(paymentId, entry);
    bump(this.#openByPayer, entry.payer, 1);
    bump(this.#openByGrantee, entry.grantee, 1);
  }

  /** The registration's identity and expiry, checked against the clock: at most `MAX_GRANT_AHEAD_MS` ahead. */
  #checked(registration: OpenRegistration, nowMs: number): OpenRegistration {
    const paymentId = registration?.paymentId;
    const expiresAtMs = registration?.expiresAtMs;
    if (typeof paymentId !== "string" || paymentId.length < 1 || paymentId.length > 128) throw new TypeError("registration invalid");
    if (typeof expiresAtMs !== "number" || !Number.isSafeInteger(expiresAtMs) || expiresAtMs < 1) throw new TypeError("registration invalid");
    // No admitted grant expires later (design 5.1 step 5); such an entry would hold its place for longer than any grant.
    if (expiresAtMs - nowMs > MAX_GRANT_AHEAD_MS) throw new RangeError("registration expiry too far ahead");
    return { paymentId, expiresAtMs };
  }

  /** When the first open registration counted against the key lapses. */
  #firstExpiry(select: (entry: OpenEntry) => boolean): number {
    let first = Infinity;
    for (const entry of this.#open.values()) if (select(entry)) first = Math.min(first, entry.expiresAtMs);
    return first;
  }

  /**
   * One creation of a registration (design 5.1 step 4a): the payer's and the grantee key's registration rate and
   * their open-registration counts, atomically — all four are charged, or none and the answer says how long to wait.
   * The open registration is held until `closeRegistration` (the claim) or until the clock reaches
   * `registration.expiresAtMs`, whichever is first; the two window hits stay for their window.
   *
   * Throws, charging nothing: a registration already open under this payment id (a retrieval is never charged, and
   * a purchase has one registration); an expiry more than `MAX_GRANT_AHEAD_MS` ahead of the clock.
   */
  chargeRegistration(payer: string, grantee: string, registration: OpenRegistration): GrantCharge {
    const p = keyOf(payer);
    const g = keyOf(grantee);
    const { nowMs, behindMs } = this.#tick();
    const { paymentId, expiresAtMs } = this.#checked(registration, nowMs);
    if (this.#open.has(paymentId)) throw new Error("registration already charged");
    const open = this.#values.openRegistrations;
    // A clock behind its own high-water mark: nothing is admitted until it has caught up.
    let wait = Math.max(behindMs, this.#registrationsByPayer.wait(p, nowMs), this.#registrationsByGrantee.wait(g, nowMs));
    if ((this.#openByPayer.get(p) ?? 0) >= open.perPayer) wait = Math.max(wait, this.#firstExpiry((entry) => entry.payer === p) - nowMs);
    if ((this.#openByGrantee.get(g) ?? 0) >= open.perGranteeKey) wait = Math.max(wait, this.#firstExpiry((entry) => entry.grantee === g) - nowMs);
    if (this.#open.size >= this.#maxKeys) wait = Math.max(wait, this.#firstExpiry(() => true) - nowMs);
    if (wait > 0) return refusal(wait);
    this.#registrationsByPayer.hit(p, nowMs);
    this.#registrationsByGrantee.hit(g, nowMs);
    this.#hold(paymentId, { payer: p, grantee: g, expiresAtMs, chargedAtMs: nowMs });
    return { ok: true };
  }

  /**
   * Undoes `chargeRegistration` exactly — the open registration and both window hits — for a registration whose
   * record was NOT published (a failure before the rename). Not for `PublishUncertain`: that record is visible.
   * `false`, changing nothing, when no open registration with this payment id, payer and grantee is held.
   */
  cancelRegistration(payer: string, grantee: string, paymentId: string): boolean {
    const p = keyOf(payer);
    const g = keyOf(grantee);
    // Looked up before the clock releases anything: a registration that lapsed meanwhile still gets its hits back.
    const entry = this.#open.get(paymentId);
    const own = entry !== undefined && entry.payer === p && entry.grantee === g;
    if (own) {
      this.#drop(paymentId, entry);
      if (entry.chargedAtMs !== undefined) {
        this.#registrationsByPayer.refund(p, entry.chargedAtMs);
        this.#registrationsByGrantee.refund(g, entry.chargedAtMs);
      }
    }
    this.#tick();
    return own;
  }

  /**
   * The registration is no longer open: the purchase was claimed, by any path. (The grant's expiry needs no call:
   * the clock releases it. A call at expiry is harmless.) Idempotent, by payment id: a second call, or a call after
   * the expiry, releases nothing — never another registration of the same payer or grantee. The window hits stay.
   * `false`, changing nothing, when no open registration with this payment id, payer and grantee is held.
   */
  closeRegistration(payer: string, grantee: string, paymentId: string): boolean {
    const p = keyOf(payer);
    const g = keyOf(grantee);
    this.#tick();
    const entry = this.#open.get(paymentId);
    if (entry === undefined || entry.payer !== p || entry.grantee !== g) return false;
    this.#drop(paymentId, entry);
    return true;
  }

  /**
   * After a restart: counts a registration that is on disk, unclaimed and not lapsed as open again, without charging
   * a window and without applying the limits (the registration exists; the count has to say so). `false`, holding
   * nothing, when it has lapsed by the clock or is already held. Throws as `chargeRegistration` for an expiry too
   * far ahead (a clock that went back: fail closed), while the clock is behind its high-water mark ("clock behind"),
   * and when the table is at its bound.
   */
  restoreRegistration(payer: string, grantee: string, registration: OpenRegistration): boolean {
    const p = keyOf(payer);
    const g = keyOf(grantee);
    const { nowMs, behindMs } = this.#tick();
    if (behindMs > 0) throw new Error("clock behind");
    const { paymentId, expiresAtMs } = this.#checked(registration, nowMs);
    if (expiresAtMs <= nowMs || this.#open.has(paymentId)) return false;
    if (this.#open.size >= this.#maxKeys) throw new Error("too many open registrations");
    this.#hold(paymentId, { payer: p, grantee: g, expiresAtMs });
    return true;
  }

  /** One authenticated grantee attach (design 5.3 step G4a): the key's attach rate. Released by its window only. */
  chargeAttach(grantee: string): GrantCharge {
    const g = keyOf(grantee);
    const { nowMs, behindMs } = this.#tick();
    const wait = Math.max(behindMs, this.#attachesByGrantee.wait(g, nowMs));
    if (wait > 0) return refusal(wait);
    this.#attachesByGrantee.hit(g, nowMs);
    return { ok: true };
  }

  /** One concurrent session of the grantee key (design 5.3 step G10). `false`, taking nothing, when its pool is full. */
  takeGranteeSession(grantee: string): boolean {
    const g = keyOf(grantee);
    const held = this.#sessions.get(g) ?? 0;
    if (held >= this.#values.concurrent.perGranteeKey) return false;
    if (held === 0 && this.#sessions.size >= this.#maxKeys) return false;
    this.#sessions.set(g, held + 1);
    return true;
  }

  /** Returns one session of the grantee key. Never below zero. Call it once per successful `takeGranteeSession`. */
  releaseGranteeSession(grantee: string): void {
    bump(this.#sessions, keyOf(grantee), -1);
  }

  /** The values this instance enforces: the same frozen object every check above reads. */
  published(): GrantLimitValues {
    return this.#values;
  }

  /** What is held right now (monitoring and tests): everything the clock has released is already gone. */
  load(): { readonly openRegistrations: number; readonly granteeSessions: number; readonly trackedKeys: number } {
    const { nowMs } = this.#tick();
    for (const windows of [this.#registrationsByPayer, this.#registrationsByGrantee, this.#attachesByGrantee]) windows.prune(nowMs);
    let sessions = 0;
    for (const held of this.#sessions.values()) sessions += held;
    return {
      openRegistrations: this.#open.size,
      granteeSessions: sessions,
      trackedKeys: this.#registrationsByPayer.size + this.#registrationsByGrantee.size + this.#attachesByGrantee.size + this.#openByPayer.size + this.#openByGrantee.size + this.#sessions.size,
    };
  }
}

/**
 * Cost and abuse controls of the public demo: how many runs one address and everyone together may start, and how
 * much of the team's test funds a day and the whole deployment may spend. All amounts are in the asset's smallest
 * unit. Nothing here talks to the network.
 */
import { existsSync, readFileSync } from "node:fs";

import { writePrivateJson } from "../../packages/runtime/src/fsutil.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export type RateVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "rate_limited_address" | "rate_limited_global"; readonly retryAfterSeconds: number };

/** Sliding windows, in memory. A restart forgets them; the budget below does not. */
export class RateLimiter {
  readonly #byAddress = new Map<string, number[]>();
  #all: number[] = [];
  constructor(private readonly limits: { readonly perIpPerHour: number; readonly perIpPerDay: number; readonly globalPerHour: number }) {}

  /** Says whether a new run may start now for this address, without recording anything. */
  check(address: string, nowMs: number): RateVerdict {
    const mine = (this.#byAddress.get(address) ?? []).filter((at) => at > nowMs - DAY_MS);
    const mineHour = mine.filter((at) => at > nowMs - HOUR_MS);
    if (mineHour.length >= this.limits.perIpPerHour) return { ok: false, reason: "rate_limited_address", retryAfterSeconds: Math.ceil((mineHour[0]! + HOUR_MS - nowMs) / 1000) };
    if (mine.length >= this.limits.perIpPerDay) return { ok: false, reason: "rate_limited_address", retryAfterSeconds: Math.ceil((mine[0]! + DAY_MS - nowMs) / 1000) };
    const all = this.#all.filter((at) => at > nowMs - HOUR_MS);
    if (all.length >= this.limits.globalPerHour) return { ok: false, reason: "rate_limited_global", retryAfterSeconds: Math.ceil((all[0]! + HOUR_MS - nowMs) / 1000) };
    return { ok: true };
  }

  record(address: string, nowMs: number): void {
    const mine = (this.#byAddress.get(address) ?? []).filter((at) => at > nowMs - DAY_MS);
    mine.push(nowMs);
    this.#byAddress.set(address, mine);
    this.#all = this.#all.filter((at) => at > nowMs - HOUR_MS);
    this.#all.push(nowMs);
    // Keep the map bounded: drop addresses with nothing left in the day window.
    if (this.#byAddress.size > 10_000) {
      for (const [key, times] of this.#byAddress) if (times.every((at) => at <= nowMs - DAY_MS)) this.#byAddress.delete(key);
    }
  }
}

export interface BudgetState {
  /** UTC day (`YYYY-MM-DD`) the daily figure belongs to. */
  readonly day: string;
  readonly spentToday: string;
  readonly spentLifetime: string;
}

export type BudgetVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "budget_exhausted_today" | "budget_exhausted" };

const dayOf = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 10);

/**
 * The spending caps. A paid run reserves its mandate cap before anything is signed and is settled to what the
 * requester's own record says was spent afterwards. The file survives restarts; an unreadable file stops paid runs.
 */
export class Budget {
  #day: string;
  #today: bigint;
  #lifetime: bigint;
  #reserved = 0n;
  #broken = false;

  constructor(private readonly file: string, private readonly caps: { readonly daily: bigint; readonly lifetime: bigint }, nowMs: number) {
    this.#day = dayOf(nowMs);
    this.#today = 0n;
    this.#lifetime = 0n;
    if (existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<BudgetState>;
        if (typeof saved.day !== "string" || typeof saved.spentToday !== "string" || typeof saved.spentLifetime !== "string" || !/^[0-9]{1,30}$/.test(saved.spentToday) || !/^[0-9]{1,30}$/.test(saved.spentLifetime)) throw new Error("shape");
        this.#lifetime = BigInt(saved.spentLifetime);
        this.#today = saved.day === this.#day ? BigInt(saved.spentToday) : 0n;
      } catch {
        // A budget file that cannot be read must not turn into "nothing spent yet".
        this.#broken = true;
      }
    }
  }

  #roll(nowMs: number): void {
    const day = dayOf(nowMs);
    if (day !== this.#day) {
      this.#day = day;
      this.#today = 0n;
    }
  }

  check(amount: bigint, nowMs: number): BudgetVerdict {
    this.#roll(nowMs);
    if (this.#broken) return { ok: false, reason: "budget_exhausted" };
    if (this.#lifetime + this.#reserved + amount > this.caps.lifetime) return { ok: false, reason: "budget_exhausted" };
    if (this.#today + this.#reserved + amount > this.caps.daily) return { ok: false, reason: "budget_exhausted_today" };
    return { ok: true };
  }

  /** Holds `amount` for a run that is queued or running. */
  reserve(amount: bigint, nowMs: number): BudgetVerdict {
    const verdict = this.check(amount, nowMs);
    if (verdict.ok) this.#reserved += amount;
    return verdict;
  }

  /** Ends a reservation: `spent` (0 when nothing was signed) is added to the day and the lifetime figures. */
  settle(reserved: bigint, spent: bigint, nowMs: number): void {
    this.#roll(nowMs);
    this.#reserved = this.#reserved >= reserved ? this.#reserved - reserved : 0n;
    if (spent > 0n) {
      this.#today += spent;
      this.#lifetime += spent;
      writePrivateJson(this.file, this.state());
    }
  }

  state(): BudgetState {
    return { day: this.#day, spentToday: this.#today.toString(), spentLifetime: this.#lifetime.toString() };
  }

  /** What a visitor may know: whether paid runs are possible, and the day's remaining amount. */
  view(nowMs: number): { readonly paidRunsPossible: boolean; readonly remainingToday: string; readonly dailyCap: string } {
    this.#roll(nowMs);
    const leftToday = this.caps.daily - this.#today - this.#reserved;
    const leftLifetime = this.caps.lifetime - this.#lifetime - this.#reserved;
    const left = this.#broken ? 0n : leftToday < leftLifetime ? leftToday : leftLifetime;
    return { paidRunsPossible: left > 0n, remainingToday: (left > 0n ? left : 0n).toString(), dailyCap: this.caps.daily.toString() };
  }
}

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
  /** Amounts held for runs that are queued or running, by run id. Written before a run is accepted. */
  readonly reservations?: Readonly<Record<string, string>>;
}

export type BudgetVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "budget_exhausted_today" | "budget_exhausted" | "budget_unavailable" };

const dayOf = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 10);
const AMOUNT = /^[0-9]{1,30}$/;
const RESERVATION_ID = /^[0-9a-f]{12}$/;

/**
 * The spending caps. A paid run reserves its mandate cap before it is accepted, and the reservation is WRITTEN TO
 * DISK first: a crash between signing and settling leaves it in the file, and the next process must resolve it
 * (`unresolved()` / `settle`) before anything else. It is settled to what the requester's own ledger says was spent.
 * If the file cannot be read or written, paid runs stop: an unknown state never turns into "nothing spent yet".
 */
export class Budget {
  #day: string;
  #today: bigint;
  #lifetime: bigint;
  readonly #reservations = new Map<string, bigint>();
  readonly #inherited = new Set<string>();
  #broken = false;
  readonly #write: (file: string, state: BudgetState) => void;

  constructor(private readonly file: string, private readonly caps: { readonly daily: bigint; readonly lifetime: bigint }, nowMs: number, write: (file: string, state: BudgetState) => void = writePrivateJson) {
    this.#write = write;
    this.#day = dayOf(nowMs);
    this.#today = 0n;
    this.#lifetime = 0n;
    if (existsSync(file)) {
      try {
        const saved = JSON.parse(readFileSync(file, "utf8")) as Partial<BudgetState>;
        if (typeof saved.day !== "string" || typeof saved.spentToday !== "string" || typeof saved.spentLifetime !== "string" || !AMOUNT.test(saved.spentToday) || !AMOUNT.test(saved.spentLifetime)) throw new Error("shape");
        const reservations = saved.reservations ?? {};
        if (typeof reservations !== "object" || reservations === null || Array.isArray(reservations)) throw new Error("shape");
        for (const [id, value] of Object.entries(reservations)) {
          if (!RESERVATION_ID.test(id) || typeof value !== "string" || !AMOUNT.test(value)) throw new Error("shape");
          // Left by a process that stopped before settling: counted until the owner of this object resolves it.
          this.#reservations.set(id, BigInt(value));
          this.#inherited.add(id);
        }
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

  #held(): bigint {
    let sum = 0n;
    for (const value of this.#reservations.values()) sum += value;
    return sum;
  }

  #persist(): boolean {
    try {
      this.#write(this.file, this.state());
      return true;
    } catch {
      // What is on disk no longer matches: stop paid runs until an operator looks.
      this.#broken = true;
      return false;
    }
  }

  check(amount: bigint, nowMs: number): BudgetVerdict {
    this.#roll(nowMs);
    if (this.#broken) return { ok: false, reason: "budget_unavailable" };
    const held = this.#held();
    if (this.#lifetime + held + amount > this.caps.lifetime) return { ok: false, reason: "budget_exhausted" };
    if (this.#today + held + amount > this.caps.daily) return { ok: false, reason: "budget_exhausted_today" };
    return { ok: true };
  }

  /** Holds `amount` for run `id`, durably. The run may only be accepted when this answers ok. */
  reserve(id: string, amount: bigint, nowMs: number): BudgetVerdict {
    const verdict = this.check(amount, nowMs);
    if (!verdict.ok) return verdict;
    if (!RESERVATION_ID.test(id) || this.#reservations.has(id)) return { ok: false, reason: "budget_unavailable" };
    this.#reservations.set(id, amount);
    if (!this.#persist()) {
      this.#reservations.delete(id);
      return { ok: false, reason: "budget_unavailable" };
    }
    return verdict;
  }

  /** Reservations a previous process left unsettled (run id and amount). */
  unresolved(): { readonly id: string; readonly amount: bigint }[] {
    return [...this.#inherited].map((id) => ({ id, amount: this.#reservations.get(id) ?? 0n }));
  }

  /** Ends the reservation of run `id`: `spent` (0 when nothing was reserved or signed) is added to the day and lifetime figures. */
  settle(id: string, spent: bigint, nowMs: number): void {
    this.#roll(nowMs);
    const had = this.#reservations.delete(id);
    this.#inherited.delete(id);
    // Nothing held and nothing spent (the free scenario): there is nothing to write.
    if (!had && spent <= 0n) return;
    if (spent > 0n) {
      this.#today += spent;
      this.#lifetime += spent;
    }
    this.#persist();
  }

  state(): BudgetState {
    const reservations: Record<string, string> = {};
    for (const [id, value] of this.#reservations) reservations[id] = value.toString();
    return { day: this.#day, spentToday: this.#today.toString(), spentLifetime: this.#lifetime.toString(), reservations };
  }

  /** What a visitor may know: whether paid runs are possible, and the day's remaining amount. */
  view(nowMs: number): { readonly paidRunsPossible: boolean; readonly remainingToday: string; readonly dailyCap: string } {
    this.#roll(nowMs);
    const held = this.#held();
    const leftToday = this.caps.daily - this.#today - held;
    const leftLifetime = this.caps.lifetime - this.#lifetime - held;
    const left = this.#broken ? 0n : leftToday < leftLifetime ? leftToday : leftLifetime;
    return { paidRunsPossible: left > 0n, remainingToday: (left > 0n ? left : 0n).toString(), dailyCap: this.caps.daily.toString() };
  }
}

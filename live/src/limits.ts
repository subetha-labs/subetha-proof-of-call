/**
 * Cost and abuse controls of the public demo: how many runs one address and everyone together may start, and how
 * much of the team's test funds a day and the whole deployment may spend. All amounts are in the asset's smallest
 * unit. Nothing here talks to the network.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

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
  /**
   * The latest accounting day (UTC, `YYYY-MM-DD`) that has been durably recorded: a high-water mark, written with
   * every reservation and settlement. `spentToday` belongs to it. It only moves forward; while the clock shows an
   * earlier day, paid runs are refused. (A later day that was only looked at — a status read with nothing
   * reserved or settled — is held in memory and is not written; a restart then starts again from the recorded day.
   * That cannot hand an allowance out twice: every reservation and settlement records its day.)
   */
  readonly day: string;
  readonly spentToday: string;
  readonly spentLifetime: string;
  /** Amounts held for runs that are queued or running, by run id. Written before a run is accepted. */
  readonly reservations?: Readonly<Record<string, string>>;
}

export type BudgetVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "budget_exhausted_today" | "budget_exhausted" | "budget_unavailable" };

/**
 * Why paid runs are off, when they are:
 * `missing` = there is no budget file (it must be created explicitly, once; see `initializeBudget`);
 * `unreadable` = the file exists and is not a valid budget (it is left exactly as it is, for the operator);
 * `unwritable` = a write failed, so what is on disk no longer matches;
 * `clock_behind` = the clock shows a day before the latest day this budget has seen.
 */
export type BudgetTrouble = "missing" | "unreadable" | "unwritable" | "clock_behind";

const dayOf = (nowMs: number): string => new Date(nowMs).toISOString().slice(0, 10);
const AMOUNT = /^[0-9]{1,30}$/;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
/** A scenario run's id (12 hex characters) or an agent task's id (24). Both spend from this one budget. */
const RESERVATION_ID = /^(?:[0-9a-f]{12}|[0-9a-f]{24})$/;

interface Loaded {
  readonly day: string;
  readonly today: bigint;
  readonly lifetime: bigint;
  readonly reservations: ReadonlyMap<string, bigint>;
}

/** Reads and validates a whole budget file. Nothing is taken from a file that is not valid in every part. */
function parseBudget(text: string): Loaded | undefined {
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return undefined;
  const { day, spentToday, spentLifetime, reservations } = saved as Record<string, unknown>;
  // A real calendar day: `Date` would turn 2026-02-30 into March 2, so the parsed day must read back as written.
  if (typeof day !== "string" || !DAY.test(day)) return undefined;
  const parsedDay = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(parsedDay) || new Date(parsedDay).toISOString().slice(0, 10) !== day) return undefined;
  if (typeof spentToday !== "string" || !AMOUNT.test(spentToday) || typeof spentLifetime !== "string" || !AMOUNT.test(spentLifetime)) return undefined;
  const held = new Map<string, bigint>();
  if (reservations !== undefined) {
    if (typeof reservations !== "object" || reservations === null || Array.isArray(reservations)) return undefined;
    for (const [id, value] of Object.entries(reservations)) {
      if (!RESERVATION_ID.test(id) || typeof value !== "string" || !AMOUNT.test(value)) return undefined;
      held.set(id, BigInt(value));
    }
  }
  const today = BigInt(spentToday);
  const lifetime = BigInt(spentLifetime);
  if (today > lifetime) return undefined;
  return { day, today, lifetime, reservations: held };
}

export type InitResult = { readonly ok: true } | { readonly ok: false; readonly reason: "budget_exists" | "data_directory_in_use" | "write_failed" };

/**
 * Creates the budget file of a NEW deployment: zero spent, no reservations. It refuses when a budget file exists, and
 * when the data directory already holds runs or working files — then the file was lost, not never there, and
 * starting from zero would hand the whole lifetime cap out again.
 */
export function initializeBudget(dataDir: string, nowMs: number, write: (file: string, state: BudgetState) => void = writePrivateJson): InitResult {
  const file = path.join(dataDir, "budget.json");
  if (existsSync(file)) return { ok: false, reason: "budget_exists" };
  for (const name of ["runs", "work", "evidence", "recovery", "agent-work", "tasks", "hire"]) {
    const dir = path.join(dataDir, name);
    try {
      if (existsSync(dir) && readdirSync(dir).length > 0) return { ok: false, reason: "data_directory_in_use" };
    } catch {
      return { ok: false, reason: "data_directory_in_use" };
    }
  }
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    write(file, { day: dayOf(nowMs), spentToday: "0", spentLifetime: "0", reservations: {} });
    return { ok: true };
  } catch {
    return { ok: false, reason: "write_failed" };
  }
}

/**
 * The spending caps. A paid run reserves its mandate cap before it is accepted, and the reservation is WRITTEN TO
 * DISK first: a crash between signing and settling leaves it in the file, and the next process must resolve it
 * (`unresolved()` / `settle`) before anything else. It is settled to what the requester's own ledger says was spent.
 *
 * An unknown state never turns into "nothing spent yet":
 * - no file → paid runs are off until the file is created explicitly (`initializeBudget`);
 * - a file that is not valid in every part → paid runs are off, and the file is never rewritten or reconciled;
 * - a failed write → paid runs are off;
 * - a clock that shows a day before the latest day seen → paid runs are off, and the day's figure is kept.
 */
export class Budget {
  #day: string;
  #today = 0n;
  #lifetime = 0n;
  readonly #reservations = new Map<string, bigint>();
  readonly #inherited = new Set<string>();
  #trouble: Exclude<BudgetTrouble, "clock_behind"> | undefined;
  #behind = false;
  readonly #write: (file: string, state: BudgetState) => void;

  constructor(private readonly file: string, private readonly caps: { readonly daily: bigint; readonly lifetime: bigint }, nowMs: number, write: (file: string, state: BudgetState) => void = writePrivateJson) {
    this.#write = write;
    this.#day = dayOf(nowMs);
    if (!existsSync(file)) {
      this.#trouble = "missing";
      return;
    }
    let loaded: Loaded | undefined;
    try {
      loaded = parseBudget(readFileSync(file, "utf8"));
    } catch {
      loaded = undefined;
    }
    if (loaded === undefined) {
      // Nothing of the file is used, and nothing will be written over it.
      this.#trouble = "unreadable";
      return;
    }
    this.#day = loaded.day;
    this.#today = loaded.today;
    this.#lifetime = loaded.lifetime;
    for (const [id, amount] of loaded.reservations) {
      // Left by a process that stopped before settling: counted until the owner of this object resolves it.
      this.#reservations.set(id, amount);
      this.#inherited.add(id);
    }
    this.#roll(nowMs);
  }

  /** Moves the day mark forward only. A clock that shows an earlier day changes nothing and turns paid runs off. */
  #roll(nowMs: number): void {
    const day = dayOf(nowMs);
    if (day > this.#day) {
      this.#day = day;
      this.#today = 0n;
      this.#behind = false;
    } else {
      this.#behind = day < this.#day;
    }
  }

  #held(): bigint {
    let sum = 0n;
    for (const value of this.#reservations.values()) sum += value;
    return sum;
  }

  #persist(): boolean {
    if (this.#trouble !== undefined) return false;
    try {
      this.#write(this.file, this.state());
      return true;
    } catch {
      // What is on disk no longer matches: stop paid runs until an operator looks.
      this.#trouble = "unwritable";
      return false;
    }
  }

  /** Why paid runs are off right now, or undefined when the budget is usable. */
  trouble(nowMs: number): BudgetTrouble | undefined {
    if (this.#trouble !== undefined) return this.#trouble;
    this.#roll(nowMs);
    return this.#behind ? "clock_behind" : undefined;
  }

  check(amount: bigint, nowMs: number): BudgetVerdict {
    if (this.trouble(nowMs) !== undefined) return { ok: false, reason: "budget_unavailable" };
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

  /** Reservations a previous process left unsettled (run id and amount). Empty when the file could not be used. */
  unresolved(): { readonly id: string; readonly amount: bigint }[] {
    if (this.#trouble === "missing" || this.#trouble === "unreadable") return [];
    return [...this.#inherited].map((id) => ({ id, amount: this.#reservations.get(id) ?? 0n }));
  }

  /**
   * Ends the reservation of run `id`: `spent` (0 when nothing was reserved or signed) is added to the day and
   * lifetime figures. The spending is attributed to the day mark even if the clock is behind it. With a missing or
   * unreadable file this does nothing at all: such a file is never written.
   *
   * Answers whether the settlement is on disk (or there was nothing to write). `false` means the file still holds
   * the reservation as it was: whoever keeps the evidence that settles it must go on keeping it.
   */
  settle(id: string, spent: bigint, nowMs: number): boolean {
    if (this.#trouble === "missing" || this.#trouble === "unreadable") return false;
    this.#roll(nowMs);
    const had = this.#reservations.delete(id);
    this.#inherited.delete(id);
    // Nothing held and nothing spent (the free scenario): there is nothing to write.
    if (!had && spent <= 0n) return true;
    if (spent > 0n) {
      this.#today += spent;
      this.#lifetime += spent;
    }
    return this.#persist();
  }

  state(): BudgetState {
    const reservations: Record<string, string> = {};
    for (const [id, value] of this.#reservations) reservations[id] = value.toString();
    return { day: this.#day, spentToday: this.#today.toString(), spentLifetime: this.#lifetime.toString(), reservations };
  }

  /** What a visitor may know: whether paid runs are possible, and the day's remaining amount. */
  view(nowMs: number): { readonly paidRunsPossible: boolean; readonly remainingToday: string; readonly dailyCap: string } {
    const off = this.trouble(nowMs) !== undefined;
    const held = this.#held();
    const leftToday = this.caps.daily - this.#today - held;
    const leftLifetime = this.caps.lifetime - this.#lifetime - held;
    const left = off ? 0n : leftToday < leftLifetime ? leftToday : leftLifetime;
    return { paidRunsPossible: left > 0n, remainingToday: (left > 0n ? left : 0n).toString(), dailyCap: this.caps.daily.toString() };
  }
}

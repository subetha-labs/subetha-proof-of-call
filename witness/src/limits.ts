/**
 * Per-principal and per-IP rate limits of the gateway (design 4.2 step 2, X-7), and the execution slots of 4.5
 * (cut-able). In memory: a restart forgets both (slots then simply expire; their tickets are not re-taken).
 */
import { randomBytes } from "node:crypto";

export class SlidingLimiter {
  readonly #hits = new Map<string, number[]>();
  constructor(private readonly limit: number, private readonly windowMs: number) {}

  /** Records a hit for every key when all are within the limit; otherwise records nothing and says how long to wait. */
  take(keys: readonly string[], nowMs: number): { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number } {
    let wait = 0;
    for (const key of keys) {
      const hits = (this.#hits.get(key) ?? []).filter((at) => at > nowMs - this.windowMs);
      this.#hits.set(key, hits);
      if (hits.length >= this.limit) wait = Math.max(wait, hits[0]! + this.windowMs - nowMs);
    }
    if (wait > 0) return { ok: false, retryAfterMs: wait };
    for (const key of keys) this.#hits.get(key)!.push(nowMs);
    if (this.#hits.size > 10_000) for (const [key, hits] of this.#hits) if (hits.every((at) => at <= nowMs - this.windowMs)) this.#hits.delete(key);
    return { ok: true };
  }
}

export interface Slot {
  readonly slotId: string;
  readonly principalId: string;
  readonly profileId: string;
  readonly requestId: string;
  readonly ticket: string;
  readonly expiresAtMs: number;
}

/** Single-use slots bound to principal, profile and quote request id; at most one outstanding per principal. */
export class SlotBook {
  readonly #slots = new Map<string, Slot>();

  constructor(private readonly release: (ticket: string) => void) {}

  /** Releases the tickets of expired slots. */
  sweep(nowMs: number): void {
    for (const [id, slot] of this.#slots) {
      if (slot.expiresAtMs <= nowMs) {
        this.#slots.delete(id);
        this.release(slot.ticket);
      }
    }
  }

  hasOutstanding(principalId: string, nowMs: number): boolean {
    this.sweep(nowMs);
    for (const slot of this.#slots.values()) if (slot.principalId === principalId) return true;
    return false;
  }

  add(input: Omit<Slot, "slotId">): Slot {
    const slot = { ...input, slotId: randomBytes(16).toString("hex") };
    this.#slots.set(slot.slotId, slot);
    return slot;
  }

  peek(slotId: string, nowMs: number): Slot | undefined {
    this.sweep(nowMs);
    return this.#slots.get(slotId);
  }

  /** Consumes the slot; its ticket now belongs to the caller (it moves into the published record, 4.5). */
  consume(slotId: string): Slot | undefined {
    const slot = this.#slots.get(slotId);
    this.#slots.delete(slotId);
    return slot;
  }
}

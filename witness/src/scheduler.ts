/**
 * The reservation contract of design 4.5: capacity is owned by the scheduler. `reserve` hands out a ticket or `full`;
 * a ticketed job is always accepted by `enqueue`; `release` returns the ticket. Jobs run strictly one at a time (one
 * proof at a time on the host, X-7), in FIFO order.
 *
 * A ticket is held by an outstanding slot or by a non-terminal execution record; the gateway releases it in the same
 * step that publishes a terminal state. A job's completion does not release its ticket by itself.
 */
import { randomBytes } from "node:crypto";

import type { Scheduler } from "../../packages/protocol/src/witness.js";

export interface FifoSchedulerOptions {
  /** `WITNESS_CAPACITY`: tickets outstanding at most (initially 2: one running proof, one waiting). */
  readonly capacity: number;
  /** Called with any error a job throws (the job itself is expected to record its own outcome). */
  readonly onJobError?: (error: unknown) => void;
}

export class FifoScheduler implements Scheduler {
  readonly #capacity: number;
  readonly #tickets = new Map<string, "witness" | "live">();
  readonly #queue: { readonly ticket: string; readonly job: () => Promise<void> }[] = [];
  readonly #onJobError: (error: unknown) => void;
  #running = false;
  #admitting = true;
  #fenced = false;
  #idle: (() => void)[] = [];
  #capacityWaiters: (() => void)[] = [];

  constructor(options: FifoSchedulerOptions) {
    if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) throw new Error("scheduler capacity must be a positive integer");
    this.#capacity = options.capacity;
    this.#onJobError = options.onJobError ?? (() => undefined);
  }

  reserve(kind: "witness" | "live"): { readonly ticket: string } | "full" {
    if (!this.#admitting || this.#tickets.size >= this.#capacity) return "full";
    const ticket = randomBytes(12).toString("hex");
    this.#tickets.set(ticket, kind);
    return { ticket };
  }

  /**
   * Recovery only (design 5.3): re-takes a unit for a non-terminal record found at startup, before any new admission.
   * Not subject to the admission switch (the record already exists); still bounded by the capacity.
   */
  reserveRecovered(): { readonly ticket: string } | "full" {
    if (this.#fenced || this.#tickets.size >= this.#capacity) return "full";
    const ticket = randomBytes(12).toString("hex");
    this.#tickets.set(ticket, "witness");
    return { ticket };
  }

  enqueue(ticket: string, job: () => Promise<void>): void {
    // The contract: a ticketed job is never refused. An unknown ticket is a programming error, not a capacity answer.
    if (!this.#tickets.has(ticket)) throw new Error("enqueue without a held ticket");
    // Fenced: accepted and dropped (never run); restart recovery owns the record.
    if (this.#fenced) return;
    this.#queue.push({ ticket, job });
    this.#pump();
  }

  release(ticket: string): void {
    if (this.#tickets.delete(ticket)) this.#wakeCapacity();
  }

  /**
   * Resolves at the next change that may let a `reserve` succeed or makes waiting pointless: a ticket released, or a
   * fence. The live service's lab step waits on this (D1-A shared binding) instead of polling.
   */
  whenCapacity(): Promise<void> {
    return new Promise((resolve) => this.#capacityWaiters.push(resolve));
  }

  #wakeCapacity(): void {
    const waiting = this.#capacityWaiters;
    this.#capacityWaiters = [];
    for (const resolve of waiting) resolve();
  }

  holds(ticket: string): boolean {
    return this.#tickets.has(ticket);
  }

  stopAdmission(): void {
    this.#admitting = false;
  }

  /**
   * Fatal stop (an executor group not confirmed gone, or store durability unknown): nothing more is dispatched, the
   * queue is dropped (its records stay non-terminal on disk for restart recovery, 5.3), and no ticket is handed out.
   */
  fence(): void {
    this.#fenced = true;
    this.#admitting = false;
    this.#queue.length = 0;
    if (!this.#running) this.#pump();
    this.#wakeCapacity();
  }

  get fenced(): boolean {
    return this.#fenced;
  }

  get outstanding(): number {
    return this.#tickets.size;
  }

  drain(): Promise<void> {
    if (!this.#running && this.#queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idle.push(resolve));
  }

  #pump(): void {
    if (this.#running) return;
    const next = this.#fenced ? undefined : this.#queue.shift();
    if (next === undefined) {
      const waiting = this.#idle;
      this.#idle = [];
      for (const resolve of waiting) resolve();
      return;
    }
    this.#running = true;
    // A later turn, so `enqueue` returns before the job starts.
    setImmediate(() => {
      void (async () => {
        try {
          // A job dispatched before a fence but not yet started never runs.
          if (!this.#fenced) await next.job();
        } catch (error) {
          this.#onJobError(error);
        } finally {
          this.#running = false;
          this.#pump();
        }
      })();
    });
  }
}

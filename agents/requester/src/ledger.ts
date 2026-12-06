import { closeSync, existsSync, fsyncSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import type { InboundRecord } from "../../../packages/protocol/src/index.js";
import { fsHooks, writeAll } from "../../../packages/runtime/src/fsutil.js";

import type { LedgerSummary } from "./policy.js";

/**
 * The requester's append-only ledger (design section 3.6). One JSON object per line; each append is fsynced before
 * the caller takes the next step. A reservation is written before signing and is never removed.
 */
export type LedgerEvent =
  | { readonly type: "mandate_created"; readonly taskId: string }
  | { readonly type: "call_refused"; readonly reason: string; readonly host?: string; readonly path?: string }
  | { readonly type: "call_reserved"; readonly callNumber: number; readonly orderId: string; readonly intentSha256: string; readonly quoteId: string; readonly paymentId: string; readonly total: string; readonly upstream: string; readonly routerFee: string; /** Worker-executor calls only: the mode the call was planned in (the call record's `planned` must agree). */ readonly planned?: "worker-executor" }
  | { readonly type: "call_signed"; readonly callNumber: number }
  /**
   * `inboundPayment`: on the purchase lines of a call paid in zUSDC only, from the signature on (every outcome but
   * `not_signed`) — the payment record of the call exactly as `call.json` holds it (requester-executor design 6,
   * 14.3: where the payment went). Absent on every line of a USDC call. `outcome` is free text in this type; among its
   * values is `not_released` (design 14.9: a signed authorization that was not released to the Router), written by
   * the recipient check when one is configured.
   */
  | { readonly type: "call_purchase"; readonly callNumber: number; readonly outcome: string; readonly reason?: string; readonly inboundPayment?: InboundRecord }
  | { readonly type: "call_handed_over"; readonly callNumber: number }
  /**
   * Witness design 6.1: the durable execution request. `requested` is written before the request is sent; the
   * outcome (`started`, `exists`, `unknown`, `refused`) after the answer. Never a second purchase.
   */
  | { readonly type: "call_execution"; readonly callNumber: number; readonly outcome: "requested" | "started" | "exists" | "unknown" | "refused"; readonly idempotencyKey: string; readonly reason?: string }
  /** `attributed`: worker-executor calls only (worker-executor design 8.4) — the second predicate, "worker attributed". */
  | { readonly type: "call_verdict"; readonly callNumber: number; readonly orderId: string; readonly verified: boolean; readonly unverifiedReason?: string; readonly routerStatus?: string; readonly attributed?: boolean };

export type LedgerLine = LedgerEvent & { readonly at: string };

const DECIMAL = /^(0|[1-9][0-9]{0,29})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class LedgerCorruptError extends Error {
  constructor(line: number) {
    super(`ledger line ${line} is unreadable`);
  }
}

/** Reads every line. A line that does not parse stops everything: the budget cannot be trusted from a damaged ledger. */
export function readLedger(file: string): LedgerLine[] {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n");
  const out: LedgerLine[] = [];
  lines.forEach((text, index) => {
    if (text === "") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new LedgerCorruptError(index + 1);
    }
    if (!isRecord(parsed) || typeof parsed["type"] !== "string" || typeof parsed["at"] !== "string") throw new LedgerCorruptError(index + 1);
    if (parsed["type"] === "call_reserved" && (typeof parsed["total"] !== "string" || !DECIMAL.test(parsed["total"]) || typeof parsed["orderId"] !== "string" || !Number.isSafeInteger(parsed["callNumber"]))) {
      throw new LedgerCorruptError(index + 1);
    }
    out.push(parsed as unknown as LedgerLine);
  });
  return out;
}

/**
 * Appends one event durably: the whole line is written (short writes are continued), the file is fsynced, and when
 * this append created the ledger file its directory is fsynced too, so the first reservation of a new home survives
 * a crash. Throws if any of that fails: the caller must then stop (nothing is signed after a failed append).
 */
export function appendLedger(file: string, event: LedgerEvent, now: () => number = Date.now): void {
  const line = Buffer.from(`${JSON.stringify({ ...event, at: new Date(now()).toISOString() })}\n`, "utf8");
  const created = !existsSync(file);
  const fd = openSync(file, "a", 0o600);
  try {
    writeAll(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (created) fsHooks.fsyncDir(path.dirname(file));
}

/** Budget view: consumed = sum of reserved totals; calls = number of reservations. Reservations are never returned. */
export function summarize(lines: readonly LedgerLine[]): LedgerSummary & { readonly verifiedOrderIds: ReadonlySet<string> } {
  let consumed = 0n;
  let calls = 0;
  const usedOrderIds = new Set<string>();
  const verifiedOrderIds = new Set<string>();
  for (const line of lines) {
    if (line.type === "call_reserved") {
      consumed += BigInt(line.total);
      calls += 1;
      usedOrderIds.add(line.orderId);
    } else if (line.type === "call_verdict" && line.verified) {
      verifiedOrderIds.add(line.orderId);
    }
  }
  return { consumed, calls, usedOrderIds, verifiedOrderIds };
}

/** The reservation of one call, if any. */
export function reservationOf(lines: readonly LedgerLine[], callNumber: number): Extract<LedgerLine, { type: "call_reserved" }> | undefined {
  return lines.find((line): line is Extract<LedgerLine, { type: "call_reserved" }> => line.type === "call_reserved" && line.callNumber === callNumber);
}

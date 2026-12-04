import { createHash } from "node:crypto";

const DOMAIN = "subetha-proof-of-call-v1";

/** 4-byte big-endian length prefix followed by the bytes. */
function lp(bytes: Uint8Array): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([head, Buffer.from(bytes)]);
}

/**
 * `order_id` for one call of one task (design section 4, requirements FR-D2).
 *
 * The lab binary reads `order_id` as a canonical field element, so the upper 16 bytes are zero and only the lower
 * 16 bytes carry the derived value. Returns 64 lowercase hex characters.
 */
export function deriveOrderId(taskId: string, callNumber: number, random16: Uint8Array): string {
  if (taskId.length === 0) throw new Error("taskId must not be empty");
  if (!Number.isSafeInteger(callNumber) || callNumber < 1) throw new Error("callNumber must be a positive integer");
  if (random16.length !== 16) throw new Error("random16 must be exactly 16 bytes");
  const digest = createHash("sha256")
    .update(lp(Buffer.from(DOMAIN, "utf8")))
    .update(lp(Buffer.from(taskId, "utf8")))
    .update(lp(Buffer.from(String(callNumber), "utf8")))
    .update(lp(random16))
    .digest();
  return `${"0".repeat(32)}${digest.subarray(0, 16).toString("hex")}`;
}

export const ORDER_ID_PATTERN = /^0{32}[0-9a-f]{32}$/;

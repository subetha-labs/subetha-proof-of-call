/**
 * Durability of the requester's records: complete writes after short writes, and directory syncs when a file is
 * created or renamed. The low-level operations are observed through `fsHooks`; the real ones run underneath unless a
 * test replaces them to simulate a short or failing write.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { appendLedger, readLedger } from "../agents/requester/src/ledger.js";
import { fsHooks, writeAll, writePrivate } from "../packages/runtime/src/fsutil.js";

let root: string;
const realWrite = fsHooks.write.bind(fsHooks);
const reserved = (callNumber: number) => ({ type: "call_reserved", callNumber, orderId: `${"0".repeat(32)}${String(callNumber).padStart(32, "a")}`, intentSha256: "ab".repeat(32), quoteId: "q", paymentId: "p", total: "11000", upstream: "10000", routerFee: "1000" }) as const;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-durable-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("writeAll", () => {
  it("continues after short writes until every byte is written", () => {
    const sizes: number[] = [];
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => {
      sizes.push(length);
      return realWrite(fd, bytes, offset, Math.min(length, 7));
    });
    const file = path.join(root, "ledger.jsonl");
    appendLedger(file, reserved(1), () => 1_000);
    expect(sizes.length).toBeGreaterThan(5);
    const lines = readLedger(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ type: "call_reserved", total: "11000", at: "1970-01-01T00:00:01.000Z" });
    expect(readFileSync(file, "utf8").endsWith("}\n")).toBe(true);
  });

  it("throws when a write makes no progress, instead of reporting success", () => {
    vi.spyOn(fsHooks, "write").mockReturnValue(0);
    expect(() => appendLedger(path.join(root, "ledger.jsonl"), reserved(1))).toThrow("write made no progress");
    expect(() => writePrivate(path.join(root, "x.json"), "abc")).toThrow("write made no progress");
    expect(existsSync(path.join(root, "x.json"))).toBe(false);
    expect(readdirSync(root).filter((name) => name.startsWith("x.json"))).toEqual([]);
  });

  it("throws on an impossible write count", () => {
    vi.spyOn(fsHooks, "write").mockReturnValue(1_000_000);
    expect(() => writeAll(0, new Uint8Array(3))).toThrow("write made no progress");
  });
});

describe("appendLedger", () => {
  it("syncs the directory when the append creates the ledger, and not on later appends", () => {
    const synced: string[] = [];
    const realSync = fsHooks.fsyncDir.bind(fsHooks);
    vi.spyOn(fsHooks, "fsyncDir").mockImplementation((dir) => {
      // At sync time the new file must already be there with its full line.
      expect(readLedger(path.join(dir, "ledger.jsonl"))).toHaveLength(1);
      synced.push(dir);
      realSync(dir);
    });
    const file = path.join(root, "ledger.jsonl");
    appendLedger(file, reserved(1));
    expect(synced).toEqual([root]);
    appendLedger(file, reserved(2));
    expect(synced).toEqual([root]);
    expect(readLedger(file)).toHaveLength(2);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("fails the append when the directory of a newly created ledger cannot be synced", () => {
    vi.spyOn(fsHooks, "fsyncDir").mockImplementation(() => {
      throw new Error("EIO");
    });
    expect(() => appendLedger(path.join(root, "ledger.jsonl"), reserved(1))).toThrow("EIO");
  });
});

describe("writePrivate", () => {
  it("writes everything through short writes, then syncs the parent directory after the rename", () => {
    vi.spyOn(fsHooks, "write").mockImplementation((fd, bytes, offset, length) => realWrite(fd, bytes, offset, Math.min(length, 3)));
    const synced: string[] = [];
    const file = path.join(root, "call.json");
    const body = JSON.stringify({ value: "x".repeat(200) });
    const realSync = fsHooks.fsyncDir.bind(fsHooks);
    vi.spyOn(fsHooks, "fsyncDir").mockImplementation((dir) => {
      // The rename has happened: the final name holds the whole content and no temp file is left.
      expect(readFileSync(file, "utf8")).toBe(body);
      expect(readdirSync(dir)).toEqual(["call.json"]);
      synced.push(dir);
      realSync(dir);
    });
    writePrivate(file, body);
    expect(synced).toEqual([root]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("syncs the directory again when it replaces an existing file", () => {
    const spy = vi.spyOn(fsHooks, "fsyncDir");
    const file = path.join(root, "call.json");
    writePrivate(file, "one");
    writePrivate(file, "two");
    expect(spy).toHaveBeenCalledTimes(2);
    expect(readFileSync(file, "utf8")).toBe("two");
  });
});

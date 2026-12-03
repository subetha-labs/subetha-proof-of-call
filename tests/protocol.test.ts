import { describe, expect, it } from "vitest";

import { deriveOrderId, ORDER_ID_PATTERN, parseHandoff, parseMandate, parseTask, parseWorkResult, sameApi } from "../packages/protocol/src/index.js";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = "0x9014000000000000000000000000000000006fE1";

export function mandateDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: "subetha-mandate-v1",
    taskId: "task-1",
    worker: "agent-b",
    profileId: "priv-a-x402-get",
    inbound: { network: "eip155:84532", asset: USDC },
    allow: [{ method: "GET", host: "api.example.com", path: "/v1/price", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }],
    perCallMaxTotal: "12000",
    totalMax: "30000",
    maxCalls: 3,
    acceptTlsModes: ["proxy"],
    createdAtMs: 1_000,
    expiresAtMs: 601_000,
    ...overrides,
  };
}

describe("order_id derivation", () => {
  const random = new Uint8Array(16).fill(7);

  it("has zero upper 16 bytes and matches the lab's canonical form", () => {
    const id = deriveOrderId("task-1", 1, random);
    expect(id).toMatch(ORDER_ID_PATTERN);
    expect(id).toHaveLength(64);
    expect(id.slice(0, 32)).toBe("0".repeat(32));
  });

  it("is deterministic and changes with every input", () => {
    const base = deriveOrderId("task-1", 1, random);
    expect(deriveOrderId("task-1", 1, random)).toBe(base);
    expect(deriveOrderId("task-2", 1, random)).not.toBe(base);
    expect(deriveOrderId("task-1", 2, random)).not.toBe(base);
    expect(deriveOrderId("task-1", 1, new Uint8Array(16).fill(8))).not.toBe(base);
  });

  it("length-prefixes its inputs (no ambiguity between task id and call number)", () => {
    expect(deriveOrderId("task-1", 11, random)).not.toBe(deriveOrderId("task-11", 1, random));
  });

  it("rejects malformed inputs", () => {
    expect(() => deriveOrderId("", 1, random)).toThrow();
    expect(() => deriveOrderId("task-1", 0, random)).toThrow();
    expect(() => deriveOrderId("task-1", 1.5, random)).toThrow();
    expect(() => deriveOrderId("task-1", 1, new Uint8Array(15))).toThrow();
  });
});

describe("mandate", () => {
  it("accepts a well-formed mandate", () => {
    const parsed = parseMandate(mandateDoc());
    expect(parsed.ok).toBe(true);
  });

  const bad: Array<[string, Record<string, unknown>]> = [
    ["unknown key", { extra: 1 }],
    ["wrong version", { version: "v0" }],
    ["empty allow", { allow: [] }],
    ["uppercase host", { allow: [{ method: "GET", host: "API.example.com", path: "/v1/price", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "1" } }] }],
    ["ip literal host", { allow: [{ method: "GET", host: "127.0.0.1", path: "/", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "1" } }] }],
    ["path with query", { allow: [{ method: "GET", host: "api.example.com", path: "/v1/price?x=1", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "1" } }] }],
    ["POST", { allow: [{ method: "POST", host: "api.example.com", path: "/v1/price", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "1" } }] }],
    ["zero upstream cap", { allow: [{ method: "GET", host: "api.example.com", path: "/v1/price", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "0" } }] }],
    ["per-call above total", { perCallMaxTotal: "40000" }],
    ["leading zero amount", { totalMax: "030000" }],
    ["zero calls", { maxCalls: 0 }],
    ["unknown tls mode", { acceptTlsModes: ["proxy", "direct"] }],
    ["duplicate tls mode", { acceptTlsModes: ["proxy", "proxy"] }],
    ["expiry before creation", { expiresAtMs: 500 }],
  ];
  for (const [name, overrides] of bad) {
    it(`rejects: ${name}`, () => {
      expect(parseMandate(mandateDoc(overrides)).ok).toBe(false);
    });
  }

  it("rejects duplicate allowed APIs", () => {
    const entry = (mandateDoc()["allow"] as unknown[])[0];
    expect(parseMandate(mandateDoc({ allow: [entry, entry] })).ok).toBe(false);
  });
});

describe("task, hand-off package and work result", () => {
  const api = { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" };
  const handoff = {
    version: "subetha-handoff-v1",
    taskId: "task-1",
    callNumber: 1,
    api,
    tls: { mode: "proxy", trust: "mozilla" },
    verifier: { address: "127.0.0.1:41234" },
    finalOrderFile: "order_final.json",
    deadlines: { credentialExpiresAt: 10, sessionBy: 20, returnBundleBy: 30 },
  };

  it("accepts a well-formed task and rejects a non-443 port", () => {
    expect(parseTask({ version: "subetha-task-v1", taskId: "task-1", instruction: "report the price", api }).ok).toBe(true);
    expect(parseTask({ version: "subetha-task-v1", taskId: "task-1", instruction: "x", api: { ...api, port: 8443 } }).ok).toBe(false);
  });

  it("accepts a well-formed hand-off package", () => {
    expect(parseHandoff(handoff).ok).toBe(true);
  });

  it("rejects a non-loopback Verifier address", () => {
    expect(parseHandoff({ ...handoff, verifier: { address: "10.0.0.5:41234" } }).ok).toBe(false);
    expect(parseHandoff({ ...handoff, verifier: { address: "verifier.example.com:443" } }).ok).toBe(false);
    expect(parseHandoff({ ...handoff, verifier: { address: "127.0.0.1:70000" } }).ok).toBe(false);
  });

  it("rejects a final-order file name that escapes the directory", () => {
    expect(parseHandoff({ ...handoff, finalOrderFile: "../order_final.json" }).ok).toBe(false);
    expect(parseHandoff({ ...handoff, finalOrderFile: "/etc/passwd" }).ok).toBe(false);
  });

  it("rejects extra keys in the hand-off package (nothing secret may ride along)", () => {
    expect(parseHandoff({ ...handoff, ownerKey: "x" }).ok).toBe(false);
  });

  it("accepts a work result with and without a bundle", () => {
    const result = { version: "subetha-work-result-v1", taskId: "task-1", callNumber: 1, deliverable: { text: "ETH is 1", responseSha256: "a".repeat(64) } };
    expect(parseWorkResult(result).ok).toBe(true);
    expect(parseWorkResult({ ...result, bundleFile: "bundle.json" }).ok).toBe(true);
  });

  it("rejects a work result that carries a self-reported status", () => {
    const result = { version: "subetha-work-result-v1", taskId: "task-1", callNumber: 1, deliverable: { text: "done" }, status: "success" };
    expect(parseWorkResult(result).ok).toBe(false);
  });

  it("rejects a bundle file name with a path", () => {
    const result = { version: "subetha-work-result-v1", taskId: "task-1", callNumber: 1, deliverable: { text: "x" }, bundleFile: "../../bundle.json" };
    expect(parseWorkResult(result).ok).toBe(false);
  });

  it("compares API targets field by field", () => {
    const a = { method: "GET", host: "api.example.com", port: 443, path: "/v1/price" } as const;
    expect(sameApi(a, { ...a })).toBe(true);
    expect(sameApi(a, { ...a, path: "/v1/other" })).toBe(false);
    expect(sameApi(a, { ...a, host: "evil.example.com" })).toBe(false);
  });
});

/**
 * Router facts adapter (design 4.3 (b), T3a) against a fetch double shaped like the Router's caller-authorized
 * `GET /v1/purchases/{id}` and the T3b loopback facts read.
 */
import { describe, expect, it } from "vitest";

import { httpRouterFacts, isLoopbackVerifier, parsePurchaseFacts, RouterFactsUnavailable } from "../../witness/src/router-facts.js";

const PID = "0f8c2d1e-1111-4222-8333-944455556666";
const OWNER = { principalId: "judge", token: "judge-token", ownerKey: "owner-key-1" };
const OPERATOR = { principalId: "witness-operator", token: "operator-token" };
const SECRET_HEADER = "hdr-BEARER-SECRET-123";
const FINAL_ORDER_B64 = Buffer.from(`{"x":"${SECRET_HEADER}"}`).toString("base64");

function factsBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    paymentId: PID,
    status: "awaiting_session",
    orderId: "0".repeat(32) + "ab".repeat(16),
    intentSha256: "1".repeat(64),
    headerSha256: "2".repeat(64),
    finalOrderB64: FINAL_ORDER_B64,
    target: { host: "api.example.com", port: 443, path: "/v1/price", method: "GET" },
    tlsMode: "proxy",
    verifierAddress: "127.0.0.1:47001",
    payer: "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed",
    profileId: "price-feed",
    requestId: "dlg-t-1-" + "a".repeat(32),
    deadlines: { credentialExpiresAt: 1_900_000_000_000, sessionBy: 1_900_000_000_000 },
    ...extra,
  };
}

interface Seen {
  url: string;
  headers: Record<string, string>;
  redirect: string | undefined;
}

function router(options: { publicStatus?: number; publicBody?: unknown; factsStatus?: number; factsBody?: unknown; throwOn?: "public" | "facts" } = {}) {
  const seen: Seen[] = [];
  const fetchDouble = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: { ...(init?.headers as Record<string, string>) }, redirect: init?.redirect });
    const internal = url.includes("/internal/");
    if (options.throwOn === (internal ? "facts" : "public")) throw new Error(`connect ECONNREFUSED ${SECRET_HEADER}`);
    if (!internal) {
      const h = init?.headers as Record<string, string>;
      const owned = h["x-router-principal"] === OWNER.principalId && h["authorization"] === `Bearer ${OWNER.token}` && h["x-router-owner-key"] === OWNER.ownerKey;
      const status = options.publicStatus ?? (owned ? 200 : 404);
      return new Response(JSON.stringify(options.publicBody ?? { paymentId: PID, status: "awaiting_session", private: { intentSha256: "1".repeat(64) } }), { status });
    }
    return new Response(JSON.stringify(options.factsBody ?? factsBody()), { status: options.factsStatus ?? 200 });
  }) as typeof fetch;
  const port = httpRouterFacts({ publicBase: "http://127.0.0.1:8402", internalBase: "http://127.0.0.1:8403", operator: OPERATOR, fetch: fetchDouble });
  return { port, seen };
}

describe("caller-authorized lookup, then the loopback facts read", () => {
  it("returns the facts of an owned purchase; the caller's headers go only to the public read, the operator's only to the internal one", async () => {
    const { port, seen } = router();
    const facts = await port.purchase(PID, OWNER);
    expect(facts).not.toBe("not_found");
    if (facts === "not_found") return;
    expect(facts.payer).toBe("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
    expect(facts.finalOrderB64).toBe(FINAL_ORDER_B64);
    expect(seen.map((entry) => new URL(entry.url).pathname)).toEqual([`/v1/purchases/${PID}`, `/internal/v1/private/purchases/${PID}/facts`]);
    expect(seen[0]!.headers["x-router-owner-key"]).toBe(OWNER.ownerKey);
    expect(seen[1]!.headers["x-router-owner-key"]).toBeUndefined();
    expect(seen[1]!.headers["x-router-principal"]).toBe(OPERATOR.principalId);
    expect(seen.every((entry) => entry.redirect === "error")).toBe(true);
  });
  it("unknown and unauthorized purchases are the same not_found, and the internal read is never made for them", async () => {
    for (const status of [401, 403, 404]) {
      const { port, seen } = router({ publicStatus: status });
      expect(await port.purchase(PID, OWNER)).toBe("not_found");
      expect(seen.some((entry) => entry.url.includes("/internal/"))).toBe(false);
    }
    const { port, seen } = router();
    expect(await port.purchase(PID, { ...OWNER, ownerKey: "wrong" })).toBe("not_found");
    expect(await port.purchase("bad id/../x", OWNER)).toBe("not_found");
    expect(await port.purchase(PID, { ...OWNER, ownerKey: "has space" })).toBe("not_found");
    expect(seen.filter((entry) => entry.url.includes("/internal/"))).toEqual([]);
    expect(await port.owns(PID, OWNER)).toBe(true);
  });
  it("fails closed (throws, never not_found) when the Router cannot answer; no secret in the error", async () => {
    const cases = [router({ publicStatus: 500 }), router({ factsStatus: 500 }), router({ factsStatus: 404 }), router({ throwOn: "public" }), router({ throwOn: "facts" }), router({ factsBody: factsBody({ verifierAddress: "10.0.0.5:47001" }) }), router({ publicBody: { paymentId: "other" } }), router({ publicBody: { private: { intentSha256: "9".repeat(64) } } })];
    for (const { port } of cases) {
      const error = await port.purchase(PID, OWNER).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(RouterFactsUnavailable);
      expect(String((error as Error).message)).not.toContain(SECRET_HEADER);
      expect(String((error as Error).message)).not.toContain(FINAL_ORDER_B64);
    }
  });
  it("the internal facts base must be loopback", () => {
    expect(() => httpRouterFacts({ publicBase: "http://127.0.0.1:1", internalBase: "https://router.example.com", operator: OPERATOR })).toThrow();
  });
});

describe("facts parsing", () => {
  it("refuses wrong shapes, another payment id, non-loopback Verifiers, non-canonical base64; keeps a missing payer absent", () => {
    expect(parsePurchaseFacts(factsBody(), PID)).toBeDefined();
    expect(parsePurchaseFacts(factsBody(), "other")).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ target: { host: "api.example.com", port: 8443, path: "/", method: "GET" } }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ target: { host: "api.example.com", port: 443, path: "/", method: "POST" } }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ finalOrderB64: "not base64!" }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ payer: "0x123" }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ tlsMode: "none" }), PID)).toBeUndefined();
    const { payer: _p, ...noPayer } = factsBody();
    expect(parsePurchaseFacts(noPayer, PID)?.payer).toBeUndefined();
    // Unknown keys are not copied.
    expect(parsePurchaseFacts(factsBody({ extra: "x" }), PID)).not.toHaveProperty("extra");
  });
  it("loopback Verifier addresses only", () => {
    expect(isLoopbackVerifier("127.0.0.1:47001")).toBe(true);
    for (const bad of ["127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000", "0.0.0.0:1", "localhost:1", "10.0.0.1:47001", "127.0.0.1:1/x"]) expect(isLoopbackVerifier(bad)).toBe(false);
  });
});

/**
 * Router facts adapter (design 4.3 (b), T3a) against a fetch double shaped like the T3b facts listener
 * (`GET http://127.0.0.1:<ROUTER_PRIVATE_FACTS_PORT>/internal/v1/private/purchases/{id}/facts`, caller-authorized).
 */
import { describe, expect, it } from "vitest";

import { httpRouterFacts, isLoopbackVerifier, parsePurchaseFacts, RouterFactsUnavailable } from "../../witness/src/router-facts.js";

const PID = "0f8c2d1e-1111-4222-8333-944455556666";
const OWNER = { principalId: "judge", token: "judge-token", ownerKey: "owner-key-1" };
const SECRET_HEADER = "hdr-BEARER-SECRET-123";
const FINAL_ORDER_B64 = Buffer.from(`{"x":"${SECRET_HEADER}"}`).toString("base64");
const FORWARDING = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "x-router-source", "via"];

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
    payer: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
    profileId: "price-feed",
    requestId: "dlg-t-1-" + "a".repeat(32),
    deadlines: { credentialExpiresAt: 1_900_000_000_000, sessionBy: 1_900_000_000_000 },
    ...extra,
  };
}

interface Seen {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  redirect: string | undefined;
}

function router(options: { status?: number; body?: unknown; throws?: boolean } = {}) {
  const seen: Seen[] = [];
  const fetchDouble = (async (input: URL | string, init?: RequestInit) => {
    const headers = { ...(init?.headers as Record<string, string>) };
    seen.push({ url: String(input), method: init?.method, headers, redirect: init?.redirect });
    if (options.throws === true) throw new Error(`connect ECONNREFUSED ${SECRET_HEADER}`);
    // The listener's rule: forwarding headers → 404; principal + token + owner key decide ownership.
    if (FORWARDING.some((name) => name in headers)) return new Response('{"error":"not_found"}', { status: 404 });
    const owned = headers["x-router-principal"] === OWNER.principalId && headers["authorization"] === `Bearer ${OWNER.token}` && headers["x-router-owner-key"] === OWNER.ownerKey;
    if (!owned) return new Response('{"error":"not_found"}', { status: 404 });
    return new Response(JSON.stringify(options.body ?? factsBody()), { status: options.status ?? 200 });
  }) as typeof fetch;
  return { port: httpRouterFacts({ factsPort: 8403, fetch: fetchDouble }), seen };
}

describe("the caller-authorized loopback facts read", () => {
  it("returns the facts of an owned purchase from 127.0.0.1:<facts port>, with the caller's headers and nothing else", async () => {
    const { port, seen } = router();
    const facts = await port.purchase(PID, OWNER);
    expect(facts).not.toBe("not_found");
    if (facts === "not_found") return;
    expect(facts.payer).toBe("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
    expect(facts.finalOrderB64).toBe(FINAL_ORDER_B64);
    expect(seen).toHaveLength(1);
    const url = new URL(seen[0]!.url);
    expect([url.protocol, url.host, url.pathname]).toEqual(["http:", "127.0.0.1:8403", `/internal/v1/private/purchases/${PID}/facts`]);
    expect(seen[0]!.method).toBe("GET");
    expect(seen[0]!.redirect).toBe("error");
    expect(Object.keys(seen[0]!.headers).sort()).toEqual(["accept", "authorization", "x-router-owner-key", "x-router-principal"]);
    expect(await port.owns(PID, OWNER)).toBe(true);
  });
  it("unknown and unauthorized purchases are the same not_found", async () => {
    const { port, seen } = router();
    expect(await port.purchase(PID, { ...OWNER, ownerKey: "wrong" })).toBe("not_found");
    expect(await port.purchase(PID, { ...OWNER, token: "wrong" })).toBe("not_found");
    expect(await port.owns(PID, { ...OWNER, ownerKey: "wrong" })).toBe(false);
    // Values that cannot be sent never reach the Router.
    const before = seen.length;
    expect(await port.purchase("bad id/../x", OWNER)).toBe("not_found");
    expect(await port.purchase(PID, { ...OWNER, ownerKey: "has space" })).toBe("not_found");
    expect(seen.length).toBe(before);
    for (const status of [401, 403, 404]) expect(await router({ status }).port.purchase(PID, OWNER)).toBe("not_found");
  });
  it("409 payer_unrecorded / facts_not_available: owned, execution refused with that code", async () => {
    for (const code of ["payer_unrecorded", "facts_not_available"]) {
      const { port } = router({ status: 409, body: { error: code } });
      await expect(port.purchase(PID, OWNER)).rejects.toMatchObject({ code });
      expect(await port.owns(PID, OWNER)).toBe(true);
    }
    await expect(router({ status: 409, body: { error: "other" } }).port.purchase(PID, OWNER)).rejects.toMatchObject({ code: "facts_refused" });
  });
  it("fails closed (throws, never not_found) when the Router cannot answer or answers malformed facts; no secret in the error", async () => {
    const cases = [
      router({ status: 500 }),
      router({ status: 405 }),
      router({ throws: true }),
      router({ body: factsBody({ verifierAddress: "10.0.0.5:47001" }) }),
      router({ body: factsBody({ paymentId: "other" }) }),
      router({ body: factsBody({ target: { host: "api.example.com", port: 443, path: "/v1/price", method: "POST" } }) }),
    ];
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
  it("the facts port is configuration, the host is always 127.0.0.1", () => {
    expect(() => httpRouterFacts({ factsPort: 0 })).toThrow();
    expect(() => httpRouterFacts({ factsPort: 70_000 })).toThrow();
  });
});

describe("facts parsing", () => {
  it("refuses wrong shapes, another payment id, non-GET targets, non-loopback Verifiers, non-canonical base64", () => {
    expect(parsePurchaseFacts(factsBody(), PID)).toBeDefined();
    expect(parsePurchaseFacts(factsBody(), "other")).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ target: { host: "api.example.com", port: 8443, path: "/", method: "GET" } }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ target: { host: "api.example.com", port: 443, path: "/", method: "POST" } }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ finalOrderB64: "not base64!" }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ payer: "0x123" }), PID)).toBeUndefined();
    expect(parsePurchaseFacts(factsBody({ tlsMode: "none" }), PID)).toBeUndefined();
    const { finalOrderB64: _f, ...noOrder } = factsBody({ status: "attesting" });
    expect(parsePurchaseFacts(noOrder, PID)?.finalOrderB64).toBeUndefined();
    // Unknown keys are not copied.
    expect(parsePurchaseFacts(factsBody({ extra: "x" }), PID)).not.toHaveProperty("extra");
  });
  it("loopback Verifier addresses only", () => {
    expect(isLoopbackVerifier("127.0.0.1:47001")).toBe(true);
    for (const bad of ["127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000", "0.0.0.0:1", "localhost:1", "10.0.0.1:47001", "127.0.0.1:1/x"]) expect(isLoopbackVerifier(bad)).toBe(false);
  });
});

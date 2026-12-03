import { describe, expect, test } from "vitest";

import { fetchStatus } from "../agents/requester/src/router.js";

const access = { baseUrl: "http://127.0.0.1:1/", principalId: "owner", token: "t" };
const json = (status: number, body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as typeof fetch;

describe("fetchStatus: the Router's projection as sent", () => {
  test("keeps the private section (the Router client's narrowed view drops it)", async () => {
    const body = { paymentId: "p1", status: "delivered_private", private: { intentSha256: "ab", tls: { mode: "proxy" } } };
    const result = await fetchStatus(access, "p1", "owner-key", json(200, body));
    expect(result).toEqual({ found: true, projection: body });
  });

  test("sends principal, bearer and owner key; path-encodes the payment id; no trailing-slash doubling", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const spy = (async (url: unknown, init?: RequestInit) => {
      seen = { url: String(url), headers: init?.headers as Record<string, string> };
      return new Response(JSON.stringify({ paymentId: "a/b", status: "unknown" }), { status: 200 });
    }) as typeof fetch;
    await fetchStatus(access, "a/b", "ok-1", spy);
    expect(seen?.url).toBe("http://127.0.0.1:1/v1/purchases/a%2Fb");
    expect(seen?.headers).toEqual({ "x-router-principal": "owner", authorization: "Bearer t", "x-router-owner-key": "ok-1" });
  });

  test("a projection of another purchase is not accepted", async () => {
    expect(await fetchStatus(access, "p1", "k", json(200, { paymentId: "p2", status: "delivered_private" }))).toEqual({ found: false, reason: "payment_id_mismatch" });
  });

  test.each([
    [404, "not_found"],
    [401, "unauthorized"],
    [403, "unauthorized"],
    [500, "http_error"],
  ])("status %i -> %s", async (status, reason) => {
    expect(await fetchStatus(access, "p1", "k", json(status, { secret: "must-not-leak" }))).toEqual({ found: false, reason });
  });

  test("malformed bodies and transport failures give fixed reasons", async () => {
    const notJson = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
    const throws = (async () => {
      throw new Error("boom with a secret");
    }) as typeof fetch;
    expect(await fetchStatus(access, "p1", "k", notJson)).toEqual({ found: false, reason: "projection_malformed" });
    expect(await fetchStatus(access, "p1", "k", json(200, { paymentId: "p1" }))).toEqual({ found: false, reason: "projection_malformed" });
    expect(await fetchStatus(access, "p1", "k", throws)).toEqual({ found: false, reason: "transport_failed" });
  });
});

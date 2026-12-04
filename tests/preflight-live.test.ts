import { describe, expect, test } from "vitest";

import { liveInputsOf } from "../demo/preflight.js";
import { balanceOf, checkApi, checkCaps, checkClock, checkFacilitator, checkPayer, checkRouter, checkRouterOutbound, MAX_CLOCK_SKEW_MS, pacingOf, renderLiveResult, ROUTER_DEFAULT_PACING, runLiveChecks, type LiveInputs } from "../demo/preflight-live.js";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1";
const PAYER = "0x5cb031b856f133c44a8BdEdCF26f181e3E28DC3D";
const OUTBOUND = "0x00000000000000000000000000000000000000b1";
const NOW = Date.parse("2026-12-04T06:00:00Z");
const TOKEN_CANARY = "token-canary-9f3b";

type Over = { readonly [K in keyof LiveInputs]?: LiveInputs[K] | undefined };

function inputs(over: Over = {}): LiveInputs {
  return {
    routerUrl: "http://router.test",
    principalId: "requester",
    token: TOKEN_CANARY,
    profileId: "priv-a",
    apiHost: "api.test",
    apiPath: "/v1/price",
    network: "eip155:84532",
    asset: USDC,
    upstreamPayTo: PAY_TO,
    upstreamMax: 10_000n,
    perCallMax: 12_000n,
    totalMax: 30_000n,
    paidCalls: 2,
    payerAddress: PAYER,
    rpcUrl: "http://rpc.test",
    routerOutboundAddress: OUTBOUND,
    inboundFacilitatorUrl: "http://facilitator.test",
    nowMs: () => NOW,
    ...over,
  } as LiveInputs;
}

interface World {
  listing?: unknown;
  listingStatus?: number;
  apiStatus?: number;
  apiOffer?: unknown;
  apiDate?: string | null;
  balances?: Record<string, bigint>;
  supported?: unknown;
  supportedStatus?: number;
  down?: readonly string[];
}

const PROFILE = { profileId: "priv-a", source: { network: "eip155:84532", asset: USDC }, destination: { network: "eip155:84532", asset: USDC }, maxUpstreamAmount: "10000", fee: { flat: "1000" } };
const OFFER = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:84532", asset: USDC, payTo: PAY_TO, amount: "10000" }] };

function world(w: World = {}): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = String(url);
    calls.push(`${init?.method ?? "GET"} ${href}`);
    if ((w.down ?? []).some((host) => href.includes(host))) throw new Error("down");
    if (href.startsWith("http://router.test/v1/routes")) {
      const headers = new Headers(init?.headers);
      if (headers.get("authorization") !== `Bearer ${TOKEN_CANARY}`) return new Response("{}", { status: 401 });
      return new Response(JSON.stringify(w.listing ?? { routes: [], dynamic: { enabled: true, profiles: [PROFILE] } }), { status: w.listingStatus ?? 200 });
    }
    if (href === "https://api.test/v1/price") {
      const headers: Record<string, string> = { "payment-required": Buffer.from(JSON.stringify(w.apiOffer ?? OFFER)).toString("base64") };
      if (w.apiDate !== null) headers["date"] = w.apiDate ?? new Date(NOW).toUTCString();
      return new Response("{}", { status: w.apiStatus ?? 402, headers });
    }
    if (href === "http://rpc.test") {
      const body = JSON.parse(String(init?.body)) as { params: [{ data: string }] };
      const holder = `0x${body.params[0].data.slice(-40)}`;
      const balance = Object.entries(w.balances ?? { [PAYER]: 1_000_000n, [OUTBOUND]: 500_000n }).find(([address]) => address.toLowerCase() === holder)?.[1];
      if (balance === undefined) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000 } }), { status: 200 });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: `0x${balance.toString(16).padStart(64, "0")}` }), { status: 200 });
    }
    if (href === "http://facilitator.test/supported") {
      return new Response(JSON.stringify(w.supported ?? { kinds: [{ scheme: "exact", network: "base-sepolia" }] }), { status: w.supportedStatus ?? 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetch: impl as typeof fetch, calls };
}

describe("live preflight: GO only when every precondition of a testnet run holds (reads only)", () => {
  test("all preconditions hold -> GO; only GET reads and balance calls are sent; the token is in no output", async () => {
    const w = world();
    const result = await runLiveChecks(inputs(), w.fetch);
    expect(result.go).toBe(true);
    expect(result.checks.map((check) => [check.name, check.ok])).toEqual([["Router", true], ["API", true], ["Mandate caps", true], ["Clock", true], ["Requester funds", true], ["Router funds", true], ["Inbound facilitator", true]]);
    expect(w.calls.filter((call) => !call.startsWith("GET ") && call !== "POST http://rpc.test")).toEqual([]);
    const text = renderLiveResult(result);
    expect(text.trimEnd().split("\n").at(-1)).toBe("preflight: GO");
    expect(text + JSON.stringify(result)).not.toContain(TOKEN_CANARY);
    // One run = 2 paid calls of API 10000 + fee 1000.
    expect(result.checks.find((check) => check.name === "Requester funds")?.detail).toContain("enough for 45 runs of 22000");
  });

  test.each<[string, World, Over, string, string]>([
    ["Router down", { down: ["router.test"] }, {}, "Router", "does not answer"],
    ["wrong token", {}, { token: "other" }, "Router", "refused the principal or token"],
    ["profile not listed", { listing: { dynamic: { profiles: [] } } }, {}, "Router", "does not list the profile"],
    ["profile on another asset", { listing: { dynamic: { profiles: [{ ...PROFILE, destination: { network: "eip155:84532", asset: "0x0000000000000000000000000000000000000001" } }] } } }, {}, "Router", "another network or asset"],
    ["API down", { down: ["api.test"] }, {}, "API", "does not answer"],
    ["API answers 500", { apiStatus: 500 }, {}, "API", "answered 500"],
    ["API answers 200 without payment", { apiStatus: 200 }, {}, "API", "expected 402"],
    ["API pays someone else", { apiOffer: { accepts: [{ ...OFFER.accepts[0], payTo: OUTBOUND }] } }, {}, "API", "recipient is not the one"],
    ["API raised its price", { apiOffer: { accepts: [{ ...OFFER.accepts[0], amount: "10001" }] } }, {}, "API", "above DEMO_UPSTREAM_MAX"],
    ["API on another network", { apiOffer: { accepts: [{ ...OFFER.accepts[0], network: "eip155:8453" }] } }, {}, "API", "no exact payment"],
    ["per-call cap below the cost", {}, { perCallMax: 10_500n }, "Mandate caps", "above DEMO_PER_CALL_MAX"],
    ["total cap below one run", {}, { totalMax: 21_999n }, "Mandate caps", "above DEMO_TOTAL_MAX"],
    ["clock off by a minute", { apiDate: new Date(NOW - 61_000).toUTCString() }, {}, "Clock", "differs from the API's by 61 s"],
    ["requester cannot pay one run", { balances: { [PAYER]: 21_999n, [OUTBOUND]: 500_000n } }, {}, "Requester funds", "one run needs 22000"],
    ["requester key missing", {}, { payerAddress: undefined }, "Requester funds", "could not be derived"],
    ["RPC gives no balance", { balances: {} }, {}, "Requester funds", "could not be read"],
    ["Router cannot pay the API", { balances: { [PAYER]: 1_000_000n, [OUTBOUND]: 9_999n } }, {}, "Router funds", "one API call needs 10000"],
    ["facilitator down", { down: ["facilitator.test"] }, {}, "Inbound facilitator", "does not answer"],
    ["facilitator answers 503", { supportedStatus: 503 }, {}, "Inbound facilitator", "answered 503"],
    ["facilitator lacks the network", { supported: { kinds: [{ scheme: "exact", network: "base" }] } }, {}, "Inbound facilitator", "does not list exact payments"],
  ])("%s -> NO-GO naming the check", async (_label, w, over, name, fragment) => {
    const result = await runLiveChecks(inputs(over), world(w).fetch);
    expect(result.go).toBe(false);
    const failed = result.checks.find((check) => !check.ok);
    expect(failed?.name).toBe(name);
    expect(failed?.detail).toContain(fragment);
    expect(renderLiveResult(result).trimEnd().split("\n").at(-1)).toBe(`preflight: NO-GO: ${failed!.name}: ${failed!.detail}`);
  });

  test("optional checks that are not configured are skipped and do not block", async () => {
    const result = await runLiveChecks(inputs({ routerOutboundAddress: undefined, inboundFacilitatorUrl: undefined }), world().fetch);
    expect(result.go).toBe(true);
    expect(result.checks.filter((check) => check.skipped === true).map((check) => check.name)).toEqual(["Router funds", "Inbound facilitator"]);
    expect(renderLiveResult(result)).toContain("SKIP   Router funds");
  });

  test("single checks", async () => {
    expect((await checkRouter(inputs(), world({ listingStatus: 500 }).fetch)).detail).toContain("answered 500");
    expect((await checkApi(inputs(), world({ apiDate: null }).fetch)).serverTimeMs).toBeUndefined();
    expect(checkClock(undefined, NOW)).toMatchObject({ ok: true, skipped: true });
    expect(checkClock(NOW - MAX_CLOCK_SKEW_MS, NOW).ok).toBe(true);
    expect(checkClock(NOW + MAX_CLOCK_SKEW_MS + 1, NOW).ok).toBe(false);
    expect(checkCaps(inputs({ paidCalls: 1 }), undefined, undefined)).toMatchObject({ ok: true, perCall: 12_000n });
    expect(await balanceOf("http://rpc.test", USDC, "not-an-address", world().fetch)).toBeUndefined();
    expect((await checkPayer(inputs({ paidCalls: 1 }), 11_000n, world().fetch)).detail).toContain("enough for 90 runs");
    expect((await checkRouterOutbound(inputs(), undefined, world().fetch)).detail).toContain("enough for 50 API calls");
    expect((await checkFacilitator(inputs(), world({ supported: "nope" }).fetch)).ok).toBe(false);
  });
});

describe("pacing against the Router's own limits (3 quotes a minute, 2 sessions, an unproven call holds one for 180 s)", () => {
  const minuteStart = Math.floor(NOW / 60_000) * 60_000;
  const at = (ms: number): number => Math.floor(ms / 1000);

  test("nothing noted, or only old entries -> no wait", () => {
    expect(pacingOf("", NOW, 2)).toEqual({ waitMs: 0 });
    expect(pacingOf(`${at(NOW - 600_000)} quote\n${at(NOW - 600_000)} open old:2\n`, NOW, 2)).toEqual({ waitMs: 0 });
  });

  test("a run's two quotes must fit in this minute's allowance: 2 used + 2 needed -> wait for the next minute", () => {
    const now = minuteStart + 40_000;
    const usage = `${at(minuteStart + 3_000)} quote\n${at(minuteStart + 15_000)} quote\n`;
    const verdict = pacingOf(usage, now, 2);
    expect(verdict.waitMs).toBe(21_000);
    expect(verdict.reason).toContain("3 quotes per minute and 2 were already used");
    // One paid call still fits (2 + 1 = 3).
    expect(pacingOf(usage, now, 1)).toEqual({ waitMs: 0 });
    // Quotes of the previous minute do not count.
    expect(pacingOf(`${at(minuteStart - 5_000)} quote\n${at(minuteStart - 4_000)} quote\n${at(minuteStart - 3_000)} quote\n`, now, 2)).toEqual({ waitMs: 0 });
  });

  test("two open sessions of earlier runs -> wait until the first of them reaches its deadline; a closed one does not count", () => {
    const now = minuteStart + 70_000;
    const usage = `${at(minuteStart - 100_000)} open a:2\n${at(minuteStart - 20_000)} open b:2\n${at(minuteStart)} open c:1\n${at(minuteStart + 9_000)} close c:1\n`;
    const verdict = pacingOf(usage, now, 2);
    // a:2 was opened 170 s ago and holds its slot for 180 s; + 2 s margin.
    expect(verdict.waitMs).toBe(12_000);
    expect(verdict.reason).toContain("2 zkTLS sessions of earlier runs are still open");
    expect(pacingOf(`${at(minuteStart - 20_000)} open b:2\n`, now, 2)).toEqual({ waitMs: 0 });
    expect(pacingOf(usage, now, 2, { ...ROUTER_DEFAULT_PACING, maxSessions: 3 })).toEqual({ waitMs: 0 });
  });

  test("both limits -> the longer wait; malformed and future lines are ignored", () => {
    const now = minuteStart + 50_000;
    const usage = [`${at(minuteStart + 1_000)} quote`, `${at(minuteStart + 2_000)} quote`, `${at(now - 10_000)} open a:2`, `${at(now - 5_000)} open b:2`, "garbage", `${at(now + 3_600_000)} quote`, "12 quote", ""].join("\n");
    const verdict = pacingOf(usage, now, 2);
    expect(verdict.waitMs).toBe(172_000);
    expect(verdict.reason).toContain("zkTLS sessions");
  });
});

describe("live inputs from the launcher's environment", () => {
  const env = { SUBETHA_ROUTER_URL: "http://r", SUBETHA_ROUTER_PRINCIPAL: "p", SUBETHA_ROUTER_TOKEN: "t", DEMO_PROFILE: "priv-a", DEMO_API_HOST: "api.test", DEMO_API_PATH: "/x", DEMO_UPSTREAM_PAY_TO: PAY_TO };

  test("defaults match the launcher's (two paid calls, Base Sepolia test USDC, 10000 / 12000 / 30000)", () => {
    const made = liveInputsOf(env, PAYER);
    expect(typeof made).toBe("object");
    expect(made).toMatchObject({ network: "eip155:84532", asset: USDC, upstreamMax: 10_000n, perCallMax: 12_000n, totalMax: 30_000n, paidCalls: 2, payerAddress: PAYER });
    expect(liveInputsOf({ ...env, DEMO_SECOND_CALL: "0" }, PAYER)).toMatchObject({ paidCalls: 1 });
  });

  test("a missing or malformed variable is named, and nothing else is said", () => {
    expect(liveInputsOf({ ...env, DEMO_PROFILE: "" }, PAYER)).toBe("set DEMO_PROFILE");
    expect(liveInputsOf({ ...env, DEMO_TOTAL_MAX: "1e6" }, PAYER)).toContain("whole numbers");
  });
});

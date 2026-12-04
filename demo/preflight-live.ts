/**
 * Live preconditions of the testnet demo, checked WITHOUT any payment and without creating anything at the Router:
 * every check is a read (the Router's listing, the API's unpaid answer, balances over a public RPC, the inbound
 * facilitator's `/supported`). Each check returns GO or NO-GO with one fixed-shape reason; nothing secret is put
 * into a reason (no token, no key; addresses are public).
 *
 * The checks are plain functions over an injected `fetch`, so the tests need no network.
 */

export interface LiveCheck {
  readonly name: string;
  readonly ok: boolean;
  /** One line for the person at the keyboard. */
  readonly detail: string;
  /** A check that could not be run because an optional input is not set. It does not make the result NO-GO. */
  readonly skipped?: true;
}

export interface LiveInputs {
  readonly routerUrl: string;
  readonly principalId: string;
  readonly token: string;
  readonly profileId: string;
  readonly apiHost: string;
  readonly apiPath: string;
  readonly network: string;
  readonly asset: string;
  readonly upstreamPayTo: string;
  readonly upstreamMax: bigint;
  readonly perCallMax: bigint;
  readonly totalMax: bigint;
  /** Paid calls the launcher makes in one run (1, or 2 with the second call). */
  readonly paidCalls: number;
  readonly payerAddress?: string;
  readonly rpcUrl: string;
  /** Optional: the address the Router signs upstream payments with (public). */
  readonly routerOutboundAddress?: string;
  /** Optional: the x402 facilitator the Router settles inbound payments through. */
  readonly inboundFacilitatorUrl?: string;
  readonly nowMs: () => number;
}

type Fetch = typeof fetch;

const TIMEOUT_MS = 10_000;
/** The inbound credential is an EIP-3009 authorization with a validity window; a wrong clock breaks it silently. */
export const MAX_CLOCK_SKEW_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

function atomic(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^[0-9]{1,40}$/.test(value)) return undefined;
  return BigInt(value);
}

async function get(fetchImpl: Fetch, url: string, headers: Record<string, string> = {}): Promise<Response | undefined> {
  try {
    return await fetchImpl(url, { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return undefined;
  }
}

/** The Router answers, accepts the principal, and lists the profile with room for the mandate's upstream amount. */
export async function checkRouter(input: LiveInputs, fetchImpl: Fetch): Promise<LiveCheck & { readonly fee?: bigint }> {
  const name = "Router";
  const response = await get(fetchImpl, `${input.routerUrl.replace(/\/+$/, "")}/v1/routes`, { "x-router-principal": input.principalId, authorization: `Bearer ${input.token}` });
  if (response === undefined) return { name, ok: false, detail: "the Router does not answer at SUBETHA_ROUTER_URL (is it running?)" };
  if (response.status === 401 || response.status === 403) return { name, ok: false, detail: "the Router refused the principal or token" };
  if (response.status !== 200) return { name, ok: false, detail: `the Router's listing answered ${response.status}` };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { name, ok: false, detail: "the Router's listing is not JSON" };
  }
  const profiles = isRecord(body) && isRecord(body["dynamic"]) && Array.isArray(body["dynamic"]["profiles"]) ? (body["dynamic"]["profiles"] as unknown[]) : [];
  const profile = profiles.find((entry) => isRecord(entry) && entry["profileId"] === input.profileId);
  if (!isRecord(profile)) return { name, ok: false, detail: "the Router does not list the profile named in DEMO_PROFILE" };
  const destination = isRecord(profile["destination"]) ? profile["destination"] : {};
  const source = isRecord(profile["source"]) ? profile["source"] : {};
  if (destination["network"] !== input.network || !sameAddress(destination["asset"], input.asset)) return { name, ok: false, detail: "the profile pays the API on another network or asset than the mandate" };
  if (source["network"] !== input.network || !sameAddress(source["asset"], input.asset)) return { name, ok: false, detail: "the profile is paid on another network or asset than the mandate" };
  const profileMax = atomic(profile["maxUpstreamAmount"]);
  if (profileMax === undefined) return { name, ok: false, detail: "the profile has no upstream limit" };
  const fee = isRecord(profile["fee"]) ? atomic(profile["fee"]["flat"]) : undefined;
  return { name, ok: true, detail: `up, principal accepted, profile listed (upstream limit ${profileMax}, flat fee ${fee ?? "unknown"})`, ...(fee === undefined ? {} : { fee }) };
}

/**
 * The API answers an unpaid request with 402 and an `exact` offer on the mandate's network and asset, to the
 * recipient named in the mandate, for at most the mandate's upstream amount. Also returns the server's clock.
 */
export async function checkApi(input: LiveInputs, fetchImpl: Fetch): Promise<LiveCheck & { readonly price?: bigint; readonly serverTimeMs?: number }> {
  const name = "API";
  const response = await get(fetchImpl, `https://${input.apiHost}${input.apiPath}`);
  if (response === undefined) return { name, ok: false, detail: "the API does not answer" };
  const date = response.headers.get("date");
  const serverTimeMs = date === null ? undefined : Date.parse(date);
  const time = serverTimeMs === undefined || Number.isNaN(serverTimeMs) ? {} : { serverTimeMs };
  if (response.status !== 402) return { name, ok: false, detail: `the API answered ${response.status} to an unpaid request (expected 402)`, ...time };
  let offer: unknown;
  const header = response.headers.get("payment-required");
  try {
    offer = header !== null ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : await response.json();
  } catch {
    return { name, ok: false, detail: "the API's payment offer could not be read", ...time };
  }
  const accepts = isRecord(offer) && Array.isArray(offer["accepts"]) ? (offer["accepts"] as unknown[]) : [];
  const usable = accepts.filter((entry): entry is Record<string, unknown> => isRecord(entry) && entry["scheme"] === "exact" && entry["network"] === input.network && sameAddress(entry["asset"], input.asset));
  if (usable.length === 0) return { name, ok: false, detail: "the API offers no exact payment on the mandate's network and asset", ...time };
  const toRecipient = usable.filter((entry) => sameAddress(entry["payTo"], input.upstreamPayTo));
  if (toRecipient.length === 0) return { name, ok: false, detail: "the API's recipient is not the one in DEMO_UPSTREAM_PAY_TO (the mandate would refuse the call)", ...time };
  const price = atomic(toRecipient[0]!["amount"] ?? toRecipient[0]!["maxAmountRequired"]);
  if (price === undefined) return { name, ok: false, detail: "the API's offer has no amount", ...time };
  if (price > input.upstreamMax) return { name, ok: false, detail: `the API asks ${price}, above DEMO_UPSTREAM_MAX ${input.upstreamMax}`, price, ...time };
  return { name, ok: true, detail: `answers 402, asks ${price} to the mandated recipient`, price, ...time };
}

export function checkClock(serverTimeMs: number | undefined, nowMs: number): LiveCheck {
  const name = "Clock";
  if (serverTimeMs === undefined) return { name, ok: true, skipped: true, detail: "not checked (the API sent no Date header)" };
  const skew = Math.abs(nowMs - serverTimeMs);
  if (skew > MAX_CLOCK_SKEW_MS) return { name, ok: false, detail: `this machine's clock differs from the API's by ${Math.round(skew / 1000)} s (payment signatures carry a validity window)` };
  return { name, ok: true, detail: `within ${Math.max(1, Math.round(skew / 1000))} s of the API's clock` };
}

/** ERC-20 `balanceOf` over JSON-RPC. `undefined` when the RPC did not give a usable answer. */
export async function balanceOf(rpcUrl: string, asset: string, holder: string, fetchImpl: Fetch): Promise<bigint | undefined> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(asset) || !/^0x[0-9a-fA-F]{40}$/.test(holder)) return undefined;
  try {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: asset, data: `0x70a08231000000000000000000000000${holder.slice(2).toLowerCase()}` }, "latest"] }),
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status !== 200) return undefined;
    const body = (await response.json()) as unknown;
    const result = isRecord(body) ? body["result"] : undefined;
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(result)) return undefined;
    return BigInt(result);
  } catch {
    return undefined;
  }
}

/** The requester's funding account holds enough for one run; says how many runs it covers. */
export async function checkPayer(input: LiveInputs, perCall: bigint, fetchImpl: Fetch): Promise<LiveCheck> {
  const name = "Requester funds";
  if (input.payerAddress === undefined) return { name, ok: false, detail: "the requester's funding address could not be derived (SUBETHA_PAYER_PRIVATE_KEY)" };
  const balance = await balanceOf(input.rpcUrl, input.asset, input.payerAddress, fetchImpl);
  if (balance === undefined) return { name, ok: false, detail: "the balance could not be read from the RPC (DEMO_RPC_URL)" };
  const perRun = perCall * BigInt(input.paidCalls);
  if (perRun === 0n) return { name, ok: true, detail: `holds ${balance}` };
  if (balance < perRun) return { name, ok: false, detail: `holds ${balance}, one run needs ${perRun} (${input.paidCalls} paid calls of ${perCall})` };
  return { name, ok: true, detail: `holds ${balance}: enough for ${balance / perRun} runs of ${perRun}` };
}

/** Optional: the Router's sending account can pay the API. */
export async function checkRouterOutbound(input: LiveInputs, price: bigint | undefined, fetchImpl: Fetch): Promise<LiveCheck> {
  const name = "Router funds";
  if (input.routerOutboundAddress === undefined) return { name, ok: true, skipped: true, detail: "not checked (set DEMO_ROUTER_OUTBOUND_ADDRESS to check the Router's sending account)" };
  const balance = await balanceOf(input.rpcUrl, input.asset, input.routerOutboundAddress, fetchImpl);
  if (balance === undefined) return { name, ok: false, detail: "the Router's sending balance could not be read from the RPC" };
  const need = price ?? input.upstreamMax;
  if (balance < need) return { name, ok: false, detail: `the Router's sending account holds ${balance}, one API call needs ${need}` };
  return { name, ok: true, detail: `the Router's sending account holds ${balance}: enough for ${need === 0n ? "any number of" : balance / need} API calls` };
}

const NETWORK_ALIASES: Readonly<Record<string, readonly string[]>> = { "eip155:84532": ["eip155:84532", "base-sepolia"] };

/** Optional: the facilitator that settles the requester's payment to the Router answers and supports the network. */
export async function checkFacilitator(input: LiveInputs, fetchImpl: Fetch): Promise<LiveCheck> {
  const name = "Inbound facilitator";
  if (input.inboundFacilitatorUrl === undefined) return { name, ok: true, skipped: true, detail: "not checked (set DEMO_INBOUND_FACILITATOR_URL to the facilitator the Router settles through)" };
  const response = await get(fetchImpl, `${input.inboundFacilitatorUrl.replace(/\/+$/, "")}/supported`);
  if (response === undefined) return { name, ok: false, detail: "the facilitator does not answer (the requester's payment could not be settled)" };
  if (response.status !== 200) return { name, ok: false, detail: `the facilitator's /supported answered ${response.status}` };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { name, ok: false, detail: "the facilitator's /supported is not JSON" };
  }
  const kinds = isRecord(body) && Array.isArray(body["kinds"]) ? (body["kinds"] as unknown[]) : [];
  const names = NETWORK_ALIASES[input.network] ?? [input.network];
  const supported = kinds.some((kind) => isRecord(kind) && kind["scheme"] === "exact" && typeof kind["network"] === "string" && names.includes(kind["network"]));
  if (!supported) return { name, ok: false, detail: "the facilitator does not list exact payments on the mandate's network" };
  return { name, ok: true, detail: "answers and lists exact payments on the network" };
}

/** The caps of the launcher are consistent with what one call costs (API price + the Router's fee). */
export function checkCaps(input: LiveInputs, price: bigint | undefined, fee: bigint | undefined): LiveCheck & { readonly perCall: bigint } {
  const name = "Mandate caps";
  const perCall = price !== undefined && fee !== undefined ? price + fee : input.perCallMax;
  if (price !== undefined && fee !== undefined && perCall > input.perCallMax) return { name, ok: false, perCall, detail: `one call costs ${perCall} (API ${price} + fee ${fee}), above DEMO_PER_CALL_MAX ${input.perCallMax}` };
  const perRun = perCall * BigInt(input.paidCalls);
  if (perRun > input.totalMax) return { name, ok: false, perCall, detail: `one run costs ${perRun}, above DEMO_TOTAL_MAX ${input.totalMax}` };
  return { name, ok: true, perCall, detail: `one call costs ${perCall}; one run ${perRun} of the ${input.totalMax} cap` };
}

export interface LiveResult {
  readonly go: boolean;
  readonly checks: readonly LiveCheck[];
}

export async function runLiveChecks(input: LiveInputs, fetchImpl: Fetch = fetch): Promise<LiveResult> {
  const [router, api, facilitator] = await Promise.all([checkRouter(input, fetchImpl), checkApi(input, fetchImpl), checkFacilitator(input, fetchImpl)]);
  const caps = checkCaps(input, api.price, router.fee);
  const clock = checkClock(api.serverTimeMs, input.nowMs());
  const [payer, outbound] = await Promise.all([checkPayer(input, caps.perCall, fetchImpl), checkRouterOutbound(input, api.price, fetchImpl)]);
  const strip = ({ name, ok, detail, skipped }: LiveCheck): LiveCheck => ({ name, ok, detail, ...(skipped === true ? { skipped } : {}) });
  const checks = [router, api, caps, clock, payer, outbound, facilitator].map(strip);
  return { go: checks.every((check) => check.ok), checks };
}

/** The lines shown to the person at the keyboard. The last line is `GO` or `NO-GO: <first failing reason>`. */
export function renderLiveResult(result: LiveResult): string {
  const lines = result.checks.map((check) => `  ${check.skipped === true ? "SKIP " : check.ok ? "GO   " : "NO-GO"}  ${check.name}: ${check.detail}`);
  const failed = result.checks.find((check) => !check.ok);
  lines.push(failed === undefined ? "preflight: GO" : `preflight: NO-GO: ${failed.name}: ${failed.detail}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Pacing against the Router's own limits, which a run cannot read from the Router: by default a Router allows
 * 3 quotes per clock minute per caller and 2 zkTLS sessions at a time, and a paid call whose worker never proves
 * anything (the launcher's second call) holds a session until its deadline (180 s by default). A run started too
 * soon after another one is refused in the middle. The launcher notes its own quotes and sessions in a local
 * file; this function says how long to wait before the next run can go through.
 *
 * It only knows the runs noted in that file (this checkout's launcher), so it is a guard, not a guarantee.
 */
export interface PacingLimits {
  readonly quotesPerMinute: number;
  readonly maxSessions: number;
  readonly sessionSeconds: number;
}

export const ROUTER_DEFAULT_PACING: PacingLimits = { quotesPerMinute: 3, maxSessions: 2, sessionSeconds: 180 };

export interface PacingVerdict {
  readonly waitMs: number;
  readonly reason?: string;
}

/** Lines of the usage file: `<epoch seconds> quote`, `<epoch seconds> open <id>`, `<epoch seconds> close <id>`. Anything else is ignored. */
export function pacingOf(usage: string, nowMs: number, paidCalls: number, limits: PacingLimits = ROUTER_DEFAULT_PACING): PacingVerdict {
  const quotes: number[] = [];
  const opened = new Map<string, number>();
  for (const line of usage.split("\n")) {
    const match = /^([0-9]{9,11}) (quote|open|close)(?: ([A-Za-z0-9._:-]{1,120}))?$/.exec(line.trim());
    if (match === null) continue;
    const at = Number(match[1]) * 1000;
    if (at > nowMs + 5_000) continue;
    if (match[2] === "quote") quotes.push(at);
    else if (match[3] !== undefined && match[2] === "open") opened.set(match[3], at);
    else if (match[3] !== undefined) opened.delete(match[3]);
  }
  let waitMs = 0;
  let reason: string | undefined;
  const minute = Math.floor(nowMs / 60_000);
  const inThisMinute = quotes.filter((at) => Math.floor(at / 60_000) === minute).length;
  if (inThisMinute + paidCalls > limits.quotesPerMinute) {
    waitMs = (minute + 1) * 60_000 - nowMs + 1_000;
    reason = `the Router allows ${limits.quotesPerMinute} quotes per minute and ${inThisMinute} were already used in this one`;
  }
  const expiries = [...opened.values()].map((at) => at + limits.sessionSeconds * 1000).filter((until) => until > nowMs).sort((a, b) => a - b);
  // A run needs one free session at a time; wait until enough earlier sessions have reached their deadline.
  const excess = expiries.length - (limits.maxSessions - 1);
  if (excess > 0) {
    const sessionWait = expiries[excess - 1]! - nowMs + 2_000;
    if (sessionWait > waitMs) {
      waitMs = sessionWait;
      reason = `${expiries.length} zkTLS sessions of earlier runs are still open at the Router (it runs ${limits.maxSessions} at a time)`;
    }
  }
  return reason === undefined ? { waitMs: 0 } : { waitMs, reason };
}

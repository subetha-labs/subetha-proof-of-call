/**
 * Configuration of the live demo service. Everything comes from the environment; nothing here is a secret.
 * The Router credentials, the funding key and the lab locations are NOT read here: they stay in the process
 * environment and are passed only to the requester (and, for the lab variables, the worker) child processes.
 */
import path from "node:path";

import { ROUTER_DEFAULT_PACING, type PacingLimits } from "../../demo/preflight-live.js";

/** Base Sepolia test USDC (public constant). */
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const NETWORK = "eip155:84532";
export const EXPLORER_TX = "https://sepolia.basescan.org/tx/";

/** One of the two APIs a visitor may pick. All values are public (they are what the API's own 402 says). */
export interface ApiChoice {
  readonly key: string;
  readonly label: string;
  readonly host: string;
  readonly path: string;
  /** The Provider's recipient, as its unpaid 402 states it. */
  readonly payTo: string;
  /** Mandate caps in the asset's smallest unit. */
  readonly upstreamMax: string;
  readonly perCallMax: string;
  /** The Router's private (zkTLS) profile that serves this API. */
  readonly profileId: string;
}

export interface LiveConfig {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  /** Public origin used in the guides (e.g. https://demo.example.org). Empty: the guides use relative paths. */
  readonly publicOrigin: string;
  /** Kill switch: no new run is accepted. Reading old runs still works. */
  readonly disabled: boolean;
  readonly dailyBudget: bigint;
  readonly lifetimeBudget: bigint;
  readonly perIpPerHour: number;
  readonly perIpPerDay: number;
  readonly globalPerHour: number;
  readonly maxQueue: number;
  /** A reverse proxy on this host is in front: on loopback connections the last `X-Forwarded-For` hop is the client address. */
  readonly trustProxy: boolean;
  readonly retainRuns: number;
  readonly apis: readonly ApiChoice[];
  readonly trust: "mozilla" | "lab-fixture-ca";
  readonly pacing: PacingLimits;
  /** The service's own pacing notes (the launcher's format). Single writer: nothing else may write this file. */
  readonly usageFile: string;
  /** Paid runs are paused after this many runs in a row whose payment status could not be established. */
  readonly ambiguousLimit: number;
  readonly stepTimeoutMs: number;
}

type Env = Readonly<Record<string, string | undefined>>;

function text(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}
function int(env: Env, name: string, fallback: number, max: number): number {
  const value = text(env, name);
  if (value === undefined) return fallback;
  if (!/^[0-9]{1,9}$/.test(value) || Number(value) > max) throw new ConfigError(`${name} must be a whole number up to ${max}`);
  return Number(value);
}
function amount(env: Env, name: string, fallback: string): bigint {
  const value = text(env, name) ?? fallback;
  if (!/^[0-9]{1,30}$/.test(value)) throw new ConfigError(`${name} must be a whole number in the asset's smallest unit`);
  return BigInt(value);
}

export class ConfigError extends Error {}

/** The two selectable APIs. The profile ids are the Router operator's; they can be overridden per deployment. */
export function apisOf(env: Env): readonly ApiChoice[] {
  return [
    {
      key: "eth-snapshot",
      label: "ETH market snapshot (SubEtha's own x402 Provider, 0.01 test USDC per call)",
      host: "provider-x402-base.subethalabs.com",
      path: "/v1/eth/snapshot",
      payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1",
      upstreamMax: "10000",
      perCallMax: "12000",
      profileId: text(env, "LIVE_PROFILE_ETH_SNAPSHOT") ?? "priv-a-x402-get",
    },
    {
      key: "hello",
      label: "Hello (a third-party x402 test API, 0.001 test USDC per call)",
      host: "tollbooth-hello-testnet.sjwilliams8.workers.dev",
      path: "/hello",
      payTo: "0xb3e7993Ed2FC2C79FFF220620240f298BBa9bF5B",
      upstreamMax: "1000",
      perCallMax: "3000",
      profileId: text(env, "LIVE_PROFILE_HELLO") ?? "priv-3p-x402-get",
    },
  ];
}

/** The APIs an agent task (bring your own agent, over MCP) may use: the two above plus a second market snapshot. */
export function agentApisOf(env: Env): readonly (ApiChoice & { readonly description: string })[] {
  const [eth, hello] = apisOf(env) as [ApiChoice, ApiChoice];
  return [
    { ...eth, description: "ETH perpetual market snapshot: mark price, previous day price, 24h change (JSON). 0.01 test USDC per call." },
    { ...eth, key: "sol-snapshot", label: "SOL market snapshot (SubEtha's own x402 Provider, 0.01 test USDC per call)", path: "/v1/sol/snapshot", description: "SOL perpetual market snapshot: mark price, previous day price, 24h change (JSON). 0.01 test USDC per call." },
    { ...hello, description: "A greeting from a third-party test API (JSON). Not market data. 0.001 test USDC per call." },
  ];
}

export function configOf(env: Env, repoRoot: string): LiveConfig {
  const dataDir = path.resolve(text(env, "LIVE_DATA_DIR") ?? path.join(repoRoot, "runtime", "live"));
  const origin = text(env, "LIVE_PUBLIC_ORIGIN") ?? "";
  if (origin !== "" && !/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(origin)) throw new ConfigError("LIVE_PUBLIC_ORIGIN must be an origin like https://demo.example.org");
  const trust = text(env, "LIVE_TRUST") ?? "mozilla";
  if (trust !== "mozilla" && trust !== "lab-fixture-ca") throw new ConfigError("LIVE_TRUST must be mozilla or lab-fixture-ca");
  const host = text(env, "LIVE_HOST") ?? "127.0.0.1";
  const trustProxy = text(env, "LIVE_TRUST_PROXY") === "1";
  // Behind a proxy the service must not also be reachable directly: a direct caller could then present itself as
  // the proxy. The server additionally believes the forwarded address only on connections from this host.
  if (trustProxy && !(host === "127.0.0.1" || host === "::1" || host === "localhost")) throw new ConfigError("LIVE_TRUST_PROXY=1 needs LIVE_HOST to be a loopback address (the reverse proxy runs on the same host)");
  return {
    host,
    port: int(env, "LIVE_PORT", 8600, 65535),
    dataDir,
    publicOrigin: origin,
    disabled: text(env, "LIVE_DISABLED") === "1",
    dailyBudget: amount(env, "LIVE_DAILY_BUDGET_ATOMIC", "600000"),
    lifetimeBudget: amount(env, "LIVE_LIFETIME_BUDGET_ATOMIC", "3000000"),
    perIpPerHour: int(env, "LIVE_RUNS_PER_IP_PER_HOUR", 6, 10_000),
    perIpPerDay: int(env, "LIVE_RUNS_PER_IP_PER_DAY", 20, 100_000),
    globalPerHour: int(env, "LIVE_RUNS_PER_HOUR", 40, 100_000),
    maxQueue: int(env, "LIVE_MAX_QUEUE", 8, 1000),
    trustProxy,
    retainRuns: int(env, "LIVE_RETAIN_RUNS", 200, 100_000),
    apis: apisOf(env),
    trust,
    pacing: {
      quotesPerMinute: int(env, "DEMO_ROUTER_QUOTES_PER_MINUTE", ROUTER_DEFAULT_PACING.quotesPerMinute, 1000),
      maxSessions: int(env, "DEMO_ROUTER_MAX_SESSIONS", ROUTER_DEFAULT_PACING.maxSessions, 1000),
      sessionSeconds: int(env, "DEMO_ROUTER_SESSION_SECONDS", ROUTER_DEFAULT_PACING.sessionSeconds, 100_000),
    },
    // The service's OWN pacing notes: it is the only writer. Not the launcher's `DEMO_USAGE_FILE`.
    usageFile: path.resolve(text(env, "LIVE_USAGE_FILE") ?? path.join(dataDir, "router-usage.log")),
    ambiguousLimit: Math.max(1, int(env, "LIVE_AMBIGUOUS_LIMIT", 3, 1000)),
    stepTimeoutMs: int(env, "LIVE_STEP_TIMEOUT_SECONDS", 150, 3600) * 1000,
  };
}

/** Steps a run can still have in front of it once its paid step has begun: plan, work, verify, ledger, report. */
export const STEPS_FROM_PAID = 5;
/** Per step, beyond its timeout: the grace before SIGKILL and the bounded cleanup of its process group. */
export const STEP_CLEANUP_MS = 10_000;

/** The longest a stopping service waits for the run in flight (the service manager's stop timeout must exceed it). */
export function shutdownLimitMs(config: Pick<LiveConfig, "stepTimeoutMs">): number {
  return STEPS_FROM_PAID * (config.stepTimeoutMs + STEP_CLEANUP_MS) + 10_000;
}

/** Names (never values) of the environment variables whose values must not appear in anything the service emits. */
export const SECRET_ENV_NAMES: readonly string[] = [
  "SUBETHA_ROUTER_TOKEN",
  "SUBETHA_PAYER_PRIVATE_KEY",
  "DEMO_INBOUND_FACILITATOR_URL",
];

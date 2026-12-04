/**
 * The `poc serve` process of the kill tests (`delegated-kill.test.ts`), run as its own OS process with
 * `node --import tsx`: the real `startServe` + `RequesterCore` + `ensHireSeam` (pinned MCP over loopback TLS), with the
 * Router double, the shared clock and ENS resolution reached over HTTP in the TEST process, so that their state (every
 * quote and purchase the Router saw) survives a SIGKILL of this process. The lab double runs here (it only writes files
 * in the homes). The witness gateway double is the test process's HTTP server.
 *
 * Inputs (environment): KILL_DATA_DIR, KILL_RPC (origin of the test process's RPC server), KILL_GATEWAY (gateway
 * origin), KILL_WORKER_PORT, KILL_CA_FILE, KILL_FUNDING_KEY. The pause point is selected by NODE_ENV=test,
 * POC_TEST_PAUSE_AT and POC_TEST_PAUSE_DIR (packages/runtime/src/test-pause.ts).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { HireBudget } from "../../agents/requester-mcp/src/budget.js";
import { RequesterCore, type Provider } from "../../agents/requester-mcp/src/core.js";
import { ensHireSeam, type EnsResolutionPort } from "../../agents/requester/src/hire-ens.js";
import { signPersonalWithKey, type RouterPort } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { ServeLog, serveLockMessage, startServe } from "../../packages/toolkit/src/serve.js";
import { fakeLab } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { CHILD_NAME } from "./delegated-helpers.js";

const env = process.env;
const need = (name: string): string => {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`kill-daemon: ${name} missing`);
  return value;
};
const dataDir = need("KILL_DATA_DIR");
const rpcOrigin = need("KILL_RPC");
const gatewayOrigin = need("KILL_GATEWAY");
const workerPort = Number(need("KILL_WORKER_PORT"));
const ca = readFileSync(need("KILL_CA_FILE"), "utf8");
const fundingKey = need("KILL_FUNDING_KEY") as `0x${string}`;

/** The test process's clock: every RPC answer carries it; `sleep` advances it there. */
let clock = 0;
const now = (): number => clock;

async function rpc(op: string, args: unknown): Promise<unknown> {
  const response = await fetch(`${rpcOrigin}/${op}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args ?? null) });
  const body = (await response.json()) as { clock: number; value?: unknown; thrown?: string };
  clock = Math.max(clock, body.clock);
  if (body.thrown !== undefined) throw new Error(body.thrown);
  return body.value;
}

const sleep = async (ms: number): Promise<void> => {
  await rpc("sleep", { ms });
};

const router: RouterPort = {
  privateQuote: (input) => rpc("router/privateQuote", input) as ReturnType<RouterPort["privateQuote"]>,
  privatePurchase: (input) => rpc("router/privatePurchase", input) as ReturnType<RouterPort["privatePurchase"]>,
  privateAttest: (input) => rpc("router/privateAttest", input) as ReturnType<RouterPort["privateAttest"]>,
  privateRecord: (input) => rpc("router/privateRecord", input) as ReturnType<RouterPort["privateRecord"]>,
  status: (paymentId, ownerKey) => rpc("router/status", { paymentId, ownerKey }) as ReturnType<RouterPort["status"]>,
  signInbound: (offer) => rpc("router/signInbound", offer) as ReturnType<RouterPort["signInbound"]>,
  // As the Router double (tests/fakes.ts): deterministic bytes.
  envelopeBytes: (order, outbound, inbound) => Buffer.from(JSON.stringify({ version: "phase5-intent-v1", order, outbound, inbound }), "utf8"),
};

const resolve: EnsResolutionPort = (name) => rpc("resolve", { name }) as ReturnType<EnsResolutionPort>;

const PROVIDER: Provider = { id: "eth-price", description: "Reference ETH price in USDC", method: "GET", host: "api.example.com", path: "/v1/price", profileId: "priv-a-x402-get", upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } };

async function main(): Promise<void> {
  await rpc("clock", null);
  const lab = fakeLab();
  const baseDir = path.join(dataDir, "tasks");
  const opened = HireBudget.open(baseDir);
  if (!opened.ok) {
    process.stderr.write(`kill-daemon: ${serveLockMessage(opened)}\n`);
    process.exit(3);
  }
  const transportFor = (home: string): WitnessTransport =>
    new WitnessTransport({ home, witnessOrigin: gatewayOrigin, access: { principalId: "witness-judge", token: "witness-token" }, signText: async (text) => signPersonalWithKey(fundingKey, text), now, sleep, pollMs: 1_000 });
  const seam = ensHireSeam({
    router,
    lab,
    resolve,
    connection: {
      // The loopback test server is let through the classifier here only; production uses the real one.
      pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false },
      fetch: { port: workerPort, ca },
    },
    transportFor,
    requester: String(await rpc("payer", null)),
    now,
    sleep,
    idleTimeoutMs: 120_000,
  });
  const core = new RequesterCore({
    router,
    lab,
    providers: [PROVIDER],
    limits: { maxTotalAtomic: 60_000n, maxPerCallAtomic: 20_000n, maxCalls: 6, maxExpiryMinutes: 60 },
    budget: opened.budget,
    baseDir,
    inbound: { network: "eip155:84532", asset: USDC },
    trust: "lab-fixture-ca",
    startWorker: () => {
      throw new Error("no local workers");
    },
    transportFor,
    hireEns: seam,
    secrets: ["witness-token"],
    now,
    sleep,
    quotesPerMinute: 100,
    childNames: [CHILD_NAME],
  });
  const handle = await startServe({ dataDir, core, log: new ServeLog(dataDir, () => ["witness-token"], (line) => void process.stderr.write(`kill-daemon: ${line}\n`)), resolve });
  // The stop handler is in place before the test can see "ready" (and so before it can send SIGTERM).
  process.once("SIGTERM", () => {
    void handle.stop().finally(() => process.exit(0));
  });
  process.stdout.write(`ready ${JSON.stringify({ pid: process.pid, resumed: handle.resumed, staleLocks: core.staleLocks() })}\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`kill-daemon: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(2);
});

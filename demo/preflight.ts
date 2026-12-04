/**
 * Preflight for the demo and for the integration test: checks, without any payment and without a running Router,
 * that the two pre-existing dependencies are usable from this repository:
 *
 *   1. the zkTLS lab binary accepts the task-bound `order_id` this repository derives (`payer-keygen --method GET`);
 *   2. the Router checkout's modules load and build the intent envelope for that order.
 *
 * Usage: tsx demo/preflight.ts <empty scratch directory>
 * Needs SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR, SUBETHA_ZKTLS_SRS_DAT and SUBETHA_ROUTER_DIR.
 * Prints one JSON line. Nothing secret is printed; the generated key stays in the scratch directory.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { payerAddressFromEnv, routerFromEnv } from "../agents/requester/src/router.js";
import { pacingOf, renderLiveResult, ROUTER_DEFAULT_PACING, runLiveChecks, type LiveInputs, type PacingLimits } from "./preflight-live.js";
import { deriveOrderId } from "../packages/protocol/src/index.js";
import { privateDir, readJson, sha256Hex } from "../packages/runtime/src/fsutil.js";
import { labFromEnv } from "../packages/runtime/src/lab.js";

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

async function main(): Promise<void> {
  const scratch = process.argv[2];
  if (scratch === undefined) throw new Error("usage");
  const lab = labFromEnv(process.env);
  if (!lab.ok) {
    process.stdout.write(`${JSON.stringify({ ok: false, step: "lab", reason: lab.reason })}\n`);
    process.exit(1);
  }
  const keys = path.join(privateDir(scratch), "keys");
  const orderId = deriveOrderId("preflight", 1, new Uint8Array(16).fill(9));
  const keygen = await lab.lab.run(["payer-keygen", "--payer-dir", keys, "--order-id", orderId, "--host", "api.example.com", "--port", "443", "--path", "/v1/price", "--method", "GET"], 60_000, path.join(scratch, "lab-keygen.log"));
  const order = readJson(path.join(keys, "order.json")) as { order_id?: unknown; payer_pk?: { x?: unknown } } | undefined;
  const keygenOk = keygen.code === 0 && order?.order_id === orderId && typeof order.payer_pk?.x === "string";
  const secretMode = keygenOk ? (statSync(path.join(keys, "secret.json")).mode & 0o777).toString(8) : undefined;

  // The Router client is only constructed, never called: no request leaves this process.
  const router = await routerFromEnv({ ...process.env, SUBETHA_ROUTER_URL: process.env["SUBETHA_ROUTER_URL"] ?? "http://127.0.0.1:9", SUBETHA_ROUTER_PRINCIPAL: process.env["SUBETHA_ROUTER_PRINCIPAL"] ?? "preflight", SUBETHA_ROUTER_TOKEN: process.env["SUBETHA_ROUTER_TOKEN"] ?? "preflight" });
  let envelopeSha256: string | undefined;
  if (router.ok && keygenOk) {
    const bytes = router.router.envelopeBytes(order, { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: "0x9014000000000000000000000000000000006fE1", maxAmount: "10000" }, { network: "eip155:84532", asset: USDC, maxTotal: "12000" });
    const parsed = JSON.parse(bytes.toString("utf8")) as { version?: unknown };
    if (parsed.version === "phase5-intent-v1") envelopeSha256 = sha256Hex(bytes);
  }
  const localOk = keygenOk && router.ok && envelopeSha256 !== undefined;
  const local = { lab: { keygenAcceptsDerivedOrderId: keygenOk, secretFileMode: secretMode }, router: { modulesLoaded: router.ok, ...(router.ok ? {} : { reason: router.reason }), envelopeBuilt: envelopeSha256 !== undefined } };
  if (!process.argv.includes("--live")) {
    process.stdout.write(`${JSON.stringify({ ok: localOk, ...local })}\n`);
    if (!localOk) process.exit(1);
    return;
  }

  // `--live`: the preconditions of a testnet run, all of them reads (no payment, nothing created at the Router).
  const say = (text: string): void => void process.stderr.write(text);
  if (!localOk) {
    say(`preflight: NO-GO: ${!keygenOk ? "the zkTLS lab binary did not accept the order (check SUBETHA_ZKTLS_DELIVERY_BIN / SUBETHA_ZKTLS_LAB_DIR and SUBETHA_ZKTLS_SRS_DAT)" : "the Router checkout's modules could not be used (SUBETHA_ROUTER_DIR)"}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, ...local })}\n`);
    process.exit(1);
  }
  const srs = process.env["SUBETHA_ZKTLS_SRS_DAT"];
  if (srs === undefined || !existsSync(srs) || statSync(srs).size === 0) {
    say("preflight: NO-GO: SUBETHA_ZKTLS_SRS_DAT does not name a readable, non-empty file\n");
    process.stdout.write(`${JSON.stringify({ ok: false, ...local })}\n`);
    process.exit(1);
  }
  const inputs = liveInputsOf(process.env, await payerAddressFromEnv(process.env));
  if (typeof inputs === "string") {
    say(`preflight: NO-GO: ${inputs}\n`);
    process.stdout.write(`${JSON.stringify({ ok: false, ...local })}\n`);
    process.exit(1);
  }
  const live = await runLiveChecks(inputs);
  say(renderLiveResult(live));
  let waitedMs = 0;
  if (live.go) {
    const usageFile = process.env["DEMO_USAGE_FILE"];
    const usage = usageFile !== undefined && existsSync(usageFile) ? readFileSync(usageFile, "utf8") : "";
    const pacing = pacingOf(usage, Date.now(), inputs.paidCalls, pacingLimitsOf(process.env));
    if (pacing.reason !== undefined) {
      if (!process.argv.includes("--wait") || pacing.waitMs > MAX_WAIT_MS) {
        say(`preflight: NO-GO: wait ${Math.ceil(pacing.waitMs / 1000)} s before the next run: ${pacing.reason}\n`);
        process.stdout.write(`${JSON.stringify({ ok: false, ...local, live, pacing })}\n`);
        process.exit(1);
      }
      say(`preflight: waiting ${Math.ceil(pacing.waitMs / 1000)} s: ${pacing.reason}\n`);
      await new Promise((resolve) => setTimeout(resolve, pacing.waitMs));
      waitedMs = pacing.waitMs;
    }
  }
  process.stdout.write(`${JSON.stringify({ ok: live.go, ...local, live, waitedMs })}\n`);
  if (!live.go) process.exit(1);
}

/** The longest the launcher waits by itself for the Router's limits (one session deadline plus a margin). */
const MAX_WAIT_MS = 240_000;

function positiveInt(value: string | undefined, fallback: number): number {
  return value !== undefined && /^[1-9][0-9]{0,5}$/.test(value) ? Number(value) : fallback;
}

function pacingLimitsOf(env: Readonly<Record<string, string | undefined>>): PacingLimits {
  return {
    quotesPerMinute: positiveInt(env["DEMO_ROUTER_QUOTES_PER_MINUTE"], ROUTER_DEFAULT_PACING.quotesPerMinute),
    maxSessions: positiveInt(env["DEMO_ROUTER_MAX_SESSIONS"], ROUTER_DEFAULT_PACING.maxSessions),
    sessionSeconds: positiveInt(env["DEMO_ROUTER_SESSION_SECONDS"], ROUTER_DEFAULT_PACING.sessionSeconds),
  };
}

/** The live inputs from the launcher's environment, or one line saying which variable is missing or malformed. */
export function liveInputsOf(env: Readonly<Record<string, string | undefined>>, payerAddress: string | undefined): LiveInputs | string {
  const need = (name: string): string | undefined => (env[name] !== undefined && env[name] !== "" ? env[name] : undefined);
  const names = ["SUBETHA_ROUTER_URL", "SUBETHA_ROUTER_PRINCIPAL", "SUBETHA_ROUTER_TOKEN", "DEMO_PROFILE", "DEMO_API_HOST", "DEMO_API_PATH", "DEMO_UPSTREAM_PAY_TO"] as const;
  const missing = names.find((name) => need(name) === undefined);
  if (missing !== undefined) return `set ${missing}`;
  const amount = (name: string, fallback: string): bigint | undefined => {
    const value = need(name) ?? fallback;
    return /^[0-9]{1,30}$/.test(value) ? BigInt(value) : undefined;
  };
  const upstreamMax = amount("DEMO_UPSTREAM_MAX", "10000");
  const perCallMax = amount("DEMO_PER_CALL_MAX", "12000");
  const totalMax = amount("DEMO_TOTAL_MAX", "30000");
  if (upstreamMax === undefined || perCallMax === undefined || totalMax === undefined) return "DEMO_UPSTREAM_MAX, DEMO_PER_CALL_MAX and DEMO_TOTAL_MAX must be whole numbers in the asset's smallest unit";
  const outbound = need("DEMO_ROUTER_OUTBOUND_ADDRESS");
  const facilitator = need("DEMO_INBOUND_FACILITATOR_URL");
  return {
    routerUrl: need("SUBETHA_ROUTER_URL")!,
    principalId: need("SUBETHA_ROUTER_PRINCIPAL")!,
    token: need("SUBETHA_ROUTER_TOKEN")!,
    profileId: need("DEMO_PROFILE")!,
    apiHost: need("DEMO_API_HOST")!,
    apiPath: need("DEMO_API_PATH")!,
    network: need("DEMO_NETWORK") ?? "eip155:84532",
    asset: need("DEMO_ASSET") ?? USDC,
    upstreamPayTo: need("DEMO_UPSTREAM_PAY_TO")!,
    upstreamMax,
    perCallMax,
    totalMax,
    paidCalls: (need("DEMO_SECOND_CALL") ?? "1") === "1" ? 2 : 1,
    ...(payerAddress === undefined ? {} : { payerAddress }),
    rpcUrl: need("DEMO_RPC_URL") ?? "https://sepolia.base.org",
    ...(outbound === undefined ? {} : { routerOutboundAddress: outbound }),
    ...(facilitator === undefined ? {} : { inboundFacilitatorUrl: facilitator }),
    nowMs: () => Date.now(),
  };
}

// Run only as a script (the tests import `liveInputsOf`).
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write("preflight: NO-GO: the preflight itself failed unexpectedly\n");
    process.stdout.write(`${JSON.stringify({ ok: false, step: "exception" })}\n`);
    process.exit(1);
  });
}

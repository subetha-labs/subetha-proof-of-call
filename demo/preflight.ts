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
import { statSync } from "node:fs";
import path from "node:path";

import { routerFromEnv } from "../agents/requester/src/router.js";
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
  const ok = keygenOk && router.ok && envelopeSha256 !== undefined;
  process.stdout.write(`${JSON.stringify({ ok, lab: { keygenAcceptsDerivedOrderId: keygenOk, secretFileMode: secretMode }, router: { modulesLoaded: router.ok, ...(router.ok ? {} : { reason: router.reason }), envelopeBuilt: envelopeSha256 !== undefined } })}\n`);
  if (!ok) process.exit(1);
}

main().catch(() => {
  process.stdout.write(`${JSON.stringify({ ok: false, step: "exception" })}\n`);
  process.exit(1);
});

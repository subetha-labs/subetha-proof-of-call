/**
 * Integration checks against the real pre-existing dependencies. Skipped unless the environment names them:
 *
 *   SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR, SUBETHA_ZKTLS_SRS_DAT, SUBETHA_ROUTER_DIR
 *
 * A skip is not a pass. What runs here needs no Router process and moves no funds: it checks that the real lab binary
 * accepts the task-bound order_id and that the Router checkout's modules load and build the intent envelope.
 *
 * NOT covered here: the full requester -> worker -> requester flow against a running Router (quote, purchase,
 * Verifier session, attest, decrypt). That needs a Router started with a private profile, an inbound facilitator and
 * a Provider; the synthetic world for it lives inside the Router repository's own wire test and is not exported as a
 * launcher. It is exercised by `demo/run-local.sh` / `demo/run-testnet.sh` against a Router you start.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const env = process.env;
const haveLab = (env["SUBETHA_ZKTLS_DELIVERY_BIN"] !== undefined || env["SUBETHA_ZKTLS_LAB_DIR"] !== undefined) && env["SUBETHA_ZKTLS_SRS_DAT"] !== undefined;
const haveRouter = env["SUBETHA_ROUTER_DIR"] !== undefined;
const root = path.resolve(import.meta.dirname, "..");

describe.skipIf(!(haveLab && haveRouter))("integration: real lab binary and Router checkout (no Router process, no funds)", () => {
  it("the lab accepts the derived order_id and the Router modules build the intent envelope", async () => {
    const scratch = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-preflight-"));
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(path.join(root, "node_modules/.bin/tsx"), [path.join(root, "demo/preflight.ts"), scratch], { cwd: root, env: process.env, timeout: 120_000 }, (error, out) => (error === null ? resolve(String(out)) : reject(new Error(`preflight failed: ${String(out).slice(0, 400)}`))));
      });
      const result = JSON.parse(stdout.trim().split("\n").pop() ?? "{}") as { ok: boolean; lab: { keygenAcceptsDerivedOrderId: boolean; secretFileMode: string }; router: { modulesLoaded: boolean; envelopeBuilt: boolean } };
      expect(result.ok).toBe(true);
      expect(result.lab.keygenAcceptsDerivedOrderId).toBe(true);
      expect(result.lab.secretFileMode).toBe("600");
      expect(result.router).toMatchObject({ modulesLoaded: true, envelopeBuilt: true });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 180_000);
});

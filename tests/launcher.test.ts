import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, test } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-launcher-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function launch(env: Record<string, string>): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    execFile("bash", [path.join(root, "demo/run-demo.sh")], { cwd: root, env: { PATH: process.env["PATH"] ?? "", HOME: scratch, ...env }, timeout: 30_000 }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stderr, stdout });
    });
  });
}

const BASE = {
  SUBETHA_ROUTER_DIR: scratch,
  SUBETHA_ROUTER_URL: "http://127.0.0.1:9",
  SUBETHA_ROUTER_PRINCIPAL: "p",
  SUBETHA_ROUTER_TOKEN: "launcher-token-canary",
  SUBETHA_PAYER_PRIVATE_KEY: "launcher-key-canary",
  SUBETHA_ZKTLS_SRS_DAT: path.join(scratch, "srs.dat"),
  SUBETHA_ZKTLS_DELIVERY_BIN: path.join(scratch, "delivery"),
  DEMO_PROFILE: "priv-a",
  DEMO_API_HOST: "api.test",
  DEMO_API_PATH: "/v1/price",
  DEMO_UPSTREAM_PAY_TO: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1",
  DEMO_TRUST: "mozilla",
};

describe("launcher guards (nothing is paid, nothing reaches a Router)", () => {
  test("a run directory that already holds a run is refused before anything else, and nothing in it is changed", async () => {
    const run = path.join(scratch, "used-run");
    mkdirSync(path.join(run, "requester"), { recursive: true });
    writeFileSync(path.join(run, "requester", "ledger.jsonl"), "kept\n");
    const result = await launch({ ...BASE, DEMO_RUN_DIR: run, DEMO_USAGE_FILE: path.join(scratch, "usage-a.log") });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("already holds a run");
    expect(readFileSync(path.join(run, "requester", "ledger.jsonl"), "utf8")).toBe("kept\n");
  });

  test("a failed preflight stops the run with NO-GO before the mandate step, names the step, and prints no secret", async () => {
    const result = await launch({ ...BASE, DEMO_RUN_DIR: path.join(scratch, "fresh-run"), DEMO_USAGE_FILE: path.join(scratch, "usage-b.log") });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("=== 0. preflight (no payment) ===");
    expect(result.stderr).not.toContain("=== 1. requester");
    expect(result.stderr).toContain("demo stopped in: 0. preflight");
    expect(result.stderr + result.stdout).not.toContain("launcher-token-canary");
    expect(result.stderr + result.stdout).not.toContain("launcher-key-canary");
  });
});

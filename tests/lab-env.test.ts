/**
 * How the lab binary is located from the environment, in the two documented configurations (a lab checkout
 * directory only; an explicit binary), and what the demo launcher passes to the worker process. An empty variable is
 * the same as an unset one: it must never hide the other configuration.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { envValue, labFromEnv } from "../packages/runtime/src/lab.js";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let root: string;
let labDir: string;
let labDirBin: string;
let explicitBin: string;
let srs: string;

/** A stand-in binary that records which file was executed. */
function fakeBinary(file: string, marker: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\nprintf '%s' "${marker}" > "$1"\n`);
  chmodSync(file, 0o755);
}

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-labenv-"));
  labDir = path.join(root, "lab");
  labDirBin = path.join(labDir, "phase5/runner/target/release/delivery");
  explicitBin = path.join(root, "elsewhere", "delivery");
  srs = path.join(root, "srs.dat");
  fakeBinary(labDirBin, "from-lab-dir");
  fakeBinary(explicitBin, "explicit");
  writeFileSync(srs, "srs");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function whichRan(env: Record<string, string | undefined>): Promise<string> {
  const lab = labFromEnv(env);
  if (!lab.ok) return `refused: ${lab.reason}`;
  const out = path.join(root, `ran-${Math.random().toString(16).slice(2)}`);
  const started = Date.now();
  const run = await lab.lab.run([out], 10_000);
  // A failure says how it failed: the helper reports `null` both for its 10 s timeout and for a spawn error, so the
  // time taken is what tells them apart.
  if (run.code !== 0 || !existsSync(out)) return `did not run (code ${String(run.code)} after ${Date.now() - started} ms, output ${existsSync(out) ? "written" : "absent"})`;
  return execFileSync("/bin/cat", [out], { encoding: "utf8" });
}

describe("labFromEnv", () => {
  it("lab directory only: runs the binary inside the lab checkout", async () => {
    expect(await whichRan({ SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ZKTLS_SRS_DAT: srs })).toBe("from-lab-dir");
  });

  it("lab directory with an EMPTY binary variable: the empty value does not suppress the directory", async () => {
    expect(await whichRan({ SUBETHA_ZKTLS_DELIVERY_BIN: "", SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ZKTLS_SRS_DAT: srs })).toBe("from-lab-dir");
    expect(await whichRan({ SUBETHA_ZKTLS_DELIVERY_BIN: "  ", SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ZKTLS_SRS_DAT: srs })).toBe("from-lab-dir");
  });

  it("explicit binary: runs it, with or without an empty lab directory variable", async () => {
    expect(await whichRan({ SUBETHA_ZKTLS_DELIVERY_BIN: explicitBin, SUBETHA_ZKTLS_SRS_DAT: srs })).toBe("explicit");
    expect(await whichRan({ SUBETHA_ZKTLS_DELIVERY_BIN: explicitBin, SUBETHA_ZKTLS_LAB_DIR: "", SUBETHA_ZKTLS_SRS_DAT: srs })).toBe("explicit");
  });

  it("both set: the explicit binary wins", async () => {
    expect(await whichRan({ SUBETHA_ZKTLS_DELIVERY_BIN: explicitBin, SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ZKTLS_SRS_DAT: srs })).toBe("explicit");
  });

  it("refuses when neither is set, when both are empty, and when the SRS is empty", () => {
    expect(labFromEnv({ SUBETHA_ZKTLS_SRS_DAT: srs })).toEqual({ ok: false, reason: "set SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR" });
    expect(labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: "", SUBETHA_ZKTLS_LAB_DIR: "", SUBETHA_ZKTLS_SRS_DAT: srs })).toEqual({ ok: false, reason: "set SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR" });
    expect(labFromEnv({ SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ZKTLS_SRS_DAT: "" })).toEqual({ ok: false, reason: "set SUBETHA_ZKTLS_SRS_DAT" });
  });

  it("refuses a configured binary that does not exist instead of falling back silently", () => {
    expect(labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: path.join(root, "missing"), SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ZKTLS_SRS_DAT: srs })).toMatchObject({ ok: false });
  });

  it("envValue treats empty and whitespace-only as unset", () => {
    expect(envValue({ A: "" }, "A")).toBeUndefined();
    expect(envValue({ A: " \t" }, "A")).toBeUndefined();
    expect(envValue({}, "A")).toBeUndefined();
    expect(envValue({ A: "x" }, "A")).toBe("x");
  });
});

describe("demo launcher: the worker's environment", () => {
  /** Sources demo/worker-env.sh with the given environment and returns the environment the worker would get. */
  function workerEnvironment(env: Record<string, string>): Record<string, string> {
    const out = execFileSync("/bin/bash", ["-c", 'set -euo pipefail; . "$1"; env -i "${worker_env[@]}" /usr/bin/env', "bash", path.join(repo, "demo", "worker-env.sh")], {
      env: { PATH: "/usr/bin:/bin", HOME: root, SUBETHA_ZKTLS_SRS_DAT: srs, AGENT_WORKER_HOME: path.join(root, "w"), AGENT_HANDOFF_DIR: path.join(root, "h"), ...env },
      encoding: "utf8",
    });
    return Object.fromEntries(out.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  }

  it("lab directory only: no (empty) binary variable is exported, and the worker's lab resolves", () => {
    const env = workerEnvironment({ SUBETHA_ZKTLS_LAB_DIR: labDir });
    expect(Object.hasOwn(env, "SUBETHA_ZKTLS_DELIVERY_BIN")).toBe(false);
    expect(env["SUBETHA_ZKTLS_LAB_DIR"]).toBe(labDir);
    expect(labFromEnv(env).ok).toBe(true);
  });

  it("explicit binary only: no (empty) lab directory variable is exported, and the worker's lab resolves", () => {
    const env = workerEnvironment({ SUBETHA_ZKTLS_DELIVERY_BIN: explicitBin });
    expect(Object.hasOwn(env, "SUBETHA_ZKTLS_LAB_DIR")).toBe(false);
    expect(env["SUBETHA_ZKTLS_DELIVERY_BIN"]).toBe(explicitBin);
    expect(labFromEnv(env).ok).toBe(true);
  });

  it("an empty variable in the launcher's own environment is not passed on", () => {
    const env = workerEnvironment({ SUBETHA_ZKTLS_DELIVERY_BIN: "", SUBETHA_ZKTLS_LAB_DIR: labDir });
    expect(Object.hasOwn(env, "SUBETHA_ZKTLS_DELIVERY_BIN")).toBe(false);
  });

  it("passes no Router credential and no funding key to the worker", () => {
    const env = workerEnvironment({ SUBETHA_ZKTLS_LAB_DIR: labDir, SUBETHA_ROUTER_TOKEN: "t", SUBETHA_PAYER_PRIVATE_KEY: "k", SUBETHA_ROUTER_PRINCIPAL: "p" });
    expect(Object.keys(env).sort()).toEqual(["AGENT_HANDOFF_DIR", "AGENT_WORKER_HOME", "HOME", "PATH", "SUBETHA_ZKTLS_LAB_DIR", "SUBETHA_ZKTLS_SRS_DAT"]);
  });
});

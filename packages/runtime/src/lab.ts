import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { writePrivate } from "./fsutil.js";

/**
 * The zkTLS lab binary (`delivery`), pre-existing work that this repository only spawns.
 * Its output can contain private material, so it is written to a 0600 log file and never echoed.
 */
export interface Lab {
  run(args: readonly string[], timeoutMs: number, logFile?: string): Promise<{ readonly code: number | null }>;
}

export type LabFromEnv = { readonly ok: true; readonly lab: Lab } | { readonly ok: false; readonly reason: string };

/**
 * An environment value, with an empty (or whitespace-only) value treated as unset. Launchers and shells easily pass
 * `NAME=""`; that must not suppress a fallback that a set-and-valid sibling variable provides.
 */
export function envValue(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

/**
 * `SUBETHA_ZKTLS_DELIVERY_BIN` (the binary) or `SUBETHA_ZKTLS_LAB_DIR` (a lab checkout with the built binary),
 * and `SUBETHA_ZKTLS_SRS_DAT` (the SRS file the proofs need).
 */
export function labFromEnv(env: Readonly<Record<string, string | undefined>>): LabFromEnv {
  const direct = envValue(env, "SUBETHA_ZKTLS_DELIVERY_BIN");
  const labDir = envValue(env, "SUBETHA_ZKTLS_LAB_DIR");
  const bin = direct ?? (labDir === undefined ? undefined : path.join(labDir, "phase5/runner/target/release/delivery"));
  const srs = envValue(env, "SUBETHA_ZKTLS_SRS_DAT");
  if (bin === undefined) return { ok: false, reason: "set SUBETHA_ZKTLS_DELIVERY_BIN or SUBETHA_ZKTLS_LAB_DIR" };
  if (srs === undefined) return { ok: false, reason: "set SUBETHA_ZKTLS_SRS_DAT" };
  if (!existsSync(bin)) return { ok: false, reason: "the zkTLS lab binary was not found at the configured location" };
  if (!existsSync(srs)) return { ok: false, reason: "the SRS file was not found at the configured location" };
  const pathEnv = envValue(env, "PATH") ?? "/usr/bin:/bin";
  return {
    ok: true,
    lab: {
      run(args, timeoutMs, logFile) {
        return new Promise((resolve) => {
          // Minimal environment: the child gets no key, token or other variable of the calling agent.
          execFile(bin, [...args], { env: { PATH: pathEnv, DELIVERY_SRS_DAT: srs, RUST_LOG: "info" }, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
            const code = error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : null;
            if (logFile !== undefined) {
              try {
                writePrivate(logFile, `# exit ${String(code)}\n# stdout\n${String(stdout)}\n# stderr\n${String(stderr)}\n`);
              } catch {
                // A log that cannot be written does not change the result.
              }
            }
            resolve({ code });
          });
        });
      },
    },
  };
}

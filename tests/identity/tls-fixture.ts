/**
 * A throwaway self-signed certificate for `worker.test`, generated per test run with the system's `openssl` into a
 * temporary directory (nothing is committed). Used to run real TLS against loopback servers.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const TEST_HOSTNAME = "worker.test";

export function makeTestCert(): { readonly key: string; readonly cert: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-tls-"));
  try {
    const key = path.join(dir, "key.pem");
    const cert = path.join(dir, "cert.pem");
    execFileSync(
      "openssl",
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${TEST_HOSTNAME}`, "-addext", `subjectAltName=DNS:${TEST_HOSTNAME}`],
      { stdio: "ignore" },
    );
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, statSync } from "node:fs";
import path from "node:path";

import { labFromEnv, type Lab } from "../../runtime/src/lab.js";
import { PINNED_DELIVERY_BUILDS, PLATFORMS, ROUTER_SOURCE, SRS_PIN } from "./pins.js";

/** Requirements P-3 at run time too (not only in setup): `undefined` when this platform is supported or unverified. */
export function platformRefusal(platform: string = `${process.platform}-${process.arch}`): string | undefined {
  return PLATFORMS[platform] === undefined ? `${platform} is not supported (supported: macOS arm64; Linux arm64 unverified)` : undefined;
}

/**
 * The zkTLS `delivery` binary on the requester's machine (witness design 6.3, D2: the binary verifies the proof
 * before R decrypts). Its source is public in the SubEtha Router repository under `zktls/`; the toolkit never
 * downloads or builds it. Setup checks a binary the user built: it exists and is executable, its sha256 (and, on
 * request, that it equals SubEtha's pinned build), and that `delivery capabilities` offers the proxy TLS mode.
 */

export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve())
      .on("error", reject);
  });
  return hash.digest("hex");
}

/** The exact steps to build the binary and fetch the SRS from the pinned source. Printed, never run. */
export function buildSteps(): string[] {
  return [
    `git clone ${ROUTER_SOURCE.repository} subetha-router`,
    "cd subetha-router",
    `git checkout ${ROUTER_SOURCE.commit}`,
    "cd zktls",
    "./fetch-tlsn.sh        # TLSNotary at its pinned commit -> third_party/tlsn",
    "./fetch-srs.sh         # BN254 SRS (134,283,392 bytes, sha256 checked) -> srs/bn254_g1.dat",
    "./build.sh build       # -> runner/target/release/delivery (needs rustup, git, curl, a C/C++ toolchain)",
    'poc setup --delivery-bin "$PWD/runner/target/release/delivery" --srs "$PWD/srs/bn254_g1.dat" …',
  ];
}

export type DeliveryCheck =
  | { readonly ok: true; readonly sha256: string; readonly pinned: "matched" | "not_requested" | "no_pin_for_platform"; readonly tlsModes: readonly string[] }
  | { readonly ok: false; readonly reason: string };

/** Runs `<bin> capabilities` with an empty environment (no key, token or variable of the caller). */
function capabilities(bin: string): Promise<{ readonly ok: true; readonly tlsModes: readonly string[] } | { readonly ok: false }> {
  return new Promise((resolve) => {
    execFile(bin, ["capabilities"], { env: { PATH: "/usr/bin:/bin" }, timeout: 15_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error !== null) return resolve({ ok: false });
      try {
        const parsed = JSON.parse(String(stdout).trim()) as unknown;
        const modes = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["tls_modes"] : undefined;
        if (!Array.isArray(modes) || !modes.every((mode) => typeof mode === "string")) return resolve({ ok: false });
        resolve({ ok: true, tlsModes: modes as string[] });
      } catch {
        resolve({ ok: false });
      }
    });
  });
}

export async function checkDeliveryBinary(bin: string, options: { readonly platform: string; readonly requirePinned: boolean }): Promise<DeliveryCheck> {
  if (!path.isAbsolute(bin)) return { ok: false, reason: "the delivery binary path must be absolute" };
  try {
    if (!statSync(bin).isFile()) return { ok: false, reason: "the delivery binary path is not a file" };
    accessSync(bin, constants.X_OK);
  } catch {
    return { ok: false, reason: "the delivery binary does not exist or is not executable" };
  }
  const sha256 = await sha256File(bin);
  const pin = PINNED_DELIVERY_BUILDS[options.platform];
  let pinned: "matched" | "not_requested" | "no_pin_for_platform" = "not_requested";
  if (options.requirePinned) {
    if (pin === undefined) return { ok: false, reason: `there is no pinned build for ${options.platform}; leave out --pinned-build to use your own build` };
    if (pin.sha256 !== sha256) return { ok: false, reason: "the delivery binary is not the pinned build (its sha256 differs); leave out --pinned-build to use your own build" };
    pinned = "matched";
  } else if (pin === undefined) {
    pinned = "no_pin_for_platform";
  }
  // Only a binary the user pointed at, after the checks above, is run, and only with `capabilities`.
  const caps = await capabilities(bin);
  if (!caps.ok) return { ok: false, reason: "`delivery capabilities` did not answer with its JSON (is this the zkTLS delivery binary?)" };
  if (!caps.tlsModes.includes("proxy")) return { ok: false, reason: "this delivery binary does not support the proxy TLS mode; build it from the pinned source" };
  return { ok: true, sha256, pinned, tlsModes: caps.tlsModes };
}

/**
 * The lab for `poc mcp` and `poc audit`: the configured binary, run only while its sha256 still equals the one setup
 * recorded. The digest is checked at start and again before every run, so a binary replaced after setup or between
 * runs is not executed; a run refused this way returns exit code `null`, which every caller treats as a failed step
 * (the call ends not verified). Limit: the check and the start of the process open the path separately, so a process
 * of the same user that swaps the file in that instant is not stopped (isolation from a malicious process of the same
 * user is one of the verdict's non-claims).
 */
export async function trustedLab(config: { readonly deliveryBin: string; readonly deliverySha256: string; readonly srsFile: string }, pathEnv: string | undefined): Promise<{ readonly ok: true; readonly lab: Lab } | { readonly ok: false; readonly reason: string }> {
  const unchanged = async (): Promise<boolean> => (await sha256File(config.deliveryBin).catch(() => "")) === config.deliverySha256;
  if (!(await unchanged())) return { ok: false, reason: "the delivery binary changed since setup (its sha256 differs); run poc setup again" };
  const inner = labFromEnv({ SUBETHA_ZKTLS_DELIVERY_BIN: config.deliveryBin, SUBETHA_ZKTLS_SRS_DAT: config.srsFile, PATH: pathEnv });
  if (!inner.ok) return inner;
  return {
    ok: true,
    lab: {
      async run(args, timeoutMs, logFile) {
        if (!(await unchanged())) return { code: null };
        return inner.lab.run(args, timeoutMs, logFile);
      },
    },
  };
}

export async function checkSrs(file: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (!path.isAbsolute(file)) return { ok: false, reason: "the SRS path must be absolute" };
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return { ok: false, reason: "the SRS path is not a file" };
    if (stat.size !== SRS_PIN.bytes) return { ok: false, reason: "the SRS file has the wrong size (run zktls/fetch-srs.sh)" };
  } catch {
    return { ok: false, reason: "the SRS file does not exist" };
  }
  if ((await sha256File(file)) !== SRS_PIN.sha256) return { ok: false, reason: "the SRS file's sha256 differs from the pinned value (run zktls/fetch-srs.sh)" };
  return { ok: true };
}

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readlinkSync, readSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { readJson } from "../../runtime/src/fsutil.js";
import { labFromEnv, type Lab } from "../../runtime/src/lab.js";
import { deliveryPackageName, PINNED_DELIVERY_BUILDS, PLATFORMS, ROUTER_SOURCE, SRS_PIN } from "./pins.js";

/** Requirements P-3 at run time too (not only in setup): `undefined` when this platform is supported or unverified. */
export function platformRefusal(platform: string = `${process.platform}-${process.arch}`): string | undefined {
  return PLATFORMS[platform] === undefined ? `${platform} is not supported (supported: macOS arm64 and Linux arm64)` : undefined;
}

/**
 * The zkTLS `delivery` binary on the requester's machine (witness design 6.3, D2: the binary verifies the proof
 * before R decrypts). Its source is public in the SubEtha Router repository under `zktls/`. The toolkit itself never
 * downloads or builds it: the binary is either the prebuilt one that npm installed with this package (an optional
 * dependency for the platform, accepted only with the pinned sha256) or one the user built and named with
 * `--delivery-bin`. Setup checks that it exists and is executable, its sha256 (for an own build the pin is required
 * only on request), and that `delivery capabilities` offers the proxy TLS mode.
 */

/**
 * The prebuilt binary of the platform's package, when npm installed it next to this package: the path of its
 * `bin/delivery`, else `undefined`. The package is located through its `package.json`; none of its code is run.
 * `from` is the module to resolve from (the installed `dist/poc.mjs`).
 */
export function packagedDeliveryBin(platform: string, from: string = import.meta.url): string | undefined {
  if (PINNED_DELIVERY_BUILDS[platform] === undefined) return undefined;
  try {
    const manifest = createRequire(from).resolve(`${deliveryPackageName(platform)}/package.json`);
    const bin = path.join(path.dirname(manifest), "bin", "delivery");
    return statSync(bin).isFile() ? bin : undefined;
  } catch {
    return undefined;
  }
}

const DELIVERY_PACKAGE_PREFIX = "zktls-delivery-";

/**
 * Whether a path passes through a `@subetha/zktls-delivery-*` package directory, directly or through symbolic links
 * (a link into a package, a package whose `bin/delivery` is a link out of it, a chain of links through one, a linked
 * directory), wherever that package is installed. Such a binary is always held to the pinned sha256.
 */
export function insideDeliveryPackage(file: string): boolean {
  // The path is resolved here one component at a time, as the kernel does it: a work list of the components still
  // to come, `..` applied to the prefix resolved so far (never collapsed beforehand), a symbolic link replaced by its
  // target. At EVERY step the unresolved view is judged: the prefix resolved so far, with the next component still
  // under its own name (a link not yet followed), followed by everything still to come, lexically normalised; if
  // that names `@subetha/zktls-delivery-*`, the binary is the package's. Each directory reached is also judged by
  // its package.json. A loop, or more than MAX_LINK_HOPS links, counts as inside (fail closed); a component that
  // does not exist is taken as written.
  const start = absoluteAsWritten(file);
  const root = path.parse(start).root;
  const pending = start.slice(root.length).split(path.sep);
  let current = root;
  let hops = 0;
  while (pending.length > 0) {
    const component = pending.shift()!;
    if (component === "" || component === ".") continue;
    if (component === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, component);
    if (namesDeliveryPackage(path.normalize([next, ...pending].join(path.sep))) || isDeliveryPackagePath(next)) return true;
    let target: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink()) target = readlinkSync(next);
    } catch {
      target = undefined;
    }
    if (target === undefined) {
      current = next;
      continue;
    }
    hops += 1;
    if (hops > MAX_LINK_HOPS) return true;
    // The link's target replaces the link: relative to the link's directory, or from the root when absolute.
    if (path.isAbsolute(target)) current = path.parse(target).root;
    pending.unshift(...target.slice(path.isAbsolute(target) ? path.parse(target).root.length : 0).split(path.sep));
  }
  return false;
}

const MAX_LINK_HOPS = 40;

/**
 * A path made absolute WITHOUT collapsing `..` or `.`: `a/link/../x` can name another file than `a/x` when `link` is
 * a symbolic link, and the binary's path has to stay the one the system resolves.
 */
export function absoluteAsWritten(file: string): string {
  return path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;
}

/** By name: `@subetha` directly followed by `zktls-delivery-*` among the path's components. */
function namesDeliveryPackage(candidate: string): boolean {
  const segments = candidate.split(path.sep);
  return segments.some((segment, index) => segment === "@subetha" && (segments[index + 1] ?? "").startsWith(DELIVERY_PACKAGE_PREFIX));
}

/** One path reached: under `@subetha/zktls-delivery-*` by name, or a directory whose package.json names such a package. */
function isDeliveryPackagePath(visited: string): boolean {
  if (namesDeliveryPackage(visited)) return true;
  const manifest = readJson(path.join(visited, "package.json"), 64 * 1024);
  const name = typeof manifest === "object" && manifest !== null ? (manifest as Record<string, unknown>)["name"] : undefined;
  return typeof name === "string" && name.startsWith(`@subetha/${DELIVERY_PACKAGE_PREFIX}`);
}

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

/** The exact steps to build the binary and fetch the SRS from the pinned source (the alternative to the prebuilt package). Printed, never run. */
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
  | { readonly ok: false; readonly reason: string; readonly changed?: true };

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

/**
 * `fromPackage`: the binary comes from the platform's npm package, so it must be the pinned build whatever
 * `requirePinned` says. `unchangedFrom`: the sha256 the last setup recorded for a binary the user did not name again
 * in this run; other bytes are refused. Every refusal happens before the binary is run.
 */
export async function checkDeliveryBinary(bin: string, options: { readonly platform: string; readonly requirePinned: boolean; readonly fromPackage?: boolean; readonly unchangedFrom?: string; readonly pins?: typeof PINNED_DELIVERY_BUILDS }): Promise<DeliveryCheck> {
  if (!path.isAbsolute(bin)) return { ok: false, reason: "the delivery binary path must be absolute" };
  try {
    if (!statSync(bin).isFile()) return { ok: false, reason: "the delivery binary path is not a file" };
    accessSync(bin, constants.X_OK);
  } catch {
    return { ok: false, reason: "the delivery binary does not exist or is not executable" };
  }
  const sha256 = await sha256File(bin);
  // `pins` is for tests (a stand-in binary cannot have the real digest); the commands always use the real pins.
  const pin = (options.pins ?? PINNED_DELIVERY_BUILDS)[options.platform];
  let pinned: "matched" | "not_requested" | "no_pin_for_platform" = "not_requested";
  if (options.fromPackage === true) {
    if (pin === undefined || pin.sha256 !== sha256) {
      return { ok: false, reason: `the binary in ${deliveryPackageName(options.platform)} is not the pinned build (its sha256 differs) and was not run; reinstall the package, or give your own build (outside any @subetha/zktls-delivery package directory) with --delivery-bin` };
    }
    pinned = "matched";
  } else if (options.requirePinned) {
    if (pin === undefined) return { ok: false, reason: `there is no pinned build for ${options.platform}; leave out --pinned-build to use your own build` };
    if (pin.sha256 !== sha256) return { ok: false, reason: "the delivery binary is not the pinned build (its sha256 differs); leave out --pinned-build to use your own build" };
    pinned = "matched";
  } else if (pin === undefined) {
    pinned = "no_pin_for_platform";
  } else if (pin.sha256 === sha256) {
    pinned = "matched";
  }
  if (options.unchangedFrom !== undefined && options.unchangedFrom !== sha256) {
    return { ok: false, changed: true, reason: "the delivery binary is not the one the last setup recorded (its sha256 differs) and was not run" };
  }
  // Only a binary that passed the checks above is run, and only with `capabilities`.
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

/**
 * Why `dir` cannot safely hold a file whose content was checked, or `undefined`: it must belong to this user and
 * must not be writable by group or others, unless it has the sticky bit (there, others cannot rename or remove this
 * user's entries).
 */
export function directoryTrouble(dir: string): string | undefined {
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return `the directory ${dir} cannot be read`;
  }
  if (!stat.isDirectory()) return `${dir} is not a directory`;
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return `the directory ${dir} is not owned by this user; choose a directory of your own`;
  if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) return `the directory ${dir} can be written by other users (group or world writable without the sticky bit); run chmod go-w on it or choose another`;
  return undefined;
}

/** The sha256 of an open file, read from its start through the descriptor. */
export function sha256OfDescriptor(fd: number): string {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  for (let position = 0; ; ) {
    const n = readSync(fd, buffer, 0, buffer.length, position);
    if (n === 0) break;
    hash.update(buffer.subarray(0, n));
    position += n;
  }
  return hash.digest("hex");
}

/**
 * `missing`: nothing is there. `mismatch`: a file of this user is there with other content (it may be replaced).
 * `unsafe`: the file or its place cannot be trusted whatever its content; nothing is done with it.
 */
export type PinnedFileCheck = { readonly ok: true } | { readonly ok: false; readonly kind: "missing" | "mismatch" | "unsafe"; readonly reason: string };

/**
 * Checks an existing file against a pin through ONE descriptor, so that the file judged is the file hashed: opened
 * without following a link, it must be a regular file of this user that no one else can write, with one name; its
 * size and sha256 are read from the descriptor; afterwards the path must still name that same file (device and
 * inode). `afterHashed` is for tests (called between the hash and the last look at the path).
 */
export function verifyPinnedFile(file: string, pin: { readonly sha256: string; readonly bytes: number }, afterHashed?: () => void): PinnedFileCheck {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT") return { ok: false, kind: "missing", reason: "the SRS file does not exist" };
    return { ok: false, kind: "unsafe", reason: code === "ELOOP" ? "the SRS path is a symbolic link (give the file itself)" : "the SRS file cannot be read" };
  }
  try {
    const held = fstatSync(fd);
    if (!held.isFile()) return { ok: false, kind: "unsafe", reason: "the SRS path is not a regular file" };
    if (typeof process.getuid === "function" && held.uid !== process.getuid()) return { ok: false, kind: "unsafe", reason: "the SRS file is not owned by this user" };
    if ((held.mode & 0o022) !== 0) return { ok: false, kind: "unsafe", reason: "the SRS file can be written by other users (run: chmod go-w on it)" };
    if (held.nlink !== 1) return { ok: false, kind: "unsafe", reason: "the SRS file has more than one name (hard links); use a copy of your own" };
    if (held.size !== pin.bytes) return { ok: false, kind: "mismatch", reason: "the SRS file has the wrong size (fetch it again: poc fetch-srs)" };
    if (sha256OfDescriptor(fd) !== pin.sha256) return { ok: false, kind: "mismatch", reason: "the SRS file's sha256 differs from the pinned value (fetch it again: poc fetch-srs)" };
    afterHashed?.();
    const named = lstatSync(file, { throwIfNoEntry: false });
    if (named === undefined || !named.isFile() || named.dev !== held.dev || named.ino !== held.ino) return { ok: false, kind: "unsafe", reason: "the SRS file was replaced while it was being checked" };
    return { ok: true };
  } catch {
    return { ok: false, kind: "unsafe", reason: "the SRS file cannot be read" };
  } finally {
    closeSync(fd);
  }
}

/**
 * Setup's check of the SRS file it records, the same one `poc fetch-srs` applies to a file that is already there:
 * the directory is this user's and protected from others, and the file is verified through one descriptor.
 */
export async function checkSrs(file: string, options: { readonly pin?: { readonly sha256: string; readonly bytes: number }; readonly afterHashed?: () => void } = {}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (!path.isAbsolute(file)) return { ok: false, reason: "the SRS path must be absolute" };
  if (lstatSync(file, { throwIfNoEntry: false }) === undefined) return { ok: false, reason: "the SRS file does not exist" };
  const trouble = directoryTrouble(path.dirname(file));
  if (trouble !== undefined) return { ok: false, reason: trouble };
  const checked = verifyPinnedFile(file, options.pin ?? SRS_PIN, options.afterHashed);
  return checked.ok ? { ok: true } : { ok: false, reason: checked.reason };
}

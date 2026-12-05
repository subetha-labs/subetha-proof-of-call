/**
 * The filesystem checks of the worker's run root (specs/worker-executor-design.md 7.1 mechanism 1, 7.4 step ii) and
 * the rule of the local-development override.
 *
 * `checkRunRoot` judges the filesystem's IDENTITY (a mount of its own: its device differs from the data directory's
 * and from its own parent's), its CAP (total size from `statfs` at most the bound) and its ACCESSIBILITY (it can be
 * listed and written). It never judges contents: what a previous instance left there is the reconciliation's
 * business (7.4), which runs whatever this check answered.
 */
import { accessSync, constants, readdirSync, statfsSync, statSync } from "node:fs";

/** The filesystem calls `checkRunRoot` makes, injectable for tests. Each throws as `node:fs` does (`code` set). */
export interface StorageFsSeam {
  statfs(path: string): { blocks: number; bsize: number };
  stat(path: string): { dev: number; isDirectory: boolean };
  readdir(path: string): string[];
  accessWrite(path: string): void;
}

export type StorageCheck =
  | { ok: true; totalBytes: number }
  | { ok: false; reason: "run_root_missing" | "run_root_inaccessible" | "run_root_same_filesystem" | "run_root_not_capped" };

const realFs: StorageFsSeam = {
  statfs(path) {
    const stats = statfsSync(path);
    return { blocks: stats.blocks, bsize: stats.bsize };
  },
  stat(path) {
    const stats = statSync(path);
    return { dev: stats.dev, isDirectory: stats.isDirectory() };
  },
  readdir(path) {
    return readdirSync(path);
  },
  accessWrite(path) {
    accessSync(path, constants.W_OK | constants.X_OK);
  },
};

function codeOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

/**
 * Identity, cap and accessibility of the run root — never its contents (the listing only proves that it can be
 * listed; its result is not looked at).
 *
 * - `run_root_missing`: the path does not exist, or is not a directory.
 * - `run_root_inaccessible`: it cannot be examined, listed or written, or its size cannot be read.
 * - `run_root_same_filesystem`: its device equals the data directory's or its own parent's (it is not a mount point of
 *   its own), or one of those two devices cannot be read, so the identity cannot be shown.
 * - `run_root_not_capped`: its total size (blocks × block size) is above `maxBytes`, or is not a positive number.
 *
 * The parent is examined as `<runRoot>/..`, resolved by the filesystem and not by string surgery, so a symbolic link
 * to a directory inside another filesystem does not pass for a mount point.
 */
export function checkRunRoot(runRoot: string, execDir: string, maxBytes: number, fs: StorageFsSeam = realFs): StorageCheck {
  let root: { dev: number; isDirectory: boolean };
  try {
    root = fs.stat(runRoot);
  } catch (error) {
    const code = codeOf(error);
    return { ok: false, reason: code === "ENOENT" || code === "ENOTDIR" ? "run_root_missing" : "run_root_inaccessible" };
  }
  if (!root.isDirectory) return { ok: false, reason: "run_root_missing" };
  try {
    fs.readdir(runRoot);
    fs.accessWrite(runRoot);
  } catch {
    return { ok: false, reason: "run_root_inaccessible" };
  }
  let dataDev: number;
  let parentDev: number;
  try {
    dataDev = fs.stat(execDir).dev;
    parentDev = fs.stat(`${runRoot}/..`).dev;
  } catch {
    return { ok: false, reason: "run_root_same_filesystem" };
  }
  if (!Number.isFinite(root.dev) || root.dev === dataDev || root.dev === parentDev) return { ok: false, reason: "run_root_same_filesystem" };
  let size: { blocks: number; bsize: number };
  try {
    size = fs.statfs(runRoot);
  } catch {
    return { ok: false, reason: "run_root_inaccessible" };
  }
  const totalBytes = size.blocks * size.bsize;
  if (!Number.isSafeInteger(size.blocks) || !Number.isSafeInteger(size.bsize) || !Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > maxBytes) {
    return { ok: false, reason: "run_root_not_capped" };
  }
  return { ok: true, totalBytes };
}

/**
 * The run root's entries, sorted by name. `isDirectory` is true for a real directory only (not for a symbolic link
 * to one). Throws when the run root cannot be listed; the caller decides what that means.
 */
export function listRunRoot(runRoot: string): { name: string; isDirectory: boolean }[] {
  return readdirSync(runRoot, { withFileTypes: true })
    .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function loopbackHost(host: string): boolean {
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return octets !== null && octets.slice(1).every((octet) => Number(octet) <= 255);
}

/**
 * Whether `WORKER_EXECUTOR_STORAGE=unbounded-local` may be used: only when the listener is bound to a loopback
 * address and every witness origin is a loopback origin (in serialized form, `http` or `https`), so the service
 * cannot serve any stage beyond local testing. Anything that does not parse is not loopback.
 */
export function unboundedLocalAllowed(listenHost: string, witnessOrigins: readonly string[]): boolean {
  if (typeof listenHost !== "string" || !loopbackHost(listenHost)) return false;
  return witnessOrigins.every((origin) => {
    if (typeof origin !== "string") return false;
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return false;
    }
    return url.origin === origin && (url.protocol === "http:" || url.protocol === "https:") && loopbackHost(url.hostname);
  });
}

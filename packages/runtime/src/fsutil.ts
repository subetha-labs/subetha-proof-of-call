import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Creates a directory readable only by the current user (0700). */
export function privateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * The two low-level operations durability depends on, behind one object so tests can observe and replace them.
 * `write` has the contract of `fs.writeSync` (it may write fewer bytes than asked); `fsyncDir` makes a directory
 * entry (a newly created or renamed file) durable.
 */
export const fsHooks = {
  write(fd: number, bytes: Uint8Array, offset: number, length: number): number {
    return writeSync(fd, bytes, offset, length);
  },
  fsyncDir(dir: string): void {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
};

/** Writes ALL bytes, continuing after short writes. Throws if a write makes no progress. */
export function writeAll(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fsHooks.write(fd, bytes, offset, bytes.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0 || written > bytes.length - offset) throw new Error("write made no progress");
    offset += written;
  }
}

/**
 * Writes a file readable only by the current user (0600), durably: temp file, complete write, fsync, rename, then
 * fsync of the parent directory so the rename itself survives a crash.
 */
export function writePrivate(file: string, bytes: Uint8Array | string): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeAll(fd, typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes);
    fsyncSync(fd);
  } catch (error) {
    // An incomplete temp file is never renamed into place and is not left behind.
    rmSync(temp, { force: true });
    throw error;
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  chmodSync(file, 0o600);
  fsHooks.fsyncDir(path.dirname(file));
}

export function writePrivateJson(file: string, value: unknown): void {
  writePrivate(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Reads a file only if it is a regular file no larger than `maxBytes`; otherwise undefined. */
export function readBounded(file: string, maxBytes: number): Buffer | undefined {
  if (!existsSync(file)) return undefined;
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > maxBytes) return undefined;
  return readFileSync(file);
}

export function readJson(file: string, maxBytes = 1024 * 1024): unknown {
  const bytes = readBounded(file, maxBytes);
  if (bytes === undefined) return undefined;
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** Joins a file NAME (no separators) to a directory. The validators already restrict names; this is a second guard. */
export function inside(dir: string, name: string): string {
  if (name !== path.basename(name) || name === "." || name === "..") throw new Error("file name must not contain a path");
  return path.join(dir, name);
}

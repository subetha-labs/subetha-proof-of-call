import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

import { directoryTrouble, sha256OfDescriptor, verifyPinnedFile } from "./delivery.js";
import { SRS_PIN, SRS_URL } from "./pins.js";

/**
 * `poc fetch-srs`: downloads the BN254 SRS the `delivery` binary proves and verifies with, the way
 * `zktls/fetch-srs.sh` in the Router repository does: one HTTP range request for the first `SRS_PIN.bytes` bytes of
 * `SRS_URL`, accepted only when size and sha256 equal the pin, then renamed into place (mode 0644). Anything else is
 * removed and refused. It runs only when the user asks for it; `poc setup` downloads nothing.
 *
 * A file already at the destination is accepted only after the directory check below and through one descriptor
 * (`verifyPinnedFile`): this user's regular file, writable by no one else, hashed from the descriptor, and still the
 * file the path names afterwards. `poc setup` applies the same check to the SRS file it records (`checkSrs`).
 *
 * Staging (so that what was checked is what is put in place):
 * - the destination directory must belong to this user and must not be writable by group or others unless it has
 *   the sticky bit; the destination itself must not be a symbolic link;
 * - the download goes into a private staging directory (`mkdtemp`, mode 0700) inside the destination directory, into
 *   a file opened with `O_CREAT | O_EXCL | O_NOFOLLOW` (mode 0600); bytes are written and hashed through that one
 *   descriptor, which is then synced and given its final mode (`fchmod`);
 * - before the rename the staged path must still be that file (`lstat` of the path against `fstat` of the
 *   descriptor: a regular file with the same device, inode and size), and the file is read back through the
 *   descriptor and hashed again. Both are done: the identity check ties the path that is renamed to the descriptor,
 *   and the second hash (well under a second for 134 MB) covers the bytes that are on disk rather than the bytes
 *   that came off the network.
 * Limit: the check and the rename name the path separately, so a process of the same user (the only one that can
 * enter the 0700 staging directory) that swaps the file in that instant is not stopped.
 */

/** Where `poc fetch-srs` writes by default and where `poc setup` looks when `--srs` is not given. */
export function defaultSrsFile(dataDir: string): string {
  return path.join(dataDir, "srs", "bn254_g1.dat");
}

export interface FetchSrsInput {
  /** Absolute path of the destination file. */
  readonly out: string;
  readonly fetch?: typeof fetch;
  /** The expected size and sha256 (tests inject a small one; the command always uses `SRS_PIN`). */
  readonly pin?: { readonly sha256: string; readonly bytes: number };
  readonly url?: string;
  /** Attempts after the first one, for a network error or a 408/429/5xx answer (the script: `curl --retry 3`). */
  readonly retries?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** One attempt's time limit. */
  readonly timeoutMs?: number;
  /** Tests only: called with the staged file's path after it was written and before it is checked and renamed. */
  readonly beforeRename?: (stagedFile: string) => void;
  /** Tests only: called after a file already at the destination was hashed and before its path is looked at again. */
  readonly afterExistingHashed?: () => void;
  /** Progress lines (the command sends them to stderr). */
  readonly progress: (line: string) => void;
}

export type FetchSrsResult = { readonly ok: true; readonly file: string; readonly alreadyPresent: boolean } | { readonly ok: false; readonly reason: string };

type Attempt = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly retry: boolean };
type Pin = { readonly sha256: string; readonly bytes: number };

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

/** One download through the open descriptor `fd`: every byte written is hashed. */
async function download(fd: number, url: string, pin: Pin, doFetch: typeof fetch, timeoutMs: number, progress: (line: string) => void): Promise<Attempt> {
  let response: Response;
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    response = await doFetch(url, { headers: { range: `bytes=0-${pin.bytes - 1}` }, redirect: "follow", signal });
  } catch {
    return { ok: false, reason: "the download could not be started (network error)", retry: true };
  }
  if (response.status !== 206 && response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: `the server answered HTTP ${response.status}`, retry: response.status === 408 || response.status === 429 || response.status >= 500 };
  }
  if (response.body === null) return { ok: false, reason: "the server sent no body", retry: true };
  const hash = createHash("sha256");
  let received = 0;
  let nextMark = 0;
  const reader = response.body.getReader();
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch {
      return { ok: false, reason: `the download stopped after ${received} of ${pin.bytes} bytes`, retry: true };
    }
    if (chunk.done) break;
    received += chunk.value.byteLength;
    if (received > pin.bytes) {
      // A server that ignored the range would send the whole ceremony file: stop at once.
      await reader.cancel().catch(() => undefined);
      return { ok: false, reason: `the server sent more than the ${pin.bytes} bytes asked for`, retry: false };
    }
    hash.update(chunk.value);
    for (let offset = 0; offset < chunk.value.byteLength; ) offset += writeSync(fd, chunk.value, offset, chunk.value.byteLength - offset);
    if (received >= nextMark) {
      progress(`  ${megabytes(received)} / ${megabytes(pin.bytes)} MiB (${Math.floor((received * 100) / pin.bytes)}%)`);
      nextMark = Math.min(pin.bytes, (Math.floor((received * 10) / pin.bytes) + 1) * Math.ceil(pin.bytes / 10));
    }
  }
  if (received !== pin.bytes) return { ok: false, reason: `downloaded ${received} bytes, expected ${pin.bytes}`, retry: true };
  const got = hash.digest("hex");
  if (got !== pin.sha256) return { ok: false, reason: `sha256 ${got}, expected ${pin.sha256}`, retry: false };
  return { ok: true };
}

/** One attempt: download into a new staged file, check it, rename it to `out`. The staged file's descriptor is closed here. */
async function attemptInto(staged: string, out: string, url: string, pin: Pin, doFetch: typeof fetch, input: FetchSrsInput): Promise<Attempt> {
  const fd = openSync(staged, fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    const downloaded = await download(fd, url, pin, doFetch, input.timeoutMs ?? 30 * 60_000, input.progress);
    if (!downloaded.ok) return downloaded;
    fsyncSync(fd);
    fchmodSync(fd, 0o644);
    input.beforeRename?.(staged);
    // The path that is about to be renamed must still be the file that was written and hashed.
    const held = fstatSync(fd);
    let named;
    try {
      named = lstatSync(staged);
    } catch {
      return { ok: false, reason: "the staged file was removed before it could be put in place", retry: false };
    }
    if (!named.isFile() || !held.isFile() || named.dev !== held.dev || named.ino !== held.ino || held.size !== pin.bytes || held.nlink !== 1) {
      return { ok: false, reason: "the staged file was replaced before it could be put in place", retry: false };
    }
    const onDisk = sha256OfDescriptor(fd);
    if (onDisk !== pin.sha256) return { ok: false, reason: `the staged file's sha256 is ${onDisk}, expected ${pin.sha256}`, retry: false };
    if (lstatSync(out, { throwIfNoEntry: false })?.isSymbolicLink() === true) return { ok: false, reason: "the SRS path is a symbolic link (give the file itself)", retry: false };
    renameSync(staged, out);
    return { ok: true };
  } finally {
    closeSync(fd);
  }
}

export async function fetchSrs(input: FetchSrsInput): Promise<FetchSrsResult> {
  const pin = input.pin ?? SRS_PIN;
  const url = input.url ?? SRS_URL;
  const doFetch = input.fetch ?? fetch;
  const retries = input.retries ?? 3;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const out = input.out;
  if (!path.isAbsolute(out)) return { ok: false, reason: "the SRS path must be absolute" };
  const existing = lstatSync(out, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() === true) return { ok: false, reason: "the SRS path is a symbolic link (give the file itself)" };
  if (existing?.isDirectory() === true) return { ok: false, reason: "the SRS path is a directory" };
  const dir = path.dirname(out);
  try {
    // Never group or world writable, whatever the umask.
    mkdirSync(dir, { recursive: true, mode: 0o755 });
  } catch {
    return { ok: false, reason: "the directory for the SRS file cannot be created" };
  }
  // The directory is judged before anything in it is believed: in a directory others can write to, a file that
  // hashes correctly now can be another file a moment later.
  const trouble = directoryTrouble(dir);
  if (trouble !== undefined) return { ok: false, reason: trouble };
  // A file that is already there: accepted through one descriptor, replaced when it is this user's file with other
  // content, and left alone (with a refusal) when it cannot be trusted whatever its content.
  const already = verifyPinnedFile(out, pin, input.afterExistingHashed);
  if (already.ok) return { ok: true, file: out, alreadyPresent: true };
  if (already.kind === "unsafe") return { ok: false, reason: already.reason };

  let staging: string;
  try {
    staging = mkdtempSync(path.join(dir, ".poc-srs-"));
  } catch {
    return { ok: false, reason: "the staging directory for the SRS file cannot be created" };
  }
  try {
    input.progress(`Downloading the BN254 SRS: the first ${pin.bytes} bytes of ${url}`);
    let last = "";
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) {
        input.progress(`  retrying (${attempt} of ${retries}): ${last}`);
        await sleep(1000 * attempt);
      }
      let result: Attempt;
      try {
        result = await attemptInto(path.join(staging, `attempt-${attempt}.part`), out, url, pin, doFetch, input);
      } catch {
        result = { ok: false, reason: "the SRS file could not be written", retry: false };
      }
      if (result.ok) return { ok: true, file: out, alreadyPresent: false };
      last = result.reason;
      if (!result.retry) break;
    }
    return { ok: false, reason: last };
  } finally {
    // Every path leaves nothing staged behind (after a success the directory is already empty).
    rmSync(staging, { recursive: true, force: true });
  }
}

/** The command: `true` when the verified file is in place. Results go to `print`, progress to `progress`. */
export async function runFetchSrs(out: string, print: (line: string) => void, progress: (line: string) => void, options: Pick<FetchSrsInput, "fetch" | "pin" | "url" | "retries" | "sleep" | "beforeRename" | "afterExistingHashed"> = {}): Promise<boolean> {
  const pin = options.pin ?? SRS_PIN;
  const result = await fetchSrs({ out, progress, ...options });
  if (!result.ok) {
    print(`poc fetch-srs: refused: ${result.reason}. Anything downloaded was removed; a file already at the destination was not changed.`);
    return false;
  }
  print(result.alreadyPresent ? `SRS already present and verified (sha256 ${pin.sha256}): ${result.file}` : `SRS verified (${pin.bytes} bytes, sha256 ${pin.sha256}): ${result.file}`);
  return true;
}

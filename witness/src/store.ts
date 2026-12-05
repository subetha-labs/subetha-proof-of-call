/**
 * The execution store of design 4.7: one record per purchase, published atomically as a single file, and the
 * ciphertext bundles with their digests.
 *
 *   <data>/owner.lock                                      single owner (pid, boot id)
 *   <data>/executions/<sha256(paymentId)>.json             record (temp, fsync, rename, fsync dir)
 *   <data>/bundles/<sha256(paymentId)>.json + .sha256       bundle and its digest
 *
 * A record never holds the final order, the payment header, the owner key, the principal token or any plaintext:
 * only digests, states, times and the reservation ticket.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, chmodSync } from "node:fs";
import path from "node:path";

import { fsHooks, writeAll } from "../../packages/runtime/src/fsutil.js";
import { EXECUTION_FAILURE_STAGES, EXECUTION_STATES, MAX_BUNDLE_BYTES, sha256Hex, type ExecutionFailureStage, type ExecutionState } from "../../packages/protocol/src/witness.js";

export const RECORD_VERSION = "subetha-witness-exec-record-v1";

export interface ExecutionRecord {
  readonly version: typeof RECORD_VERSION;
  readonly paymentId: string;
  readonly state: ExecutionState;
  readonly idempotencyKey: string;
  readonly finalOrderSha256: string;
  readonly orderId: string;
  readonly intentSha256: string;
  /** From `PurchaseFacts.deadlines` at admission; recovery decides `admitted` → `expired` with it (5.3). */
  readonly sessionBy: number;
  /** The capacity ticket held while the record is non-terminal (4.5); absent once terminal. */
  readonly ticket?: string;
  readonly createdAtMs: number;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly failure?: { readonly stage: ExecutionFailureStage; readonly reason: string };
  readonly bundle?: { readonly sha256: string; readonly bytes: number; readonly evictedAtMs?: number };
}

const ID = /^[A-Za-z0-9._-]{1,64}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REASON = /^[A-Za-z0-9_:.-]{1,120}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Strict reading of a stored record; anything else is `undefined` (and recovery reports it, never guesses). */
export function parseRecord(value: unknown): ExecutionRecord | undefined {
  if (!isRecord(value) || value["version"] !== RECORD_VERSION) return undefined;
  const state = value["state"];
  if (typeof state !== "string" || !(EXECUTION_STATES as readonly string[]).includes(state)) return undefined;
  if (typeof value["paymentId"] !== "string" || !ID.test(value["paymentId"])) return undefined;
  if (typeof value["idempotencyKey"] !== "string" || !HEX32.test(value["idempotencyKey"])) return undefined;
  for (const key of ["finalOrderSha256", "orderId", "intentSha256"]) if (typeof value[key] !== "string" || !HEX64.test(value[key] as string)) return undefined;
  if (!time(value["sessionBy"]) || !time(value["createdAtMs"])) return undefined;
  for (const key of ["startedAtMs", "endedAtMs"]) if (value[key] !== undefined && !time(value[key])) return undefined;
  if (value["ticket"] !== undefined && typeof value["ticket"] !== "string") return undefined;
  const failure = value["failure"];
  if (failure !== undefined) {
    if (!isRecord(failure) || typeof failure["stage"] !== "string" || !(EXECUTION_FAILURE_STAGES as readonly string[]).includes(failure["stage"])) return undefined;
    if (typeof failure["reason"] !== "string" || !REASON.test(failure["reason"])) return undefined;
  }
  const bundle = value["bundle"];
  if (bundle !== undefined) {
    if (!isRecord(bundle) || typeof bundle["sha256"] !== "string" || !HEX64.test(bundle["sha256"])) return undefined;
    if (typeof bundle["bytes"] !== "number" || !Number.isSafeInteger(bundle["bytes"]) || bundle["bytes"] < 1 || bundle["bytes"] > MAX_BUNDLE_BYTES) return undefined;
    if (bundle["evictedAtMs"] !== undefined && !time(bundle["evictedAtMs"])) return undefined;
  }
  return value as unknown as ExecutionRecord;
}

export function recordKey(paymentId: string): string {
  return sha256Hex(paymentId);
}

/** Writes `bytes` to `file` durably: `<file>.tmp` (exclusive), fsync, rename, fsync of the directory. 0600. */
function publish(file: string, bytes: Uint8Array): void {
  const temp = `${file}.tmp`;
  rmSync(temp, { force: true });
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeAll(fd, bytes);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  closeSync(fd);
  renameSync(temp, file);
  syncAfterRename(path.dirname(file));
}

/**
 * Thrown when a file was renamed into place but its directory entry could not be made durable: the new content may
 * or may not survive a crash, and it is already visible to readers. Callers must not treat this as "nothing was
 * published"; the gateway stops and leaves the decision to restart recovery (5.3).
 */
export class PublishUncertain extends Error {
  constructor() {
    super("publication durability unknown");
    this.name = "PublishUncertain";
  }
}

function syncAfterRename(dir: string): void {
  try {
    fsHooks.fsyncDir(dir);
  } catch {
    throw new PublishUncertain();
  }
}

export interface OwnerLock {
  readonly pid: number;
  readonly bootId: string;
}

export class ExecutionStore {
  readonly dataDir: string;
  readonly executionsDir: string;
  readonly bundlesDir: string;
  /** Test seam: a crash injected between named steps of a publication (design 4.2 step 12, 4.6). */
  crashAt: ((point: "record_tmp_written" | "bundle_written") => void) | undefined;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.executionsDir = path.join(dataDir, "executions");
    this.bundlesDir = path.join(dataDir, "bundles");
    for (const dir of [dataDir, this.executionsDir, this.bundlesDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }

  // ---- owner lock (4.7) ----------------------------------------------------------------------------------------

  get lockFile(): string {
    return path.join(this.dataDir, "owner.lock");
  }

  /** Exclusive creation. `false` when a lock already exists. */
  tryLock(owner: OwnerLock): boolean {
    let fd: number;
    try {
      fd = openSync(this.lockFile, "wx", 0o600);
    } catch {
      return false;
    }
    try {
      writeAll(fd, Buffer.from(JSON.stringify(owner)));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fsHooks.fsyncDir(this.dataDir);
    return true;
  }

  readLock(): OwnerLock | undefined {
    try {
      const value = JSON.parse(readFileSync(this.lockFile, "utf8")) as unknown;
      if (isRecord(value) && typeof value["pid"] === "number" && Number.isSafeInteger(value["pid"]) && typeof value["bootId"] === "string") return { pid: value["pid"], bootId: value["bootId"] };
    } catch {
      // Unreadable: the caller treats it as a lock it cannot take over.
    }
    return undefined;
  }

  /** Replaces the lock (takeover, 4.7; only after the containment check passed and the named owner is gone). */
  replaceLock(owner: OwnerLock): void {
    publish(this.lockFile, Buffer.from(JSON.stringify(owner)));
  }

  unlock(owner: OwnerLock): void {
    const current = this.readLock();
    if (current !== undefined && current.pid === owner.pid && current.bootId === owner.bootId) rmSync(this.lockFile, { force: true });
  }

  // ---- records -------------------------------------------------------------------------------------------------

  #recordFile(paymentId: string): string {
    return path.join(this.executionsDir, `${recordKey(paymentId)}.json`);
  }

  read(paymentId: string): ExecutionRecord | undefined {
    const file = this.#recordFile(paymentId);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      // Absent only when the read itself answered ENOENT AND the directory can be listed (a vanished directory
      // answers ENOENT too). A permission or I/O error is never "no record": that would reopen the latch.
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw new Error("execution record unreadable");
      try {
        readdirSync(this.executionsDir);
      } catch {
        throw new Error("execution store unreadable");
      }
      return undefined;
    }
    const record = parseRecord(JSON.parse(text) as unknown);
    // A record that exists but does not parse is never treated as absent (that would reopen the latch).
    if (record === undefined || record.paymentId !== paymentId) throw new Error("execution record unreadable");
    return record;
  }

  /** Atomic single-file publication (4.2 step 12 and every later state change). */
  write(record: ExecutionRecord): void {
    const file = this.#recordFile(record.paymentId);
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
    if (this.crashAt !== undefined) {
      // The test seam: write the temp file, then let the injected crash happen before the rename.
      const temp = `${file}.tmp`;
      rmSync(temp, { force: true });
      const fd = openSync(temp, "wx", 0o600);
      writeAll(fd, bytes);
      fsyncSync(fd);
      closeSync(fd);
      this.crashAt("record_tmp_written");
      renameSync(temp, file);
      syncAfterRename(this.executionsDir);
      return;
    }
    publish(file, bytes);
  }

  /** Every published record, and the names of record files that could not be read (reported, never guessed). */
  list(): { readonly records: ExecutionRecord[]; readonly unreadable: string[] } {
    const records: ExecutionRecord[] = [];
    const unreadable: string[] = [];
    for (const name of readdirSync(this.executionsDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      try {
        const record = parseRecord(JSON.parse(readFileSync(path.join(this.executionsDir, name), "utf8")) as unknown);
        if (record === undefined || `${recordKey(record.paymentId)}.json` !== name) unreadable.push(name);
        else records.push(record);
      } catch {
        unreadable.push(name);
      }
    }
    return { records, unreadable };
  }

  /** 5.3 step 2: temp files of unpublished records (admission never reached step 12). */
  removeTemps(): number {
    let removed = 0;
    for (const dir of [this.executionsDir, this.bundlesDir]) {
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".tmp")) {
          rmSync(path.join(dir, name), { force: true });
          removed += 1;
        }
      }
    }
    return removed;
  }

  // ---- bundles -------------------------------------------------------------------------------------------------

  #bundleFile(paymentId: string): string {
    return path.join(this.bundlesDir, `${recordKey(paymentId)}.json`);
  }

  /** Bundle, then its digest file; each published atomically (temp, fsync, rename, fsync dir). */
  writeBundle(paymentId: string, bundle: Uint8Array): string {
    const digest = sha256Hex(bundle);
    publish(this.#bundleFile(paymentId), bundle);
    publish(`${this.#bundleFile(paymentId)}.sha256`, Buffer.from(digest));
    this.crashAt?.("bundle_written");
    return digest;
  }

  /** The stored bundle if it is complete (its sha256 equals the stored digest), else `undefined`. */
  readBundle(paymentId: string): { readonly bytes: Buffer; readonly sha256: string } | undefined {
    const file = this.#bundleFile(paymentId);
    try {
      if (!existsSync(file) || !existsSync(`${file}.sha256`)) return undefined;
      if (statSync(file).size > MAX_BUNDLE_BYTES) return undefined;
      const bytes = readFileSync(file);
      const stated = readFileSync(`${file}.sha256`, "utf8").trim();
      const sha256 = sha256Hex(bytes);
      return sha256 === stated && bytes.length > 0 ? { bytes, sha256 } : undefined;
    } catch {
      return undefined;
    }
  }

  hasBundleFiles(paymentId: string): boolean {
    const file = this.#bundleFile(paymentId);
    return existsSync(file) || existsSync(`${file}.sha256`);
  }

  removeBundle(paymentId: string): void {
    const file = this.#bundleFile(paymentId);
    rmSync(file, { force: true });
    rmSync(`${file}.sha256`, { force: true });
    fsHooks.fsyncDir(this.bundlesDir);
  }
}

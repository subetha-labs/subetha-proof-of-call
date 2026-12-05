/**
 * The registration store of the worker-executor mode (specs/worker-executor-design.md 5.1 step 11): one record per
 * purchase, published atomically as a single file, in a directory of its own.
 *
 *   <data>/grants/<sha256(paymentId)>.json                 record (temp, fsync, rename, fsync dir)
 *
 * A record is what the witness keeps of an execution grant it validated: the grant's bound fields, its digest, the
 * grantee, the payer, the expiry and the time of registration. That the record exists IS the validation result: it
 * is written only after every check of design 5.1 passed. A record never holds the grant's signature, a grantee's
 * signature, an owner key, a principal token, a header value or anything else that could authenticate anyone
 * [WT-10, F-7]: the strict parser has no key for them, and a record that carries one is refused before a byte is
 * written. This module logs nothing.
 *
 * A registration is not the purchase's claim (WG-5) and is never removed or rewritten by this code: an identical
 * grant registered again is a retrieval (the record on disk is returned, nothing is renewed), a different grant for
 * the same purchase is refused (WG-6).
 *
 * Reads fail closed, as `SessionStore.read`: "absent" only when the lookup itself answered `ENOENT` and the
 * directory is a directory that can be listed. Everything else throws and is never "no registration". In addition
 * a record is read only from a regular file (no symbolic link is followed, a FIFO or a directory is refused without
 * blocking) whose size was checked before any byte of it was read, and only while `<data>/grants` is itself a real
 * directory (not a link to one) — checked before every read, successful or not. That check is made by path, at the
 * time of the call: a directory replaced DURING a call (between the check and the open) is out of scope, as is any
 * other party that can rewrite the storage directory while the witness runs.
 *
 * THE DATA DIRECTORY IS THE DURABLY PROVISIONED BOUNDARY. The constructor requires `<data>` to exist already as a
 * directory (`GrantDataDirMissing` otherwise) and never creates it or anything above it: whoever provisions the
 * witness data directory answers for its existence and for the durability of its own entry. `<data>` may be reached
 * through a symbolic link (e.g. `/var/lib/proof-of-call-witness` -> `/mnt/persistent/witness`, as the session and
 * execution stores accept): it is resolved ONCE, at construction, the resolved path must be a real directory, and
 * from then on only the resolved path is used — for `grants`, every read and write, and the directory syncs.
 * `<data>/grants` itself must be a real directory, never a link. A data directory or `grants` replaced while the
 * witness runs is out of scope, as above. Inside it the
 * constructor creates only `grants`, and on EVERY construction it syncs `<data>` (which holds the entry of `grants`)
 * and `grants`, and throws if either fails — so no publication is accepted before the directory it goes into is
 * durable. Otherwise a power failure could lose `grants` after a registration was reported, and a restart would
 * find an empty store and admit a second grant.
 * (Found in the committed code: `ExecutionStore` and `SessionStore` both create the data directory themselves with
 * `mkdirSync(dataDir, { recursive: true })` and sync no directory at construction; `witness/src/main.ts` only reads
 * `WITNESS_DATA_DIR` — "in the unit's ReadWritePaths=" — and constructs `ExecutionStore` with it. So in the service
 * the directory exists before this store is constructed as long as the execution store is constructed first; this
 * store is the stricter one and does not rely on that order for anything but the directory being there.)
 *
 * For the gateway (task WS1):
 *  - `PublishUncertain` from `register` / `write` is FATAL, as for the session store: admission goes off and the
 *    process stops so that the unit restarts into recovery. Answering `503` and continuing to serve is not enough.
 *    The record is visible, so the limits' charge for it STAYS (no `cancelRegistration`).
 *  - Any other throw of `read`, `register` or `list` except `GrantExists` is a fault of the store: never
 *    `grant_not_found` or `grant_not_registered`.
 */
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

import { fsHooks, writeAll } from "../../packages/runtime/src/fsutil.js";
import { GRANT_VIEW_VERSION, grantSha256, grantTextOf, parseExecutionGrant, parseGrantView, type ExecutionGrant } from "../../packages/protocol/src/execution-grant.js";
import { ORDER_ID_PATTERN } from "../../packages/protocol/src/order-id.js";
import { HEX32_PATTERN, isChecksumAddress, SHA256_HEX_PATTERN } from "../../packages/protocol/src/witness.js";
import { PublishUncertain, recordKey } from "./store.js";

export const GRANT_RECORD_VERSION = "subetha-witness-grant-record-v1";

/** The largest record file that is read, in bytes. A record of the longest permitted fields is under 700 bytes. */
export const MAX_GRANT_RECORD_BYTES = 2048;

/** What the witness keeps of one registered grant. Served to the purchase's owner as a grant view, never otherwise. */
export interface GrantRegistration {
  readonly version: typeof GRANT_RECORD_VERSION;
  readonly paymentId: string;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly finalOrderSha256: string;
  /** sha256 of the 7.5 text the witness built with its own origin (`grantSha256(grantTextOf(grant, origin))`). */
  readonly grantSha256: string;
  /** EIP-55: the key a grantee attach must be signed by. */
  readonly grantee: string;
  /** EIP-55: the purchase's recorded payer, whose signature of the grant was verified at registration. */
  readonly payer: string;
  /** The grant's nonce (the call's `idempotencyKey`). */
  readonly nonce: string;
  /** ms since epoch. */
  readonly expiresAtMs: number;
  /** ms since epoch: the clock value the expiry check of the registration was made with. */
  readonly registeredAtMs: number;
}

/** The record's keys, in the order they are written. */
const RECORD_KEYS = ["version", "paymentId", "orderId", "intentSha256", "finalOrderSha256", "grantSha256", "grantee", "payer", "nonce", "expiresAtMs", "registeredAtMs"] as const;
/** Placeholders that only complete the view shape for validation; a record never stores an origin or a recipient. */
const SHAPE_WITNESS = Object.freeze({ origin: "https://witness.invalid", routerRecipient: "0x0000000000000000000000000000000000000000" });
const RECORD_NAME = /^[0-9a-f]{64}\.json$/;

/**
 * Strict reading of a registration: exactly the record's keys — so nothing that is not a permitted field can be
 * stored or read back — and the protocol's own rules for each. The payment id, the grant digest, the grantee and
 * the two times (`registeredAtMs < expiresAtMs <= registeredAtMs + MAX_GRANT_AHEAD_MS`) are checked by the grant
 * view's parser itself, through a projection, so a record that parses can always be served as a view; the other
 * fields by the protocol's patterns. Anything else is `undefined`.
 */
export function parseGrantRegistration(value: unknown): GrantRegistration | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return undefined;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length !== RECORD_KEYS.length || !RECORD_KEYS.every((key) => Object.hasOwn(raw, key))) return undefined;
  if (raw["version"] !== GRANT_RECORD_VERSION) return undefined;
  const view = parseGrantView({
    version: GRANT_VIEW_VERSION,
    paymentId: raw["paymentId"],
    grantSha256: raw["grantSha256"],
    grantee: raw["grantee"],
    expiresAtMs: raw["expiresAtMs"],
    status: "registered",
    registeredAtMs: raw["registeredAtMs"],
    witness: SHAPE_WITNESS,
  });
  if (!view.ok) return undefined;
  const orderId = raw["orderId"];
  const intentSha256 = raw["intentSha256"];
  const finalOrderSha256 = raw["finalOrderSha256"];
  const payer = raw["payer"];
  const nonce = raw["nonce"];
  if (typeof orderId !== "string" || !ORDER_ID_PATTERN.test(orderId)) return undefined;
  if (typeof intentSha256 !== "string" || !SHA256_HEX_PATTERN.test(intentSha256)) return undefined;
  if (typeof finalOrderSha256 !== "string" || !SHA256_HEX_PATTERN.test(finalOrderSha256)) return undefined;
  if (!isChecksumAddress(payer)) return undefined;
  if (typeof nonce !== "string" || !HEX32_PATTERN.test(nonce)) return undefined;
  return {
    version: GRANT_RECORD_VERSION,
    paymentId: view.value.paymentId,
    orderId,
    intentSha256,
    finalOrderSha256,
    grantSha256: view.value.grantSha256,
    grantee: view.value.grantee,
    payer,
    nonce,
    expiresAtMs: view.value.expiresAtMs,
    registeredAtMs: view.value.registeredAtMs,
  };
}

/**
 * The record of a grant the caller has validated (design 5.1 steps 5 to 10). The digest is the protocol's, over the
 * 7.5 text built with the witness's OWN origin; the grant's signature is dropped here and reaches no record. Throws
 * when the grant or the result is not well formed (for example an expiry not after `registeredAtMs`, or more than
 * `MAX_GRANT_AHEAD_MS` after it).
 */
export function grantRegistrationOf(grant: ExecutionGrant, validated: { readonly witnessOrigin: string; readonly payer: string; readonly registeredAtMs: number }): GrantRegistration {
  const parsed = parseExecutionGrant(grant);
  if (!parsed.ok) throw new Error("grant registration invalid");
  const g = parsed.value;
  const record = parseGrantRegistration({
    version: GRANT_RECORD_VERSION,
    paymentId: g.paymentId,
    orderId: g.orderId,
    intentSha256: g.intentSha256,
    finalOrderSha256: g.finalOrderSha256,
    grantSha256: grantSha256(grantTextOf(g, validated.witnessOrigin)),
    grantee: g.grantee,
    payer: validated.payer,
    nonce: g.nonce,
    expiresAtMs: g.expiresAtMs,
    registeredAtMs: validated.registeredAtMs,
  });
  if (record === undefined) throw new Error("grant registration invalid");
  return record;
}

/** Thrown by a creation for a purchase that already has a DIFFERENT registered grant (`409 grant_exists`, WG-6). */
export class GrantExists extends Error {
  /** The registration on record, for the view the refusal carries. */
  readonly existing: GrantRegistration;
  constructor(existing: GrantRegistration) {
    super("another grant is registered for the purchase");
    this.name = "GrantExists";
    this.existing = existing;
  }
}

/** Thrown by the constructor when the data directory is not there as a real directory: it is never created here. */
export class GrantDataDirMissing extends Error {
  constructor() {
    super("grant store data directory missing");
    this.name = "GrantDataDirMissing";
  }
}

/** The exact bytes of a record file: the keys in the record's order, one line. */
function serialize(record: GrantRegistration): Buffer {
  const ordered: Record<string, unknown> = {};
  for (const key of RECORD_KEYS) ordered[key] = record[key];
  return Buffer.from(`${JSON.stringify(ordered)}\n`, "utf8");
}

/**
 * The bytes of a record file, or `undefined` when opening it answered `ENOENT`. Throws for everything else: a
 * symbolic link (never followed), anything that is not a regular file (opened without blocking, so a FIFO cannot
 * hold the reader), an empty file, a file larger than the bound — decided from its size BEFORE reading — or one
 * that grew past it, and any I/O or permission error.
 */
function readRecordBytes(file: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    throw new Error("grant record unreadable");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_GRANT_RECORD_BYTES) throw new Error("grant record unreadable");
    const buffer = Buffer.alloc(MAX_GRANT_RECORD_BYTES + 1);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read <= 0) break;
      total += read;
    }
    if (total < 1 || total > MAX_GRANT_RECORD_BYTES) throw new Error("grant record unreadable");
    return buffer.subarray(0, total);
  } catch {
    throw new Error("grant record unreadable");
  } finally {
    closeSync(fd);
  }
}

/**
 * The record in `bytes`, or `undefined`: valid UTF-8, JSON, the strict parser, and byte for byte the store's own
 * serialization of what was parsed (so a duplicated key, another key order or added whitespace is not a record).
 */
function decodeRecord(bytes: Buffer): GrantRegistration | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const record = parseGrantRegistration(JSON.parse(text) as unknown);
    return record !== undefined && serialize(record).equals(bytes) ? record : undefined;
  } catch {
    return undefined;
  }
}

export class GrantStore {
  readonly grantsDir: string;
  /**
   * Test seam: called between the named steps of a publication. `record_tmp_written`: the temp file is complete and
   * synced, the rename has not happened; `record_renamed`: the rename happened, the directory is not synced yet.
   */
  crashAt: ((point: "record_tmp_written" | "record_renamed", record: GrantRegistration) => void) | undefined;

  constructor(dataDir: string) {
    // The boundary: the data directory is provisioned by someone else and is never created here. It may be reached
    // through a symbolic link; it is resolved ONCE, here, and only the resolved path is used from now on.
    let resolvedDataDir: string;
    try {
      resolvedDataDir = realpathSync(dataDir);
    } catch {
      // ENOENT (missing, a missing intermediate, a dangling link) and every other failure: nothing is created.
      throw new GrantDataDirMissing();
    }
    let provisioned = false;
    try {
      provisioned = lstatSync(resolvedDataDir).isDirectory();
    } catch {
      provisioned = false;
    }
    if (!provisioned) throw new GrantDataDirMissing();
    this.grantsDir = path.join(resolvedDataDir, "grants");
    try {
      mkdirSync(this.grantsDir, { mode: 0o700 });
    } catch (error) {
      // Already there is the ordinary case; what it is, is checked next.
      if ((error as NodeJS.ErrnoException | null)?.code !== "EEXIST") throw new Error("grant store unreadable");
    }
    this.#requireDirectory();
    chmodSync(this.grantsDir, 0o700);
    try {
      // On EVERY construction — an earlier start may have created `grants` and stopped, or failed, before this
      // point: first the data directory, which holds the entry of `grants`, then `grants` itself.
      fsHooks.fsyncDir(resolvedDataDir);
      fsHooks.fsyncDir(this.grantsDir);
    } catch {
      throw new Error("grant store not durable");
    }
  }

  /** The grants directory is itself a directory, not a link to one. */
  #requireDirectory(): void {
    let real = false;
    try {
      real = lstatSync(this.grantsDir).isDirectory();
    } catch {
      real = false;
    }
    if (!real) throw new Error("grant store unreadable");
  }

  #file(paymentId: string): string {
    return path.join(this.grantsDir, `${recordKey(paymentId)}.json`);
  }

  /**
   * The purchase's registration, or `undefined` when it is certain that no record file exists: opening it answered
   * `ENOENT` AND the grants directory is a real directory that can be listed. Everything else throws and is never
   * treated as absent (that would turn an unreadable registration into "no registration", and let a second grant
   * in): a permission or I/O error, a missing or replaced directory, a link, a non-regular or oversized file, a
   * file that does not parse, a record of another purchase.
   */
  read(paymentId: string): GrantRegistration | undefined {
    if (typeof paymentId !== "string") throw new Error("grant record unreadable");
    // Before any read, successful or not: `O_NOFOLLOW` guards the file's own name only, not a linked directory.
    this.#requireDirectory();
    const bytes = readRecordBytes(this.#file(paymentId));
    if (bytes === undefined) {
      // `ENOENT` is also what a vanished directory answers; listing it proves the lookup itself worked.
      this.#requireDirectory();
      try {
        readdirSync(this.grantsDir);
      } catch {
        throw new Error("grant store unreadable");
      }
      return undefined;
    }
    const record = decodeRecord(bytes);
    if (record === undefined || record.paymentId !== paymentId) throw new Error("grant record unreadable");
    return record;
  }

  /**
   * Creation or retrieval, in one synchronous step (design 5.1 steps 4 and 11; the caller holds the purchase's mutex).
   *
   *  - No record for the purchase: the record is published — `<file>.tmp` (exclusive), complete write, fsync,
   *    rename, fsync of the directory — and `{ created: true }` is answered. A failure before the rename removes
   *    the temp file and rethrows: nothing was published. A failure of the directory fsync after the rename throws
   *    `PublishUncertain`: the record is visible and may or may not survive a crash (fatal for the caller).
   *  - A record with the same `grantSha256`: `{ created: false }` with the record ON DISK. Nothing is written, so
   *    nothing is renewed: not `registeredAtMs`, not the expiry. The digest covers every bound field, so a record
   *    that agrees on the digest and differs in a bound field or in the payer is a caller's error and throws.
   *  - A record with another `grantSha256`: throws `GrantExists` with the record on disk. Nothing is written.
   *  - A record that cannot be read: throws (see `read`). Nothing is written.
   *
   * A record that does not pass the store's own parser — any key it does not know included — is refused first.
   */
  register(input: GrantRegistration): { readonly created: boolean; readonly record: GrantRegistration } {
    const record = parseGrantRegistration(input);
    if (record === undefined) throw new Error("grant registration invalid");
    const existing = this.read(record.paymentId);
    if (existing !== undefined) {
      if (existing.grantSha256 !== record.grantSha256) throw new GrantExists(existing);
      for (const key of RECORD_KEYS) {
        if (key !== "registeredAtMs" && existing[key] !== record[key]) throw new Error("grant registration inconsistent");
      }
      return { created: false, record: existing };
    }
    const file = this.#file(record.paymentId);
    const temp = `${file}.tmp`;
    const bytes = serialize(record);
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
    try {
      this.crashAt?.("record_tmp_written", record);
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    try {
      this.crashAt?.("record_renamed", record);
      fsHooks.fsyncDir(this.grantsDir);
    } catch {
      throw new PublishUncertain();
    }
    return { created: true, record };
  }

  /** `register` without its answer: never overwrites, never renews; throws as `register` does. */
  write(r: GrantRegistration): void {
    this.register(r);
  }

  /**
   * Every published record, by file name, and the names of record files that could not be read as their own
   * purchase's record (reported, never guessed, never removed). Throws when the directory cannot be listed.
   */
  list(): { records: GrantRegistration[]; unreadable: string[] } {
    this.#requireDirectory();
    const records: GrantRegistration[] = [];
    const unreadable: string[] = [];
    for (const name of readdirSync(this.grantsDir).sort()) {
      if (!RECORD_NAME.test(name)) continue;
      let record: GrantRegistration | undefined;
      try {
        const bytes = readRecordBytes(path.join(this.grantsDir, name));
        record = bytes === undefined ? undefined : decodeRecord(bytes);
      } catch {
        record = undefined;
      }
      if (record === undefined || `${recordKey(record.paymentId)}.json` !== name) unreadable.push(name);
      else records.push(record);
    }
    return { records, unreadable };
  }

  /** Temp files of publications that never reached their rename (restart recovery; nothing they held was published). */
  removeTemps(): number {
    this.#requireDirectory();
    let removed = 0;
    for (const name of readdirSync(this.grantsDir)) {
      if (name.endsWith(".tmp")) {
        rmSync(path.join(this.grantsDir, name), { force: true });
        removed += 1;
      }
    }
    return removed;
  }
}

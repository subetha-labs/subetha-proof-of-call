/**
 * The session store of the Verifier front (specs/requester-executor-design.md 4.3): one record per purchase, published
 * atomically as a single file, in a directory of its own.
 *
 *   <data>/sessions/<sha256(paymentId)>.json               record (temp, fsync, rename, fsync dir)
 *
 * The record IS the purchase's claim (design 4.2 step 12a): it is written before anything connects to the Verifier and
 * is never removed by this code (O-3: never evicted while a session is open, kept at least as long as tombstones).
 *
 * A record holds ids, digests, states, times, byte counts and fixed reasons only (F-7): never a credential, a
 * signature, a header value, the Verifier's address or a payload byte.
 */
import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

import { fsHooks, writeAll } from "../../packages/runtime/src/fsutil.js";
import { parseVerifierSessionView, SESSION_VIEW_VERSION, type SessionEndReason, type VerifierSessionState, type VerifierSessionView } from "../../packages/protocol/src/verifier-session.js";
import { PublishUncertain, recordKey } from "./store.js";

export const SESSION_RECORD_VERSION = "subetha-witness-session-record-v1";

/** What the witness keeps of one Verifier session. Served to its owner as a `VerifierSessionView` (never exchanged otherwise). */
export interface SessionRecord {
  readonly version: typeof SESSION_RECORD_VERSION;
  readonly paymentId: string;
  /** The session nonce of the request that took the claim (the call's `idempotencyKey`). */
  readonly nonce: string;
  readonly finalOrderSha256: string;
  readonly state: VerifierSessionState;
  readonly createdAtMs: number;
  readonly attachedAtMs?: number;
  readonly endedAtMs?: number;
  readonly bytes?: { readonly toVerifier: number; readonly fromVerifier: number };
  readonly end?: { readonly reason: SessionEndReason };
}

const RECORD_KEYS: readonly string[] = ["version", "paymentId", "nonce", "finalOrderSha256", "state", "createdAtMs", "attachedAtMs", "endedAtMs", "bytes", "end"];
/** Placeholders that only complete the view shape for validation; a record never stores an origin or a recipient. */
const SHAPE_WITNESS = Object.freeze({ origin: "https://witness.invalid", routerRecipient: "0x0000000000000000000000000000000000000000" });

/** The view of a record under the given witness identity (design 3.3). Pure; the result is not validated here. */
export function sessionViewOf(record: SessionRecord, witness: { readonly origin: string; readonly routerRecipient: string }): VerifierSessionView {
  return {
    version: SESSION_VIEW_VERSION,
    paymentId: record.paymentId,
    nonce: record.nonce,
    finalOrderSha256: record.finalOrderSha256,
    state: record.state,
    createdAtMs: record.createdAtMs,
    ...(record.attachedAtMs === undefined ? {} : { attachedAtMs: record.attachedAtMs }),
    ...(record.endedAtMs === undefined ? {} : { endedAtMs: record.endedAtMs }),
    ...(record.bytes === undefined ? {} : { bytes: { toVerifier: record.bytes.toVerifier, fromVerifier: record.bytes.fromVerifier } }),
    ...(record.end === undefined ? {} : { end: { reason: record.end.reason } }),
    witness: { origin: witness.origin, routerRecipient: witness.routerRecipient },
  };
}

/**
 * Strict reading of a stored record: exactly the record's keys, and every rule of the protocol's view parser (ids,
 * digests, monotonic times, the state / reason / timestamp / byte combinations of design 3.5) — the rules are the
 * protocol's, not restated here. Anything else is `undefined` (and recovery reports it, never guesses).
 */
export function parseSessionRecord(value: unknown): SessionRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw["version"] !== SESSION_RECORD_VERSION) return undefined;
  if (!Object.keys(raw).every((key) => RECORD_KEYS.includes(key))) return undefined;
  const { version: _version, ...rest } = raw;
  const parsed = parseVerifierSessionView({ ...rest, version: SESSION_VIEW_VERSION, witness: SHAPE_WITNESS });
  if (!parsed.ok) return undefined;
  const view = parsed.value;
  return {
    version: SESSION_RECORD_VERSION,
    paymentId: view.paymentId,
    nonce: view.nonce,
    finalOrderSha256: view.finalOrderSha256,
    state: view.state,
    createdAtMs: view.createdAtMs,
    ...(view.attachedAtMs === undefined ? {} : { attachedAtMs: view.attachedAtMs }),
    ...(view.endedAtMs === undefined ? {} : { endedAtMs: view.endedAtMs }),
    ...(view.bytes === undefined ? {} : { bytes: view.bytes }),
    ...(view.end === undefined ? {} : { end: view.end }),
  };
}

export class SessionStore {
  readonly sessionsDir: string;
  /**
   * Test seam: called between the named steps of a publication (design 4.3's failure table). `record_tmp_written`:
   * the temp file is complete and synced, the rename has not happened; `record_renamed`: the rename happened, the
   * directory is not synced yet.
   */
  crashAt: ((point: "record_tmp_written" | "record_renamed", record: SessionRecord) => void) | undefined;

  constructor(dataDir: string) {
    this.sessionsDir = path.join(dataDir, "sessions");
    for (const dir of [dataDir, this.sessionsDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
    }
  }

  #file(paymentId: string): string {
    return path.join(this.sessionsDir, `${recordKey(paymentId)}.json`);
  }

  /**
   * The purchase's record, or `undefined` when it is certain that no record file exists: the read itself answered
   * `ENOENT` AND the sessions directory is there and can be listed. Everything else throws and is never treated as
   * absent (that would turn an unreadable claim into "no claim"): a permission or I/O error on the file or on the
   * directory, a missing directory, a file that does not parse.
   */
  read(paymentId: string): SessionRecord | undefined {
    const file = this.#file(paymentId);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw new Error("session record unreadable");
      try {
        // `ENOENT` is also what a vanished directory answers; listing it proves the lookup itself worked.
        readdirSync(this.sessionsDir);
      } catch {
        throw new Error("session store unreadable");
      }
      return undefined;
    }
    let record: SessionRecord | undefined;
    try {
      record = parseSessionRecord(JSON.parse(text) as unknown);
    } catch {
      record = undefined;
    }
    if (record === undefined || record.paymentId !== paymentId) throw new Error("session record unreadable");
    return record;
  }

  /**
   * Atomic single-file publication: `<file>.tmp` (exclusive), complete write, fsync, rename, fsync of the directory.
   * A failure before the rename removes the temp file and rethrows: nothing was published. A failure of the directory
   * fsync after the rename throws `PublishUncertain`: the record is visible and may or may not survive a crash. A
   * record that does not pass the store's own parser is refused before anything is written.
   */
  write(record: SessionRecord): void {
    if (parseSessionRecord(record) === undefined) throw new Error("session record invalid");
    const file = this.#file(record.paymentId);
    const temp = `${file}.tmp`;
    const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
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
      fsHooks.fsyncDir(this.sessionsDir);
    } catch {
      throw new PublishUncertain();
    }
  }

  /** Every published record, and the names of record files that could not be read (reported, never guessed). */
  list(): { records: SessionRecord[]; unreadable: string[] } {
    const records: SessionRecord[] = [];
    const unreadable: string[] = [];
    for (const name of readdirSync(this.sessionsDir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      try {
        const record = parseSessionRecord(JSON.parse(readFileSync(path.join(this.sessionsDir, name), "utf8")) as unknown);
        if (record === undefined || `${recordKey(record.paymentId)}.json` !== name) unreadable.push(name);
        else records.push(record);
      } catch {
        unreadable.push(name);
      }
    }
    return { records, unreadable };
  }

  /** Temp files of publications that never reached their rename (restart recovery; nothing they held was published). */
  removeTemps(): number {
    let removed = 0;
    for (const name of readdirSync(this.sessionsDir)) {
      if (name.endsWith(".tmp")) {
        rmSync(path.join(this.sessionsDir, name), { force: true });
        removed += 1;
      }
    }
    return removed;
  }
}

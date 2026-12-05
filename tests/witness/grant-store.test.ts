/**
 * The registration store of the worker-executor mode (task WS0): the storage part of WET-4 — RT-29's cases on this
 * store — with injected write failures (`fsHooks`, the store's publication seam) in this process and with REAL
 * KILLS (SIGKILL) of a process stopped at each step of a publication; WG-6 (an identical grant is a retrieval that
 * renews nothing, a different grant is refused); WT-10 (no signature and no credential in a record).
 *
 * No sleeps: every wait is the exit of a child process.
 */
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { GRANT_VERSION, grantSha256, grantTextOf, MAX_GRANT_AHEAD_MS, type ExecutionGrant } from "../../packages/protocol/src/execution-grant.js";
import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { toChecksumAddress } from "../../packages/protocol/src/witness.js";
import { GRANT_RECORD_VERSION, GrantDataDirMissing, GrantExists, grantRegistrationOf, GrantStore, MAX_GRANT_RECORD_BYTES, parseGrantRegistration, type GrantRegistration } from "../../witness/src/grant-store.js";
import { PublishUncertain, recordKey } from "../../witness/src/store.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ORIGIN = "https://witness.example";
const PAYER = toChecksumAddress(`0x${"1a".repeat(20)}`);
const GRANTEE = toChecksumAddress(`0x${"2b".repeat(20)}`);
const OTHER_GRANTEE = toChecksumAddress(`0x${"3c".repeat(20)}`);
/** Shape-valid only (r > 0, low s, v = 27): nothing here recovers a signer. */
const SIGNATURE = `0x${"11".repeat(32)}${"12".repeat(32)}1b`;
const T0 = 1_800_000_000_000;

const originalFsyncDir = fsHooks.fsyncDir;
const originalWrite = fsHooks.write;
const dirs: string[] = [];
afterEach(() => {
  fsHooks.fsyncDir = originalFsyncDir;
  fsHooks.write = originalWrite;
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(path.join(dir, "grants"), 0o700);
    } catch {
      // Not there, or not a directory: nothing to restore.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fresh data directory, by its resolved path (the store resolves its data directory; on macOS `/var` is a link). */
function dataDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "grant-store-")));
  dirs.push(dir);
  return dir;
}

function grant(paymentId = "pay_1", over: Partial<ExecutionGrant> = {}): ExecutionGrant {
  return {
    version: GRANT_VERSION,
    paymentId,
    orderId: `${"0".repeat(32)}${"a".repeat(32)}`,
    intentSha256: "b".repeat(64),
    finalOrderSha256: "c".repeat(64),
    grantee: GRANTEE,
    nonce: "d".repeat(32),
    expiresAtMs: T0 + 60_000,
    payerSignature: SIGNATURE,
    ...over,
  };
}

function registration(paymentId = "pay_1", over: Partial<ExecutionGrant> = {}, registeredAtMs = T0): GrantRegistration {
  return grantRegistrationOf(grant(paymentId, over), { witnessOrigin: ORIGIN, payer: PAYER, registeredAtMs });
}

function fileOf(store: GrantStore, paymentId: string): string {
  return path.join(store.grantsDir, `${recordKey(paymentId)}.json`);
}

/** What is in the grants directory, by name. */
function names(store: GrantStore): string[] {
  return readdirSync(store.grantsDir).sort();
}

const ordinaryUser = typeof process.getuid === "function" && process.getuid() !== 0;

describe("the registration record [WG-6, WT-10]", () => {
  it("is published under sha256(paymentId), private, and read back exactly", () => {
    const dir = dataDir();
    const store = new GrantStore(dir);
    const record = registration();
    expect(store.read("pay_1")).toBeUndefined();
    expect(store.register(record)).toEqual({ created: true, record });
    expect(store.read("pay_1")).toEqual(record);
    expect(names(store)).toEqual([`${recordKey("pay_1")}.json`]);
    expect(store.grantsDir).toBe(path.join(dir, "grants"));
    expect(statSync(fileOf(store, "pay_1")).mode & 0o777).toBe(0o600);
    expect(statSync(store.grantsDir).mode & 0o777).toBe(0o700);
    expect(store.read("pay_2")).toBeUndefined();
    // `write` is the same publication, without the answer.
    store.write(registration("pay_2"));
    expect(store.read("pay_2")).toEqual(registration("pay_2"));
  });

  it("holds the grant's bound fields, its digest, the grantee, the payer and the two times — and nothing else", () => {
    const store = new GrantStore(dataDir());
    const g = grant();
    const record = registration();
    expect(record).toEqual({
      version: GRANT_RECORD_VERSION,
      paymentId: g.paymentId,
      orderId: g.orderId,
      intentSha256: g.intentSha256,
      finalOrderSha256: g.finalOrderSha256,
      grantSha256: grantSha256(grantTextOf(g, ORIGIN)),
      grantee: GRANTEE,
      payer: PAYER,
      nonce: g.nonce,
      expiresAtMs: g.expiresAtMs,
      registeredAtMs: T0,
    });
    store.write(record);
    const text = readFileSync(fileOf(store, "pay_1"), "utf8");
    expect(Object.keys(JSON.parse(text) as object)).toEqual(["version", "paymentId", "orderId", "intentSha256", "finalOrderSha256", "grantSha256", "grantee", "payer", "nonce", "expiresAtMs", "registeredAtMs"]);
    expect(text).not.toContain(SIGNATURE);
    expect(text).not.toContain(SIGNATURE.slice(2));
    expect(text.toLowerCase()).not.toMatch(/signature|ownerkey|owner-key|authorization|bearer|principal|token/);
    // The digest is of the witness's own origin: the same grant at another origin is another registration.
    expect(grantRegistrationOf(g, { witnessOrigin: "https://other.example", payer: PAYER, registeredAtMs: T0 }).grantSha256).not.toBe(record.grantSha256);
  });

  it("refuses a record that carries anything else — a signature, a credential — before a byte is written", () => {
    const store = new GrantStore(dataDir());
    const record = registration();
    for (const extra of [{ payerSignature: SIGNATURE }, { granteeSignature: SIGNATURE }, { ownerKey: "k".repeat(32) }, { authorization: "Bearer x" }, { principal: "p" }, { validation: "ok" }]) {
      const tainted = { ...record, ...extra } as unknown as GrantRegistration;
      expect(parseGrantRegistration(tainted)).toBeUndefined();
      expect(() => store.register(tainted)).toThrow("grant registration invalid");
      expect(() => store.write(tainted)).toThrow("grant registration invalid");
    }
    expect(names(store)).toEqual([]);
    expect(store.read("pay_1")).toBeUndefined();
  });

  it("refuses every malformed field, and times a view could not carry", () => {
    const store = new GrantStore(dataDir());
    const record = registration();
    const bad: Record<string, unknown>[] = [
      { version: "subetha-witness-grant-record-v2" },
      { paymentId: ".hidden" },
      { paymentId: "a/b" },
      { paymentId: "" },
      { orderId: "a".repeat(64) },
      { intentSha256: "B".repeat(64) },
      { finalOrderSha256: "c".repeat(63) },
      { grantSha256: "x".repeat(64) },
      { grantee: GRANTEE.toLowerCase() },
      { payer: PAYER.toLowerCase() },
      { payer: "sponsored:https://x.example" },
      { nonce: "d".repeat(31) },
      { expiresAtMs: String(T0 + 60_000) },
      { expiresAtMs: T0 + 0.5 },
      { registeredAtMs: 0 },
      // Registered at or after the expiry; an expiry more than 120 s after the registration.
      { registeredAtMs: record.expiresAtMs },
      { registeredAtMs: record.expiresAtMs + 1 },
      { registeredAtMs: record.expiresAtMs - MAX_GRANT_AHEAD_MS - 1 },
    ];
    for (const change of bad) {
      const candidate = { ...record, ...change };
      expect(parseGrantRegistration(candidate), JSON.stringify(change)).toBeUndefined();
      expect(() => store.register(candidate as unknown as GrantRegistration)).toThrow("grant registration invalid");
    }
    for (const key of Object.keys(record)) {
      const { [key]: _dropped, ...rest } = record as unknown as Record<string, unknown>;
      expect(parseGrantRegistration(rest), key).toBeUndefined();
    }
    for (const value of [undefined, null, "x", 1, [], [record], new Map()]) expect(parseGrantRegistration(value)).toBeUndefined();
    // The edges that ARE valid.
    expect(parseGrantRegistration({ ...record, registeredAtMs: record.expiresAtMs - 1 })).toBeDefined();
    expect(parseGrantRegistration({ ...record, registeredAtMs: record.expiresAtMs - MAX_GRANT_AHEAD_MS })).toBeDefined();
    expect(names(store)).toEqual([]);
    expect(() => grantRegistrationOf(grant("pay_1", { expiresAtMs: T0 }), { witnessOrigin: ORIGIN, payer: PAYER, registeredAtMs: T0 })).toThrow("grant registration invalid");
    expect(() => grantRegistrationOf({ ...grant(), scope: "all" } as unknown as ExecutionGrant, { witnessOrigin: ORIGIN, payer: PAYER, registeredAtMs: T0 })).toThrow("grant registration invalid");
  });

  it("an identical grant registered again is a retrieval: the record on disk, nothing written, nothing renewed", () => {
    const store = new GrantStore(dataDir());
    const first = registration();
    store.register(first);
    const file = fileOf(store, "pay_1");
    const before = { bytes: readFileSync(file), stat: statSync(file) };
    let dirSyncs = 0;
    let writes = 0;
    fsHooks.fsyncDir = (dir) => {
      dirSyncs += 1;
      originalFsyncDir(dir);
    };
    fsHooks.write = (fd, bytes, offset, length) => {
      writes += 1;
      return originalWrite(fd, bytes, offset, length);
    };
    // The same grant, presented 30 s later and 1 ms before its expiry: the caller's new clock value is not stored.
    for (const at of [T0 + 30_000, T0 + 59_999]) {
      const again = store.register(registration("pay_1", {}, at));
      expect(again).toEqual({ created: false, record: first });
      expect(again.record.registeredAtMs).toBe(T0);
    }
    store.write(registration("pay_1", {}, T0 + 1));
    expect({ dirSyncs, writes }).toEqual({ dirSyncs: 0, writes: 0 });
    const after = statSync(file);
    expect(readFileSync(file).equals(before.bytes)).toBe(true);
    expect([after.ino, after.mtimeMs, after.ctimeMs]).toEqual([before.stat.ino, before.stat.mtimeMs, before.stat.ctimeMs]);
    expect(names(store)).toEqual([path.basename(file)]);
    expect(store.read("pay_1")).toEqual(first);
  });

  it("a different grant for the same purchase is refused with the registration on record; nothing is written", () => {
    const store = new GrantStore(dataDir());
    const first = registration();
    store.register(first);
    const file = fileOf(store, "pay_1");
    const before = readFileSync(file);
    const others = [registration("pay_1", { grantee: OTHER_GRANTEE }), registration("pay_1", { nonce: "e".repeat(32) }), registration("pay_1", { expiresAtMs: T0 + 90_000 }), registration("pay_1", { finalOrderSha256: "f".repeat(64) })];
    for (const other of others) {
      expect(other.grantSha256).not.toBe(first.grantSha256);
      let thrown: unknown;
      try {
        store.register(other);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(GrantExists);
      expect((thrown as GrantExists).existing).toEqual(first);
      expect(() => store.write(other)).toThrow(GrantExists);
    }
    // The same digest with another bound field or another payer is not "the identical grant": refused, not merged.
    expect(() => store.register({ ...first, grantee: OTHER_GRANTEE })).toThrow("grant registration inconsistent");
    expect(() => store.register({ ...first, payer: GRANTEE })).toThrow("grant registration inconsistent");
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(names(store)).toEqual([path.basename(file)]);
    expect(store.read("pay_1")).toEqual(first);
  });
});

describe("reads fail closed: an unreadable or foreign file is never 'no registration' [WET-4 storage, RT-29]", () => {
  /** Plants `plant` at the record's path, then: read throws, a registration is refused, the entry is untouched, list reports it. */
  function expectUnreadable(label: string, plant: (file: string, store: GrantStore) => void, listed = true): void {
    const store = new GrantStore(dataDir());
    const file = fileOf(store, "pay_1");
    plant(file, store);
    const before = names(store);
    expect(() => store.read("pay_1"), label).toThrow("grant record unreadable");
    expect(() => store.register(registration()), label).toThrow("grant record unreadable");
    expect(() => store.register(registration("pay_1", { grantee: OTHER_GRANTEE })), label).toThrow("grant record unreadable");
    expect(names(store), label).toEqual(before);
    if (listed) expect(store.list(), label).toEqual({ records: [], unreadable: [path.basename(file)] });
    // Another purchase is not affected.
    expect(store.read("pay_2"), label).toBeUndefined();
  }
  const valid = (paymentId = "pay_1"): string => `${JSON.stringify(registration(paymentId))}\n`;

  it("a file that is not the purchase's own record, in every way it can be wrong", () => {
    expectUnreadable("empty", (file) => writeFileSync(file, ""));
    expectUnreadable("not json", (file) => writeFileSync(file, "{"));
    expectUnreadable("truncated", (file) => writeFileSync(file, valid().slice(0, 200)));
    expectUnreadable("not utf-8", (file) => writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(valid())])));
    expectUnreadable("another version", (file) => writeFileSync(file, valid().replace("grant-record-v1", "grant-record-v9")));
    expectUnreadable("a record of another purchase", (file) => writeFileSync(file, valid("pay_2")));
    expectUnreadable("a planted signature", (file) => writeFileSync(file, `${JSON.stringify({ ...registration(), payerSignature: SIGNATURE })}\n`));
    expectUnreadable("a duplicated key", (file) => writeFileSync(file, valid().replace('"grantee":', `"grantee":"${OTHER_GRANTEE}","grantee":`)));
    expectUnreadable("another key order", (file) => {
      const { version, ...rest } = registration();
      writeFileSync(file, `${JSON.stringify({ ...rest, version })}\n`);
    });
    expectUnreadable("added whitespace", (file) => writeFileSync(file, `${JSON.stringify(registration(), null, 1)}\n`));
    expectUnreadable("no final newline", (file) => writeFileSync(file, valid().trimEnd()));
    expectUnreadable("a session record", (file) => writeFileSync(file, `${JSON.stringify({ version: "subetha-witness-session-record-v1", paymentId: "pay_1", nonce: "d".repeat(32), finalOrderSha256: "c".repeat(64), state: "attaching", createdAtMs: T0 })}\n`));
  });

  it("the size is checked before anything is read: one byte over the bound, and a 1 GiB sparse file", () => {
    expectUnreadable("one byte over", (file) => writeFileSync(file, valid() + " ".repeat(MAX_GRANT_RECORD_BYTES + 1 - valid().length)));
    expectUnreadable("sparse 1 GiB", (file) => {
      writeFileSync(file, valid());
      truncateSync(file, 1024 * 1024 * 1024);
    });
  });

  it("only a regular file: a symbolic link to a valid record is not followed; a directory and a FIFO are refused without blocking", () => {
    expectUnreadable("symlink to a valid record", (file, store) => {
      const target = path.join(path.dirname(store.grantsDir), "elsewhere.json");
      writeFileSync(target, valid());
      symlinkSync(target, file);
    });
    expectUnreadable("dangling symlink", (file, store) => symlinkSync(path.join(store.grantsDir, "nothing-here"), file));
    expectUnreadable("directory", (file) => mkdirSync(file));
    expectUnreadable("fifo", (file) => execFileSync("mkfifo", [file]));
  });

  it("a record that cannot be opened (permission) is not absent", () => {
    if (!ordinaryUser) return; // Root is not stopped by permissions; the other cases do not depend on them.
    expectUnreadable("mode 000", (file) => {
      writeFileSync(file, valid());
      chmodSync(file, 0o000);
    });
  });

  it("absent only on ENOENT with the directory listable: a vanished, replaced or unlistable directory throws", () => {
    const dir = dataDir();
    const store = new GrantStore(dir);
    store.register(registration());
    const moved = path.join(dir, "grants-moved");
    // 1. Vanished: every lookup answers ENOENT, which is not proof that no registration was written.
    renameSync(store.grantsDir, moved);
    expect(() => store.read("pay_1")).toThrow("grant store unreadable");
    expect(() => store.read("pay_2")).toThrow("grant store unreadable");
    expect(() => store.register(registration("pay_2"))).toThrow("grant store unreadable");
    expect(() => store.list()).toThrow("grant store unreadable");
    expect(() => store.removeTemps()).toThrow("grant store unreadable");
    // 2. Replaced by a link to an empty directory: "no file there" says nothing about the real store.
    const empty = path.join(dir, "empty");
    mkdirSync(empty);
    symlinkSync(empty, store.grantsDir);
    expect(() => store.read("pay_1")).toThrow("grant store unreadable");
    expect(() => store.register(registration())).toThrow("grant store unreadable");
    expect(readdirSync(empty)).toEqual([]);
    expect(() => new GrantStore(dir)).toThrow("grant store unreadable");
    rmSync(store.grantsDir);
    // 3. Replaced by a file.
    writeFileSync(store.grantsDir, "");
    expect(() => store.read("pay_1")).toThrow();
    rmSync(store.grantsDir);
    // 4. Back in place: the registration is there, unchanged.
    renameSync(moved, store.grantsDir);
    expect(store.read("pay_1")).toEqual(registration());
    expect(store.read("pay_2")).toBeUndefined();
    // 5. There, but it may not be searched or listed (a permission error, not ENOENT).
    if (ordinaryUser) {
      chmodSync(store.grantsDir, 0o000);
      try {
        expect(() => store.read("pay_1")).toThrow("grant record unreadable");
        expect(() => store.read("pay_2")).toThrow("grant record unreadable");
        expect(() => store.register(registration("pay_2"))).toThrow("grant record unreadable");
      } finally {
        chmodSync(store.grantsDir, 0o700);
      }
      // Searchable but not listable: an ENOENT there is still not "absent".
      chmodSync(store.grantsDir, 0o300);
      try {
        expect(store.read("pay_1")).toEqual(registration());
        expect(() => store.read("pay_2")).toThrow("grant store unreadable");
      } finally {
        chmodSync(store.grantsDir, 0o700);
      }
    }
    expect(store.read("pay_2")).toBeUndefined();
  });
});

describe("the grants directory [review 1]", () => {
  it("replaced by a link to a directory that HOLDS a valid record at the expected name: no read succeeds through it", () => {
    const elsewhere = new GrantStore(dataDir());
    elsewhere.register(registration());
    const store = new GrantStore(dataDir());
    expect(store.read("pay_1")).toBeUndefined();
    rmSync(store.grantsDir, { recursive: true });
    symlinkSync(elsewhere.grantsDir, store.grantsDir);
    // The file is there, regular and valid — and is not this store's.
    expect(readFileSync(fileOf(store, "pay_1"), "utf8")).toBe(`${JSON.stringify(registration())}\n`);
    expect(() => store.read("pay_1")).toThrow("grant store unreadable");
    expect(() => store.read("pay_2")).toThrow("grant store unreadable");
    expect(() => store.register(registration())).toThrow("grant store unreadable");
    expect(() => store.register(registration("pay_2"))).toThrow("grant store unreadable");
    expect(() => store.list()).toThrow("grant store unreadable");
    expect(names(elsewhere)).toEqual([`${recordKey("pay_1")}.json`]);
    rmSync(store.grantsDir);
  });

  it("the data directory is the boundary: a missing one is refused and nothing is created — not it, not anything above it", () => {
    const base = dataDir();
    const synced: string[] = [];
    fsHooks.fsyncDir = (dir) => {
      synced.push(dir);
      originalFsyncDir(dir);
    };
    // Missing; missing below a missing intermediate directory (the nested path that could once be half-created).
    for (const data of [path.join(base, "data"), path.join(base, "a", "b")]) {
      let thrown: unknown;
      try {
        new GrantStore(data);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(GrantDataDirMissing);
      expect((thrown as Error).message).toBe("grant store data directory missing");
    }
    expect(readdirSync(base)).toEqual([]);
    // Not a directory: a regular file, a link to one, a dangling link, a path below a file.
    writeFileSync(path.join(base, "file"), "");
    symlinkSync(path.join(base, "file"), path.join(base, "file-link"));
    symlinkSync(path.join(base, "nowhere"), path.join(base, "dangling"));
    for (const data of ["file", "file-link", "dangling", path.join("file", "below")]) {
      expect(() => new GrantStore(path.join(base, data)), data).toThrow(GrantDataDirMissing);
    }
    expect(readdirSync(base).sort()).toEqual(["dangling", "file", "file-link"]);
    expect(readFileSync(path.join(base, "file"), "utf8")).toBe("");
    expect(synced).toEqual([]);
    // Once the intermediate directory and the data directory are provisioned, only `grants` is created in it.
    mkdirSync(path.join(base, "a", "b"), { recursive: true });
    const store = new GrantStore(path.join(base, "a", "b"));
    expect(readdirSync(path.join(base, "a", "b"))).toEqual(["grants"]);
    expect(synced).toEqual([path.join(base, "a", "b"), store.grantsDir]);
  });

  it("the data directory may be reached through a link to a real directory: it is resolved once and used resolved [review: deployment]", () => {
    const base = dataDir();
    // As `/var/lib/proof-of-call-witness` -> `/mnt/persistent/witness`.
    const real = path.join(base, "persistent", "witness");
    mkdirSync(real, { recursive: true });
    const link = path.join(base, "configured");
    symlinkSync(real, link);
    const synced: string[] = [];
    fsHooks.fsyncDir = (dir) => {
      synced.push(dir);
      originalFsyncDir(dir);
    };
    const store = new GrantStore(link);
    expect(store.grantsDir).toBe(path.join(real, "grants"));
    // The resolved data directory first, then `grants` in it; never the link's path.
    expect(synced).toEqual([real, path.join(real, "grants")]);
    expect(lstatSync(path.join(real, "grants")).isDirectory()).toBe(true);
    expect(readdirSync(real)).toEqual(["grants"]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    // A registration is published and read back; the file physically lives under the resolved `grants`.
    synced.length = 0;
    expect(store.register(registration()).created).toBe(true);
    expect(synced).toEqual([path.join(real, "grants")]);
    expect(store.read("pay_1")).toEqual(registration());
    const file = path.join(real, "grants", `${recordKey("pay_1")}.json`);
    expect(lstatSync(file).isFile()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${JSON.stringify(registration())}\n`);
    // A later construction through the link sees it, and syncs the resolved directories again.
    synced.length = 0;
    const again = new GrantStore(link);
    expect(synced).toEqual([real, path.join(real, "grants")]);
    expect(again.read("pay_1")).toEqual(registration());
    expect(again.list()).toEqual({ records: [registration()], unreadable: [] });
    // `grants` itself must still be a real directory: a link there is refused, at construction and before reads.
    const other = dataDir();
    mkdirSync(path.join(other, "elsewhere"));
    symlinkSync(path.join(other, "elsewhere"), path.join(other, "grants"));
    expect(() => new GrantStore(other)).toThrow("grant store unreadable");
    rmSync(path.join(real, "grants"), { recursive: true });
    symlinkSync(path.join(other, "elsewhere"), path.join(real, "grants"));
    expect(() => again.read("pay_1")).toThrow("grant store unreadable");
    expect(() => new GrantStore(link)).toThrow("grant store unreadable");
    rmSync(path.join(real, "grants"));
  });

  it("on every construction the data directory, then `grants`, is synced — before any publication, and nothing above", () => {
    const data = dataDir();
    const synced: string[] = [];
    fsHooks.fsyncDir = (dir) => {
      synced.push(dir);
      originalFsyncDir(dir);
    };
    const store = new GrantStore(data);
    expect(synced).toEqual([data, store.grantsDir]);
    // Then the record: its own directory once more, after the rename.
    synced.length = 0;
    store.register(registration());
    expect(synced).toEqual([store.grantsDir]);
    // An existing store: both again, although nothing is created.
    synced.length = 0;
    const again = new GrantStore(data);
    expect(synced).toEqual([data, again.grantsDir]);
    expect(again.read("pay_1")).toEqual(registration());
  });

  it("an interrupted first construction (`grants` created, a sync failed): no store; the retry syncs the data directory again before any publication", () => {
    for (const failing of ["data", "grants"] as const) {
      const data = dataDir();
      const grants = path.join(data, "grants");
      const target = failing === "data" ? data : grants;
      const events: string[] = [];
      let fail = true;
      fsHooks.fsyncDir = (dir) => {
        events.push(`sync:${path.relative(data, dir) || "."}`);
        if (fail && dir === target) throw new Error("EIO");
        originalFsyncDir(dir);
      };
      expect(() => new GrantStore(data), failing).toThrow("grant store not durable");
      // `grants` was created, its entry is not known to be durable, and there is no store to publish through.
      expect(readdirSync(data), failing).toEqual(["grants"]);
      expect(events, failing).toEqual(failing === "data" ? ["sync:."] : ["sync:.", "sync:grants"]);
      // Still failing: the directory exists by now, nothing is created — and it is still not accepted unsynced.
      events.length = 0;
      expect(() => new GrantStore(data), failing).toThrow("grant store not durable");
      expect(events[0], failing).toBe("sync:.");
      // The retry that succeeds: the data directory first, then `grants`, and only then the first publication.
      fail = false;
      events.length = 0;
      const store = new GrantStore(data);
      store.crashAt = (point) => void events.push(point);
      expect(store.register(registration()).created, failing).toBe(true);
      expect(events, failing).toEqual(["sync:.", "sync:grants", "record_tmp_written", "record_renamed", "sync:grants"]);
    }
  });
});

describe("publication: injected failures at each write boundary [WET-4 storage, RT-29]", () => {
  it("the temp write fails (at once, and after a partial write): nothing published, no temp left, not 'uncertain'; a retry succeeds", () => {
    for (const failAt of [1, 2]) {
      const store = new GrantStore(dataDir());
      let calls = 0;
      fsHooks.write = (fd, bytes, offset, length) => {
        calls += 1;
        if (calls === failAt) throw new Error("ENOSPC");
        return originalWrite(fd, bytes, offset, Math.min(length, 10));
      };
      let thrown: unknown;
      try {
        store.register(registration());
      } catch (error) {
        thrown = error;
      }
      expect((thrown as Error).message).toBe("ENOSPC");
      expect(thrown).not.toBeInstanceOf(PublishUncertain);
      expect(names(store)).toEqual([]);
      expect(store.read("pay_1")).toBeUndefined();
      fsHooks.write = originalWrite;
      expect(store.register(registration())).toEqual({ created: true, record: registration() });
    }
  });

  it("a write that makes no progress is a failure, and short writes are completed", () => {
    const stalled = new GrantStore(dataDir());
    fsHooks.write = () => 0;
    expect(() => stalled.register(registration())).toThrow("write made no progress");
    expect(names(stalled)).toEqual([]);
    const short = new GrantStore(dataDir());
    fsHooks.write = (fd, bytes, offset, length) => originalWrite(fd, bytes, offset, Math.min(length, 7));
    short.register(registration());
    fsHooks.write = originalWrite;
    expect(short.read("pay_1")).toEqual(registration());
  });

  it("a failure after the temp file and before the rename: nothing published, the temp removed", () => {
    const store = new GrantStore(dataDir());
    const seen: string[][] = [];
    store.crashAt = (point) => {
      if (point === "record_tmp_written") {
        seen.push(names(store));
        throw new Error("stopped before the rename");
      }
    };
    expect(() => store.register(registration())).toThrow("stopped before the rename");
    // The temp file was complete at that point, and only it.
    expect(seen).toEqual([[`${recordKey("pay_1")}.json.tmp`]]);
    expect(names(store)).toEqual([]);
    expect(store.read("pay_1")).toBeUndefined();
    store.crashAt = undefined;
    expect(store.register(registration()).created).toBe(true);
  });

  it("the rename itself fails: nothing published, not 'uncertain'", () => {
    const store = new GrantStore(dataDir());
    store.crashAt = (point) => {
      // The temp file disappears under the rename: `rename` answers ENOENT.
      if (point === "record_tmp_written") rmSync(`${fileOf(store, "pay_1")}.tmp`);
    };
    let thrown: unknown;
    try {
      store.register(registration());
    } catch (error) {
      thrown = error;
    }
    expect((thrown as NodeJS.ErrnoException).code).toBe("ENOENT");
    expect(thrown).not.toBeInstanceOf(PublishUncertain);
    expect(names(store)).toEqual([]);
    expect(store.read("pay_1")).toBeUndefined();
  });

  it("after the rename, a failure before or in the directory fsync is PublishUncertain: the record is visible", () => {
    // Between the rename and the fsync.
    const a = new GrantStore(dataDir());
    a.crashAt = (point) => {
      if (point === "record_renamed") throw new Error("stopped after the rename");
    };
    expect(() => a.register(registration())).toThrow(PublishUncertain);
    expect(names(a)).toEqual([`${recordKey("pay_1")}.json`]);
    expect(a.read("pay_1")).toEqual(registration());
    // The fsync of the grants directory itself.
    const b = new GrantStore(dataDir());
    const synced: string[] = [];
    fsHooks.fsyncDir = (dir) => {
      synced.push(dir);
      throw new Error("EIO");
    };
    expect(() => b.write(registration())).toThrow(PublishUncertain);
    expect(synced).toEqual([b.grantsDir]);
    fsHooks.fsyncDir = originalFsyncDir;
    expect(b.read("pay_1")).toEqual(registration());
    // What is visible is the registration: the identical grant is a retrieval, a different one is refused.
    expect(b.register(registration("pay_1", {}, T0 + 5)).created).toBe(false);
    expect(() => b.register(registration("pay_1", { grantee: OTHER_GRANTEE }))).toThrow(GrantExists);
  });

  it("a successful publication syncs the grants directory once, after the rename", () => {
    const store = new GrantStore(dataDir());
    const order: string[] = [];
    store.crashAt = (point) => void order.push(point);
    fsHooks.fsyncDir = (dir) => {
      order.push(`fsync:${path.basename(dir)}:${existsSync(fileOf(store, "pay_1"))}`);
      originalFsyncDir(dir);
    };
    store.register(registration());
    expect(order).toEqual(["record_tmp_written", "record_renamed", "fsync:grants:true"]);
  });
});

describe("real kills and restart [WET-4 storage, RT-29]", () => {
  /** A separate process registers `record` and is killed (SIGKILL, by itself) when the publication reaches `point`. */
  async function killedAt(dir: string, record: GrantRegistration, point: "record_tmp_written" | "record_renamed"): Promise<NodeJS.Signals | null> {
    const script = [
      'const { GrantStore } = await import("./witness/src/grant-store.ts");',
      "const store = new GrantStore(process.env.GRANT_STORE_DIR);",
      // The loop only guarantees that not one more step runs should the signal be delivered late.
      "store.crashAt = (point) => { if (point === process.env.GRANT_STORE_KILL_AT) { process.kill(process.pid, 'SIGKILL'); for (;;) {} } };",
      "store.register(JSON.parse(process.env.GRANT_STORE_RECORD));",
      "process.exit(0);",
    ].join("\n");
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: REPO,
      env: { ...process.env, GRANT_STORE_DIR: dir, GRANT_STORE_KILL_AT: point, GRANT_STORE_RECORD: JSON.stringify(record) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    if (exit.signal !== "SIGKILL") throw new Error(`the child was not killed (code ${String(exit.code)}): ${stderr.slice(-2000)}`);
    return exit.signal;
  }

  it("SIGKILL before the rename: after restart there is no registration, the temp is removed, the grant can be registered", { timeout: 120_000 }, async () => {
    const dir = dataDir();
    expect(await killedAt(dir, registration(), "record_tmp_written")).toBe("SIGKILL");
    const store = new GrantStore(dir);
    expect(names(store)).toEqual([`${recordKey("pay_1")}.json.tmp`]);
    // A temp file is not a registration, and is not in the way of one.
    expect(store.read("pay_1")).toBeUndefined();
    expect(store.list()).toEqual({ records: [], unreadable: [] });
    expect(store.removeTemps()).toBe(1);
    expect(names(store)).toEqual([]);
    expect(store.register(registration("pay_1", {}, T0 + 1_000))).toEqual({ created: true, record: registration("pay_1", {}, T0 + 1_000) });
  });

  it("SIGKILL before the rename, restart WITHOUT the temp sweep: a new registration replaces the stale temp", { timeout: 120_000 }, async () => {
    const dir = dataDir();
    await killedAt(dir, registration(), "record_tmp_written");
    const store = new GrantStore(dir);
    expect(store.register(registration("pay_1", { grantee: OTHER_GRANTEE })).created).toBe(true);
    expect(names(store)).toEqual([`${recordKey("pay_1")}.json`]);
    expect(store.read("pay_1")?.grantee).toBe(OTHER_GRANTEE);
  });

  it("SIGKILL between the rename and the directory fsync: after restart the registration is there, whole, and stays the only one", { timeout: 120_000 }, async () => {
    const dir = dataDir();
    await killedAt(dir, registration(), "record_renamed");
    const store = new GrantStore(dir);
    expect(store.removeTemps()).toBe(0);
    expect(store.list()).toEqual({ records: [registration()], unreadable: [] });
    expect(store.read("pay_1")).toEqual(registration());
    expect(store.register(registration("pay_1", {}, T0 + 2_000))).toEqual({ created: false, record: registration() });
    expect(() => store.register(registration("pay_1", { grantee: OTHER_GRANTEE }))).toThrow(GrantExists);
  });

  it("restart reconstruction: every record is listed, temps are removed, unreadable files are named and kept", () => {
    const dir = dataDir();
    const first = new GrantStore(dir);
    const ids = ["pay_1", "pay_2", "pay_3", "pay_4"];
    for (const id of ids) first.register(registration(id));
    // A publication that never reached its rename; a corrupted record; a valid record under another purchase's name;
    // a link in a record's place; files that are not records at all.
    writeFileSync(`${fileOf(first, "pay_9")}.tmp`, "{");
    writeFileSync(fileOf(first, "pay_3"), "{");
    renameSync(fileOf(first, "pay_4"), fileOf(first, "pay_5"));
    symlinkSync(fileOf(first, "pay_1"), fileOf(first, "pay_6"));
    writeFileSync(path.join(first.grantsDir, "README"), "not a record");

    const store = new GrantStore(dir);
    expect(store.removeTemps()).toBe(1);
    const listed = store.list();
    expect(listed.records).toEqual([registration("pay_1"), registration("pay_2")].sort((a, b) => recordKey(a.paymentId).localeCompare(recordKey(b.paymentId))));
    expect(listed.unreadable).toEqual(["pay_3", "pay_5", "pay_6"].map((id) => `${recordKey(id)}.json`).sort());
    expect(store.read("pay_1")).toEqual(registration("pay_1"));
    expect(store.read("pay_4")).toBeUndefined();
    for (const id of ["pay_3", "pay_5", "pay_6"]) expect(() => store.read(id)).toThrow("grant record unreadable");
    // Nothing unreadable was removed or repaired.
    expect(names(store)).toEqual([...["pay_1", "pay_2", "pay_3", "pay_5", "pay_6"].map((id) => `${recordKey(id)}.json`), "README"].sort());
    expect(readFileSync(fileOf(store, "pay_3"), "utf8")).toBe("{");
  });
});

/**
 * WK1: the run root's filesystem checks (specs/worker-executor-design.md 7.1 mechanism 1) and the rule of the
 * local-development override — the storage part of WET-8 that belongs to the store task.
 *
 * Through the `StorageFsSeam` every answer is forced deterministically. Where this host can make one, the same checks
 * also run on a real size-capped filesystem: a size-limited disk image on macOS (`hdiutil`, no privilege needed), a
 * tmpfs on Linux (only as root). Where it cannot, those cases are skipped and show as skipped.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { checkRunRoot, listRunRoot, unboundedLocalAllowed, type StorageFsSeam } from "../../agents/worker-service/src/storage-check.js";

const MIB = 1024 * 1024;
const RUN_FS_BYTES_MAX = 32 * MIB;
const RUN = "/srv/worker/run";
const DATA = "/srv/worker/executions";

function errno(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** A scripted filesystem: the run root is a 32 MiB mount of its own (device 7) under a parent on device 1. */
function fakeFs(over: Partial<StorageFsSeam> = {}, devices: Record<string, number> = {}): StorageFsSeam & { calls: string[] } {
  const calls: string[] = [];
  const dev: Record<string, number> = { [RUN]: 7, [`${RUN}/..`]: 1, [DATA]: 1, ...devices };
  const base: StorageFsSeam = {
    statfs: () => ({ blocks: 8192, bsize: 4096 }),
    stat: (target) => {
      const found = dev[target];
      if (found === undefined) throw errno("ENOENT");
      return { dev: found, isDirectory: true };
    },
    readdir: () => [],
    accessWrite: () => undefined,
  };
  const merged = { ...base, ...over };
  return {
    calls,
    statfs: (target) => (calls.push(`statfs ${target}`), merged.statfs(target)),
    stat: (target) => (calls.push(`stat ${target}`), merged.stat(target)),
    readdir: (target) => (calls.push(`readdir ${target}`), merged.readdir(target)),
    accessWrite: (target) => (calls.push(`accessWrite ${target}`), merged.accessWrite(target)),
  };
}

describe("WET-8 storage: checkRunRoot through its seam [design 7.1]", () => {
  it("a mount of its own, at most the bound, listable and writable passes — a total equal to the bound included", () => {
    const fs = fakeFs();
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fs)).toEqual({ ok: true, totalBytes: RUN_FS_BYTES_MAX });
    // Identity against the data directory and against the run root's own parent, resolved by the filesystem.
    expect(fs.calls).toEqual([`stat ${RUN}`, `readdir ${RUN}`, `accessWrite ${RUN}`, `stat ${DATA}`, `stat ${RUN}/..`, `statfs ${RUN}`]);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ statfs: () => ({ blocks: 1, bsize: 512 }) }))).toEqual({ ok: true, totalBytes: 512 });
  });

  it("missing: the path does not exist, a component is not a directory, or it is not a directory itself", () => {
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ stat: () => { throw errno("ENOENT"); } }))).toEqual({ ok: false, reason: "run_root_missing" });
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ stat: () => { throw errno("ENOTDIR"); } }))).toEqual({ ok: false, reason: "run_root_missing" });
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ stat: () => ({ dev: 7, isDirectory: false }) }))).toEqual({ ok: false, reason: "run_root_missing" });
  });

  it("inaccessible: it cannot be examined, listed or written, or its size cannot be read", () => {
    const refused = { ok: false, reason: "run_root_inaccessible" };
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ stat: () => { throw errno("EACCES"); } }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ stat: () => { throw errno("EIO"); } }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ readdir: () => { throw errno("EACCES"); } }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ accessWrite: () => { throw errno("EROFS"); } }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ accessWrite: () => { throw errno("EACCES"); } }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ statfs: () => { throw errno("EIO"); } }))).toEqual(refused);
  });

  it("same filesystem: the data directory's device, or the parent's (not a mount point), or an identity that cannot be shown", () => {
    const refused = { ok: false, reason: "run_root_same_filesystem" };
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({}, { [DATA]: 7 }))).toEqual(refused);
    // A plain directory on another disk than the data directory: different from the data directory, yet no mount point.
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({}, { [`${RUN}/..`]: 7, [DATA]: 3 }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({}, { [RUN]: 1 }))).toEqual(refused);
    const noData = fakeFs();
    expect(checkRunRoot(RUN, "/srv/worker/absent", RUN_FS_BYTES_MAX, noData)).toEqual(refused);
    expect(noData.calls).not.toContain(`statfs ${RUN}`);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ stat: (target) => { if (target.endsWith("/..")) throw errno("EACCES"); return { dev: target === RUN ? 7 : 1, isDirectory: true }; } }))).toEqual(refused);
  });

  it("not capped: larger than the bound by one block, an uncapped (huge) filesystem, or a size that is not a positive number", () => {
    const refused = { ok: false, reason: "run_root_not_capped" };
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ statfs: () => ({ blocks: 8193, bsize: 4096 }) }))).toEqual(refused);
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ statfs: () => ({ blocks: 244_190_646, bsize: 4096 }) }))).toEqual(refused);
    for (const size of [{ blocks: 0, bsize: 4096 }, { blocks: 8192, bsize: 0 }, { blocks: Number.NaN, bsize: 4096 }, { blocks: -1, bsize: 4096 }, { blocks: 1.5, bsize: 4096 }, { blocks: Number.MAX_SAFE_INTEGER, bsize: 4096 }]) {
      expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ statfs: () => size })), JSON.stringify(size)).toEqual(refused);
    }
  });

  it("never judges contents: what a previous instance left in the run root does not change the answer", () => {
    const leftovers = ["a1b2c3d4e5f60718", "stray-file", "lost+found", ".fseventsd"];
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ readdir: () => leftovers }))).toEqual({ ok: true, totalBytes: RUN_FS_BYTES_MAX });
    // And a failing check is failing for its own reason only.
    expect(checkRunRoot(RUN, DATA, RUN_FS_BYTES_MAX, fakeFs({ readdir: () => leftovers, statfs: () => ({ blocks: 8193, bsize: 4096 }) }))).toEqual({ ok: false, reason: "run_root_not_capped" });
  });
});

describe("WET-8 storage: checkRunRoot and listRunRoot on this host's filesystem", () => {
  let dirs: string[] = [];
  const temp = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "poc-run-root-"));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs) {
      try {
        chmodSync(path.join(dir, "run"), 0o700);
      } catch {
        // not every case makes one
      }
      rmSync(dir, { recursive: true, force: true });
    }
    dirs = [];
  });

  it("a plain directory next to the data directory is the same filesystem; a missing path and a file are missing", () => {
    const base = temp();
    mkdirSync(path.join(base, "run"));
    mkdirSync(path.join(base, "executions"));
    writeFileSync(path.join(base, "file"), "x");
    expect(checkRunRoot(path.join(base, "run"), path.join(base, "executions"), RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_same_filesystem" });
    expect(checkRunRoot(path.join(base, "absent"), path.join(base, "executions"), RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_missing" });
    expect(checkRunRoot(path.join(base, "file"), path.join(base, "executions"), RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_missing" });
    expect(checkRunRoot(path.join(base, "file", "below"), path.join(base, "executions"), RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_missing" });
  });

  it.skipIf(process.getuid?.() === 0)("a directory that cannot be listed, or cannot be written, is inaccessible", () => {
    const base = temp();
    const run = path.join(base, "run");
    mkdirSync(run);
    mkdirSync(path.join(base, "executions"));
    chmodSync(run, 0o000);
    expect(checkRunRoot(run, path.join(base, "executions"), RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_inaccessible" });
    chmodSync(run, 0o500);
    expect(checkRunRoot(run, path.join(base, "executions"), RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_inaccessible" });
  });

  it("listRunRoot names every entry, sorted; only a real directory is a directory; an unlistable root throws", () => {
    const base = temp();
    const run = path.join(base, "run");
    mkdirSync(path.join(run, "b-run-dir"), { recursive: true });
    writeFileSync(path.join(run, "a-stray-file"), "x");
    symlinkSync(path.join(run, "b-run-dir"), path.join(run, "c-link-to-dir"));
    expect(listRunRoot(run)).toEqual([{ name: "a-stray-file", isDirectory: false }, { name: "b-run-dir", isDirectory: true }, { name: "c-link-to-dir", isDirectory: false }]);
    expect(() => listRunRoot(path.join(base, "absent"))).toThrow();
  });
});

// ---- a real size-capped filesystem, where this host can make one ---------------------------------------------------

const IMAGE_BYTES = 16 * MIB;

const RUN_OPTIONS = { encoding: "utf8", timeout: 60_000 } as const;

/** Whether this host can make a capped filesystem at all. Decided without mounting anything: loading this file mounts nothing. */
const CAN_MOUNT = process.platform === "darwin"
  ? spawnSync("hdiutil", ["help"], { stdio: "ignore", timeout: 10_000 }).status === 0
  : process.platform === "linux" && process.getuid?.() === 0;

/** Whether `mount` is a mount point right now, by the device comparison (the mount table is not parsed). */
function isMounted(mount: string): boolean {
  try {
    return statSync(mount).dev !== statSync(path.dirname(mount)).dev;
  } catch {
    return false;
  }
}

interface CappedMount {
  readonly base: string;
  readonly mount: string;
  /** macOS: the attached device (`/dev/diskN`), detached by that name. */
  readonly device?: string;
}

/** Mounts a 16 MiB filesystem at `<base>/run`. On any failure everything it made is undone and it throws. */
function attachCappedMount(): CappedMount {
  const base = mkdtempSync(path.join(os.tmpdir(), "poc-capped-fs-"));
  const mount = path.join(base, "run");
  mkdirSync(mount);
  let device: string | undefined;
  try {
    if (process.platform === "darwin") {
      const image = path.join(base, "run.dmg");
      const created = spawnSync("hdiutil", ["create", "-size", "16m", "-fs", "HFS+", "-volname", "poc-run-root", image], RUN_OPTIONS);
      if (created.status !== 0) throw new Error(`hdiutil create failed: ${created.stderr}`);
      const attached = spawnSync("hdiutil", ["attach", image, "-mountpoint", mount, "-nobrowse"], RUN_OPTIONS);
      // Whatever the exit status says, an attached device is tracked as soon as its name is printed.
      device = /^(\/dev\/disk\d+)\b/m.exec(attached.stdout ?? "")?.[1];
      if (attached.status !== 0 || device === undefined) throw new Error(`hdiutil attach failed: ${attached.stderr}`);
    } else {
      const mounted = spawnSync("mount", ["-t", "tmpfs", "-o", `size=${IMAGE_BYTES}`, "tmpfs", mount], RUN_OPTIONS);
      if (mounted.status !== 0) throw new Error(`mount failed: ${mounted.stderr}`);
    }
    if (!isMounted(mount)) throw new Error("the filesystem did not appear at its mount point");
    return { base, mount, ...(device === undefined ? {} : { device }) };
  } catch (error) {
    detachCappedMount({ base, mount, ...(device === undefined ? {} : { device }) });
    throw error;
  }
}

/**
 * macOS: the devices of every attached disk image whose image file lies under `base`, from `hdiutil info`. An image
 * that is attached but has no device line yet is reported as an error: it cannot be shown to be detached. Throws when
 * the query itself fails (then nothing is known, and nothing is deleted).
 */
function attachedDevicesOf(base: string): string[] {
  const info = spawnSync("hdiutil", ["info"], RUN_OPTIONS);
  if (info.status !== 0) throw new Error(`hdiutil info failed: status ${String(info.status)} ${info.stderr ?? ""}`);
  // The image path is printed resolved; the temp directory is usually reached through a symbolic link.
  const prefixes = new Set([base, existsSync(base) ? realpathSync(base) : base].map((dir) => `${dir}${path.sep}`));
  const devices: string[] = [];
  for (const section of (info.stdout ?? "").split(/^=+$/m)) {
    const image = /^image-path\s*:\s*(.+)$/m.exec(section)?.[1]?.trim();
    if (image === undefined || ![...prefixes].some((prefix) => image.startsWith(prefix))) continue;
    const device = /^(\/dev\/disk\d+)\b/m.exec(section)?.[1];
    if (device === undefined) throw new Error(`hdiutil info lists ${image} without a device`);
    devices.push(device);
  }
  return devices;
}

/**
 * Detaches and CONFIRMS it: the command's status, then the mount point itself. The backing directory is removed only
 * after that; if the detachment cannot be confirmed it throws and removes nothing (deleting under a live mount would
 * delete the mounted filesystem's contents and still leave the mount).
 */
function detachCappedMount(capped: CappedMount): void {
  const problems: string[] = [];
  if (process.platform === "darwin") {
    // The attachments are asked for by the IMAGE'S PATH, whether or not `attach` got as far as printing a device (it
    // may have timed out after attaching): every device `hdiutil info` lists for an image under this directory is
    // detached, together with the one that was captured.
    const devices = new Set<string>(capped.device === undefined ? [] : [capped.device]);
    try {
      for (const device of attachedDevicesOf(capped.base)) devices.add(device);
    } catch (error) {
      problems.push(String(error));
    }
    for (const device of devices) {
      const detached = spawnSync("hdiutil", ["detach", device, "-force"], RUN_OPTIONS);
      if (detached.status !== 0) problems.push(`hdiutil detach ${device}: status ${String(detached.status)} ${detached.stderr ?? ""}`);
    }
    // Confirmed absent, by the same query, before anything is deleted.
    try {
      const still = attachedDevicesOf(capped.base);
      if (still.length > 0) problems.push(`hdiutil info still lists the image on ${still.join(", ")}`);
    } catch (error) {
      problems.push(String(error));
    }
  } else if (isMounted(capped.mount)) {
    const unmounted = spawnSync("umount", [capped.mount], RUN_OPTIONS);
    if (unmounted.status !== 0) problems.push(`umount: status ${String(unmounted.status)} ${unmounted.stderr ?? ""}`);
  }
  if (isMounted(capped.mount)) problems.push("the mount point is still a mount");
  if (problems.length > 0) throw new Error(`capped test filesystem NOT detached, left in place at ${capped.mount}: ${problems.join("; ")}`);
  rmSync(capped.base, { recursive: true, force: true });
}

describe.skipIf(!CAN_MOUNT || process.platform !== "darwin")("test harness: a disk image is found and detached by its image path, without a captured device", () => {
  it("an attachment whose device was never captured (attach timed out after attaching) is still detached, and confirmed gone, before its directory is removed", () => {
    const attached = attachCappedMount();
    try {
      expect(attached.device).toMatch(/^\/dev\/disk\d+$/);
      expect(attachedDevicesOf(attached.base)).toEqual([attached.device]);
      // The harness as it would be after a timed-out `attach`: it knows the directory, not the device.
      detachCappedMount({ base: attached.base, mount: attached.mount });
      expect(isMounted(attached.mount)).toBe(false);
      expect(existsSync(attached.base)).toBe(false);
      expect(attachedDevicesOf(attached.base)).toEqual([]);
    } finally {
      // Whatever failed above, the image does not outlive the test. The directory is removed only once the detachment
      // is confirmed, so while it exists the image may still be attached: detach it again (by its image path, which
      // finds it whether or not the captured device is still attached).
      if (existsSync(attached.base)) detachCappedMount({ base: attached.base, mount: attached.mount });
    }
  }, 120_000);
});

describe.skipIf(!CAN_MOUNT)("WET-8 storage: checkRunRoot on a real size-capped filesystem (disk image on macOS, tmpfs on Linux as root)", () => {
  let capped: CappedMount | undefined;
  let base = "";
  let mount = "";
  let data = "";

  // Acquired in the suite's own setup, so a run that selects no test of this suite never mounts anything.
  beforeAll(() => {
    capped = attachCappedMount();
    base = capped.base;
    mount = capped.mount;
    data = path.join(base, "executions");
    mkdirSync(data);
  }, 120_000);

  afterAll(() => {
    if (capped !== undefined) detachCappedMount(capped);
  }, 120_000);

  it("the capped mount passes, with its real total size at most the bound", () => {
    mkdirSync(data, { recursive: true });
    const result = checkRunRoot(mount, data, RUN_FS_BYTES_MAX);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.totalBytes).toBeLessThanOrEqual(IMAGE_BYTES);
    expect(result.totalBytes).toBeGreaterThan(IMAGE_BYTES / 2);
  });

  it("the same filesystem against a smaller bound is not capped", () => {
    expect(checkRunRoot(mount, data, 8 * MIB)).toEqual({ ok: false, reason: "run_root_not_capped" });
  });

  it("crash residue and unexpected entries inside it do not change the answer", () => {
    mkdirSync(path.join(mount, "0123456789abcdef0123456789abcdef"));
    writeFileSync(path.join(mount, "0123456789abcdef0123456789abcdef", "order.json"), "{}");
    writeFileSync(path.join(mount, "stray-file"), "x");
    expect(checkRunRoot(mount, data, RUN_FS_BYTES_MAX).ok).toBe(true);
    expect(listRunRoot(mount).filter((entry) => !entry.name.startsWith("."))).toEqual([{ name: "0123456789abcdef0123456789abcdef", isDirectory: true }, { name: "stray-file", isDirectory: false }]);
  });

  it("a directory inside the capped filesystem is not a mount point of its own; the data directory may not live on it", () => {
    const inner = path.join(mount, "inner");
    mkdirSync(inner, { recursive: true });
    expect(checkRunRoot(inner, data, RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_same_filesystem" });
    expect(checkRunRoot(mount, inner, RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_same_filesystem" });
  });

  it("a symbolic link to the mount point passes; one to a directory inside the mount does not pass for a mount point", () => {
    mkdirSync(path.join(mount, "inner"), { recursive: true });
    symlinkSync(mount, path.join(base, "link-to-mount"));
    symlinkSync(path.join(mount, "inner"), path.join(base, "link-to-inner"));
    expect(checkRunRoot(path.join(base, "link-to-mount"), data, RUN_FS_BYTES_MAX).ok).toBe(true);
    expect(checkRunRoot(path.join(base, "link-to-inner"), data, RUN_FS_BYTES_MAX)).toEqual({ ok: false, reason: "run_root_same_filesystem" });
  });
});

describe("WET-8 storage: the local-development override is loopback only [design 7.1]", () => {
  it("allowed only with a loopback listener and loopback witness origins", () => {
    for (const host of ["127.0.0.1", "127.8.9.10", "::1", "[::1]", "localhost"]) {
      expect(unboundedLocalAllowed(host, ["http://127.0.0.1:8787", "https://localhost:8443", "http://[::1]:9000", "http://localhost"]), host).toBe(true);
    }
    expect(unboundedLocalAllowed("127.0.0.1", [])).toBe(true);
  });

  it("refused with a non-loopback listener", () => {
    for (const host of ["0.0.0.0", "::", "192.168.1.10", "10.0.0.1", "worker.example.org", "", "127.0.0.1.example.org", "127.0.0.256", "localhost.example.org", "1127.0.0.1"]) {
      expect(unboundedLocalAllowed(host, ["http://127.0.0.1:8787"]), host).toBe(false);
    }
  });

  it("refused when any witness origin is not a loopback origin, or is not an origin at all", () => {
    for (const origin of [
      "https://witness.example.org", "http://192.168.1.10:8787", "https://127.0.0.1.example.org", "http://127.0.0.1:8787/", "http://127.0.0.1:8787/path", "http://user@127.0.0.1:8787",
      "127.0.0.1:8787", "ftp://127.0.0.1", "file:///tmp/x", "", "http://localhost.example.org", "http://0.0.0.0:8787",
    ]) {
      expect(unboundedLocalAllowed("127.0.0.1", ["http://127.0.0.1:8787", origin]), origin).toBe(false);
    }
  });
});

/**
 * `poc fetch-srs` (packages/toolkit/src/srs.ts): the range request, the size and sha256 checks, the temporary file
 * and the rename. No network: the fetch is injected, and so is a small pin (the command always uses the real one).
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkSrs } from "../../packages/toolkit/src/delivery.js";
import { SRS_PIN, SRS_URL } from "../../packages/toolkit/src/pins.js";
import { defaultSrsFile, fetchSrs, runFetchSrs } from "../../packages/toolkit/src/srs.js";

const CONTENT = Buffer.from("a small stand-in for the structured reference string ".repeat(40));
const PIN = { sha256: createHash("sha256").update(CONTENT).digest("hex"), bytes: CONTENT.byteLength };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "poc-srs-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  readonly url: string;
  readonly range: string | null;
  readonly redirect: unknown;
}

/** A server double: each call takes the next answer (the last one repeats). The body arrives in several chunks. */
function serverOf(answers: readonly (() => Response)[]): { readonly fetch: typeof fetch; readonly calls: Call[] } {
  const calls: Call[] = [];
  const doFetch = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), range: new Headers(init?.headers).get("range"), redirect: init?.redirect });
    return answers[Math.min(calls.length - 1, answers.length - 1)]!();
  }) as typeof fetch;
  return { fetch: doFetch, calls };
}

function body(bytes: Uint8Array, status = 206): () => Response {
  return () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.byteLength; offset += 300) controller.enqueue(bytes.subarray(offset, offset + 300));
          controller.close();
        },
      }),
      { status },
    );
}

const quiet = { progress: () => undefined, sleep: async () => undefined };
const leftovers = (): string[] => readdirSync(dir).filter((name) => name.startsWith("."));

describe("poc fetch-srs", () => {
  it("pins the source and the size the Router's fetch-srs.sh uses", () => {
    expect(SRS_URL).toBe("https://crs.aztec.network/g1.dat");
    expect(SRS_PIN).toEqual({ sha256: "7eaff8541602ab48adc5e15892610c1d7ecb1c7335c916c750886a1d3dc1fb25", bytes: 134_283_392 });
    expect(defaultSrsFile("/data")).toBe("/data/srs/bn254_g1.dat");
  });

  it("asks for exactly the pinned byte range, checks size and sha256, and renames into place with mode 0644", async () => {
    const out = path.join(dir, "nested", "srs.dat");
    const server = serverOf([body(CONTENT)]);
    const progress: string[] = [];
    const result = await fetchSrs({ out, pin: PIN, fetch: server.fetch, ...quiet, progress: (line) => void progress.push(line) });
    expect(result).toEqual({ ok: true, file: out, alreadyPresent: false });
    expect(server.calls).toEqual([{ url: SRS_URL, range: `bytes=0-${PIN.bytes - 1}`, redirect: "follow" }]);
    expect(readFileSync(out).equals(CONTENT)).toBe(true);
    expect(statSync(out).mode & 0o777).toBe(0o644);
    expect(readdirSync(path.dirname(out))).toEqual(["srs.dat"]);
    expect(progress[0]).toContain(`the first ${PIN.bytes} bytes of ${SRS_URL}`);
    expect(progress.at(-1)).toMatch(/\(100%\)$/);
  });

  it("does not download again when the verified file is already there", async () => {
    const out = path.join(dir, "srs.dat");
    writeFileSync(out, CONTENT);
    const server = serverOf([body(CONTENT)]);
    expect(await fetchSrs({ out, pin: PIN, fetch: server.fetch, ...quiet })).toEqual({ ok: true, file: out, alreadyPresent: true });
    expect(server.calls).toHaveLength(0);
  });

  it("refuses content with another sha256 at once, keeps nothing and leaves an older file untouched", async () => {
    const out = path.join(dir, "srs.dat");
    writeFileSync(out, "an older, wrong file");
    const wrong = Buffer.from(CONTENT);
    wrong[7] = wrong[7]! ^ 1;
    const server = serverOf([body(wrong)]);
    const lines: string[] = [];
    expect(await runFetchSrs(out, (line) => void lines.push(line), () => undefined, { pin: PIN, fetch: server.fetch, sleep: quiet.sleep })).toBe(false);
    expect(lines.join("\n")).toMatch(new RegExp(`^poc fetch-srs: refused: sha256 [0-9a-f]{64}, expected ${PIN.sha256}\\. Anything downloaded was removed; a file already at the destination was not changed\\.$`));
    expect(server.calls).toHaveLength(1);
    expect(readFileSync(out, "utf8")).toBe("an older, wrong file");
    expect(leftovers()).toEqual([]);
  });

  it("refuses a short download after the retries and a server that ignores the range at once", async () => {
    const out = path.join(dir, "srs.dat");
    const short = serverOf([body(CONTENT.subarray(0, CONTENT.byteLength - 1))]);
    expect(await fetchSrs({ out, pin: PIN, fetch: short.fetch, retries: 2, ...quiet })).toEqual({ ok: false, reason: `downloaded ${PIN.bytes - 1} bytes, expected ${PIN.bytes}` });
    expect(short.calls).toHaveLength(3);
    const whole = serverOf([body(Buffer.concat([CONTENT, CONTENT]), 200)]);
    const refused = await fetchSrs({ out, pin: PIN, fetch: whole.fetch, ...quiet });
    expect(refused.ok ? "" : refused.reason).toMatch(/more than the \d+ bytes asked for/);
    expect(whole.calls).toHaveLength(1);
    expect(existsSync(out)).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("retries a network error and a 503, and gives up at once on a 404", async () => {
    const out = path.join(dir, "srs.dat");
    const flaky = serverOf([
      () => {
        throw new Error("connection reset");
      },
      () => new Response("busy", { status: 503 }),
      body(CONTENT),
    ]);
    expect((await fetchSrs({ out, pin: PIN, fetch: flaky.fetch, ...quiet })).ok).toBe(true);
    expect(flaky.calls).toHaveLength(3);
    rmSync(out);
    const gone = serverOf([() => new Response("no", { status: 404 })]);
    expect(await fetchSrs({ out, pin: PIN, fetch: gone.fetch, ...quiet })).toEqual({ ok: false, reason: "the server answered HTTP 404" });
    expect(gone.calls).toHaveLength(1);
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a relative path and a directory, without asking the network", async () => {
    const server = serverOf([body(CONTENT)]);
    expect((await fetchSrs({ out: "srs.dat", pin: PIN, fetch: server.fetch, ...quiet })).ok).toBe(false);
    mkdirSync(path.join(dir, "taken"));
    expect(await fetchSrs({ out: path.join(dir, "taken"), pin: PIN, fetch: server.fetch, ...quiet })).toEqual({ ok: false, reason: "the SRS path is a directory" });
    expect(server.calls).toHaveLength(0);
  });

  it("stages in a private directory and refuses a staged file that was replaced before the rename", async () => {
    const out = path.join(dir, "srs.dat");
    const seen: { dirMode: number; fileMode: number; inside: boolean }[] = [];
    // Replaced by another regular file with the right bytes, by a symbolic link to such a file, and removed: each
    // time the path no longer names the file that was written and hashed.
    const decoy = path.join(dir, "decoy");
    writeFileSync(decoy, CONTENT);
    const swaps: ((staged: string) => void)[] = [
      (staged) => {
        rmSync(staged);
        writeFileSync(staged, CONTENT);
      },
      (staged) => {
        rmSync(staged);
        symlinkSync(decoy, staged);
      },
      (staged) => rmSync(staged),
    ];
    for (const swap of swaps) {
      const server = serverOf([body(CONTENT)]);
      const result = await fetchSrs({
        out,
        pin: PIN,
        fetch: server.fetch,
        ...quiet,
        beforeRename: (staged) => {
          seen.push({ dirMode: statSync(path.dirname(staged)).mode & 0o777, fileMode: statSync(staged).mode & 0o777, inside: path.dirname(path.dirname(staged)) === dir });
          swap(staged);
        },
      });
      expect(result.ok ? "" : result.reason).toMatch(/the staged file was (replaced|removed) before it could be put in place/);
      expect(server.calls).toHaveLength(1);
      expect(existsSync(out)).toBe(false);
      expect(leftovers()).toEqual([]);
    }
    expect(seen).toEqual([0, 1, 2].map(() => ({ dirMode: 0o700, fileMode: 0o644, inside: true })));
    // Untouched staging goes through.
    expect((await fetchSrs({ out, pin: PIN, fetch: serverOf([body(CONTENT)]).fetch, ...quiet, beforeRename: () => undefined })).ok).toBe(true);
    expect(leftovers()).toEqual([]);
  });

  it("refuses a destination that is a symbolic link and a directory other users can write to, before downloading", async () => {
    const server = serverOf([body(CONTENT)]);
    const target = path.join(dir, "target.dat");
    writeFileSync(target, "x");
    symlinkSync(target, path.join(dir, "link.dat"));
    expect(await fetchSrs({ out: path.join(dir, "link.dat"), pin: PIN, fetch: server.fetch, ...quiet })).toEqual({ ok: false, reason: "the SRS path is a symbolic link (give the file itself)" });
    expect(readFileSync(target, "utf8")).toBe("x");
    const shared = path.join(dir, "shared");
    mkdirSync(shared);
    for (const mode of [0o777, 0o775, 0o757]) {
      chmodSync(shared, mode);
      const refused = await fetchSrs({ out: path.join(shared, "srs.dat"), pin: PIN, fetch: server.fetch, ...quiet });
      expect(refused.ok ? "" : refused.reason).toMatch(/can be written by other users \(group or world writable without the sticky bit\)/);
    }
    expect(server.calls).toHaveLength(0);
    expect(readdirSync(shared)).toEqual([]);
    // With the sticky bit (others cannot rename or remove this user's entries) it is accepted.
    chmodSync(shared, 0o1777);
    expect((await fetchSrs({ out: path.join(shared, "srs.dat"), pin: PIN, fetch: server.fetch, ...quiet })).ok).toBe(true);
    expect(readdirSync(shared)).toEqual(["srs.dat"]);
  });

  it("believes a file that is already there only in a protected directory, through one descriptor", async () => {
    const server = serverOf([body(CONTENT)]);
    // A correct file in a directory others can write to: not reported as verified, not replaced.
    const shared = path.join(dir, "shared");
    mkdirSync(shared);
    writeFileSync(path.join(shared, "srs.dat"), CONTENT);
    chmodSync(shared, 0o777);
    const unsafeDir = await fetchSrs({ out: path.join(shared, "srs.dat"), pin: PIN, fetch: server.fetch, ...quiet });
    expect(unsafeDir.ok ? "" : unsafeDir.reason).toMatch(/can be written by other users \(group or world writable without the sticky bit\)/);
    expect(await checkSrs(path.join(shared, "srs.dat"), { pin: PIN })).toMatchObject({ ok: false, reason: expect.stringMatching(/can be written by other users/) });
    // A correct file that others can write: refused, left as it is.
    const out = path.join(dir, "srs.dat");
    writeFileSync(out, CONTENT);
    for (const mode of [0o664, 0o646]) {
      chmodSync(out, mode);
      expect(await fetchSrs({ out, pin: PIN, fetch: server.fetch, ...quiet })).toEqual({ ok: false, reason: "the SRS file can be written by other users (run: chmod go-w on it)" });
      expect(await checkSrs(out, { pin: PIN })).toEqual({ ok: false, reason: "the SRS file can be written by other users (run: chmod go-w on it)" });
    }
    chmodSync(out, 0o644);
    // Replaced while it was being hashed (another file under the same name): the hash was of the old file.
    const replace = (): void => {
      rmSync(out);
      writeFileSync(out, "something else under the same name");
    };
    expect(await fetchSrs({ out, pin: PIN, fetch: server.fetch, ...quiet, afterExistingHashed: replace })).toEqual({ ok: false, reason: "the SRS file was replaced while it was being checked" });
    expect(readFileSync(out, "utf8")).toBe("something else under the same name");
    writeFileSync(out, CONTENT);
    expect(await checkSrs(out, { pin: PIN, afterHashed: replace })).toEqual({ ok: false, reason: "the SRS file was replaced while it was being checked" });
    // A second name for the file (a hard link) and a symbolic link are refused too; the plain file is accepted.
    writeFileSync(out, CONTENT);
    linkSync(out, path.join(dir, "other-name"));
    expect((await checkSrs(out, { pin: PIN })).ok).toBe(false);
    rmSync(path.join(dir, "other-name"));
    symlinkSync(out, path.join(dir, "link.dat"));
    expect(await checkSrs(path.join(dir, "link.dat"), { pin: PIN })).toEqual({ ok: false, reason: "the SRS path is a symbolic link (give the file itself)" });
    expect(await checkSrs(out, { pin: PIN })).toEqual({ ok: true });
    expect(await fetchSrs({ out, pin: PIN, fetch: server.fetch, ...quiet })).toEqual({ ok: true, file: out, alreadyPresent: true });
    expect(server.calls).toHaveLength(0);
  });

  it.skipIf(typeof process.getuid !== "function" || process.getuid() === 0 || statSync("/tmp").uid === process.getuid())("refuses a directory that belongs to another user", async () => {
    const server = serverOf([body(CONTENT)]);
    const refused = await fetchSrs({ out: path.join("/tmp", `poc-srs-test-${process.pid}.dat`), pin: PIN, fetch: server.fetch, ...quiet });
    expect(refused.ok ? "" : refused.reason).toMatch(/is not owned by this user/);
    expect(server.calls).toHaveLength(0);
  });

  it("holds the real pin when none is injected: a small file is never accepted as the SRS", async () => {
    const out = path.join(dir, "srs.dat");
    const server = serverOf([body(CONTENT)]);
    const result = await fetchSrs({ out, fetch: server.fetch, retries: 0, ...quiet });
    expect(result).toEqual({ ok: false, reason: `downloaded ${CONTENT.byteLength} bytes, expected ${SRS_PIN.bytes}` });
    expect(server.calls[0]?.range).toBe(`bytes=0-${SRS_PIN.bytes - 1}`);
    expect(existsSync(out)).toBe(false);
  });
});

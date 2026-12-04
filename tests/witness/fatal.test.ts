/**
 * Fatal conditions (review round 1): an executor group not confirmed gone, and store writes whose durability is
 * unknown (rename done, directory fsync failed). The gateway fences the scheduler (no queued job runs), turns
 * admission off and asks the service to exit; restart recovery (5.3) then decides from what is on disk. Also the
 * eviction crash boundary (tombstone written, bundle not yet unlinked).
 */
import { afterEach, describe, expect, it } from "vitest";

import { fsHooks } from "../../packages/runtime/src/fsutil.js";
import { parseExecutionView } from "../../packages/protocol/src/witness.js";
import { Harness, type Purchase } from "./harness.js";

const originalFsyncDir = fsHooks.fsyncDir;
const harnesses: Harness[] = [];
afterEach(async () => {
  fsHooks.fsyncDir = originalFsyncDir;
  for (const h of harnesses.splice(0)) await h.scheduler.drain();
});

async function setup(capacity = 4): Promise<Harness> {
  const h = new Harness();
  harnesses.push(h);
  await h.started(capacity);
  return h;
}

/** Occupies the scheduler's single runner until the returned function is called. */
function hold(h: Harness): () => void {
  const ticket = h.scheduler.reserve("live") as { ticket: string };
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => (unblock = resolve));
  h.scheduler.enqueue(ticket.ticket, () => gate);
  return () => {
    unblock();
    h.scheduler.release(ticket.ticket);
  };
}

async function state(h: Harness, p: Purchase): Promise<string> {
  const parsed = parseExecutionView((await h.get(p)).body);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.value.state;
}

function failExecutionsDirSync(h: Harness): void {
  fsHooks.fsyncDir = (dir: string) => {
    if (dir === h.store.executionsDir) throw new Error("EIO");
    originalFsyncDir(dir);
  };
}

describe("fatal stop", () => {
  it("an executor cleanup failure fences the scheduler: queued executions do not run; restart recovery runs each once", async () => {
    const h = await setup();
    const release = hold(h);
    const p = h.purchase();
    const q = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    expect((await h.post(q, await h.request(q))).status).toBe(202);
    h.gateway.cleanupFailed();
    release();
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    expect(h.fatals).toEqual(["executor_cleanup_failed"]);
    expect(h.scheduler.fenced).toBe(true);
    const r = h.purchase();
    expect((await h.post(r, await h.request(r))).status).toBe(503);

    // The service exits; the unit restarts into recovery (same boot, the old pid is gone).
    await h.started();
    // R's polling GETs bring the owners' credentials back (never stored on S).
    await h.get(p);
    await h.get(q);
    await h.scheduler.drain();
    expect(await state(h, p)).toBe("bundle_ready");
    expect(await state(h, q)).toBe("bundle_ready");
    expect(h.runs("executor-session")).toHaveLength(2);
  });

  it("admission publication with unknown durability: no 'nothing published' answer, no orphaned admission", async () => {
    const h = await setup();
    const p = h.purchase();
    failExecutionsDirSync(h);
    const answer = await h.post(p, await h.request(p));
    expect([answer.status, (answer.body as { error: string }).error]).toEqual([503, "admission_off"]);
    expect(h.fatals).toEqual(["store_durability_unknown"]);
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    fsHooks.fsyncDir = originalFsyncDir;

    await h.started();
    await h.get(p);
    await h.scheduler.drain();
    // The record survived here, so recovery re-queues it: exactly one session.
    expect(await state(h, p)).toBe("bundle_ready");
    expect(h.runs("executor-session")).toHaveLength(1);
  });

  it("the started latch with unknown durability: no spawn; after restart the execution is failed{interrupted}, never re-run", async () => {
    const h = await setup();
    const release = hold(h);
    const p = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    failExecutionsDirSync(h);
    release();
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    expect(h.fatals).toEqual(["store_durability_unknown"]);
    expect(h.store.read(p.paymentId)?.state).toBe("started");
    fsHooks.fsyncDir = originalFsyncDir;

    await h.started();
    await h.scheduler.drain();
    expect(await state(h, p)).toBe("failed");
    expect(h.runs()).toEqual([]);
    expect(h.leaks()).toEqual([]);
  });

  it("a terminal publication with unknown durability fences instead of leaking a ticket into a running gateway", async () => {
    const h = await setup();
    h.control({ sessionExit: 3 });
    const release = hold(h);
    const p = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    // Let `started` publish normally, then fail the terminal write's directory sync.
    let writes = 0;
    fsHooks.fsyncDir = (dir: string) => {
      if (dir === h.store.executionsDir && (writes += 1) > 1) throw new Error("EIO");
      originalFsyncDir(dir);
    };
    release();
    await h.scheduler.drain();
    expect(h.runs("executor-session")).toHaveLength(1);
    expect(h.fatals).toEqual(["store_durability_unknown"]);
    expect(h.scheduler.fenced).toBe(true);
    expect(h.gateway.admissionOn).toBe(false);
  });
});

describe("fatal stop reaches in-flight work (review round 2)", () => {
  it("a job dispatched but not yet started does not run after a fence", async () => {
    const h = await setup();
    let ran = false;
    const ticket = h.scheduler.reserve("live") as { ticket: string };
    h.scheduler.enqueue(ticket.ticket, async () => {
      ran = true;
    });
    h.scheduler.fence();
    await h.scheduler.drain();
    expect(ran).toBe(false);
  });

  it("cleanup failure reported by the running executor: no terminal write, no prove, directory and ticket left for recovery", async () => {
    const h = await setup();
    h.control({ sessionSleepMs: 600 });
    const p = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    while (h.runs("executor-session").length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    h.gateway.cleanupFailed();
    await h.scheduler.drain();
    expect(h.store.read(p.paymentId)?.state).toBe("started");
    expect(h.runs("executor-prove")).toEqual([]);
    expect(h.files(h.runDir).length).toBeGreaterThan(0);
    expect(h.scheduler.outstanding).toBe(1);
    // Restart: containment-checked recovery ends it interrupted and removes the plaintext.
    await h.started();
    expect(await state(h, p)).toBe("failed");
    expect(h.files(h.runDir)).toEqual([]);
  });

  it("a fatal stop while the session-start facts read is pending: nothing spawned, nothing touched", async () => {
    const h = await setup();
    const release = hold(h);
    const p = h.purchase();
    expect((await h.post(p, await h.request(p))).status).toBe(202);
    let open!: () => void;
    h.facts.gate = new Promise<void>((resolve) => (open = resolve));
    release();
    while (h.facts.reads < 2) await new Promise((resolve) => setTimeout(resolve, 10));
    h.gateway.cleanupFailed();
    open();
    h.facts.gate = undefined;
    await h.scheduler.drain();
    expect(h.runs()).toEqual([]);
    expect(h.store.read(p.paymentId)?.state).toBe("admitted");
    expect(h.files(h.runDir)).toEqual([]);
  });
});

describe("eviction crash boundary", () => {
  it("bundle files of a failed record (crash between bundle and digest publication) are removed by the sweep", async () => {
    const h = await setup();
    h.control({ sessionExit: 2 });
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    expect(h.store.read(p.paymentId)?.state).toBe("failed");
    h.store.writeBundle(p.paymentId, Buffer.from('{"orphan":1}'));
    h.gateway.evict();
    expect(h.store.hasBundleFiles(p.paymentId)).toBe(false);
  });

  it("a tombstone whose bundle file was not yet unlinked is completed by the next sweep", async () => {
    const h = await setup();
    const p = h.purchase();
    await h.post(p, await h.request(p));
    await h.scheduler.drain();
    const record = h.store.read(p.paymentId)!;
    // Crash after the tombstone, before the unlink.
    h.store.write({ ...record, bundle: { sha256: record.bundle!.sha256, bytes: record.bundle!.bytes, evictedAtMs: Date.now() } });
    expect(h.store.hasBundleFiles(p.paymentId)).toBe(true);
    h.gateway.evict();
    expect(h.store.hasBundleFiles(p.paymentId)).toBe(false);
    const view = parseExecutionView((await h.get(p)).body);
    expect(view.ok && view.value.bundle?.kept).toBe(false);
  });
});

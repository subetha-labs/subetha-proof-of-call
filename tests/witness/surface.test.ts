/**
 * The HTTP surface (4.1), slots (4.5), the scheduler's ticket contract, and the unit-level containment check (5.3
 * step 1).
 */
import { createHash } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { parseExecutionView } from "../../packages/protocol/src/witness.js";
import { cgroupContainment } from "../../witness/src/containment.js";
import { slotTokenMatches } from "../../witness/src/gateway.js";
import { startWitnessServer } from "../../witness/src/http.js";
import { witnessFromEnv } from "../../witness/src/main.js";
import { FifoScheduler } from "../../witness/src/scheduler.js";
import { Harness, PRINCIPAL } from "./harness.js";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0)) await step();
});

async function served(h: Harness): Promise<string> {
  const server: Server = await startWitnessServer(h.gateway, { port: 0, host: "127.0.0.1", allowedHosts: ["witness.test"] });
  cleanup.push(async () => {
    await h.scheduler.drain();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** `fetch` cannot set Host; this can. */
function call(base: string, pathname: string, options: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<{ status: number; headers: Record<string, unknown>; json: unknown }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${pathname}`, { method: options.method ?? "GET", headers: options.headers ?? {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        let json: unknown;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

describe("HTTP surface", () => {
  it("routes, Host allowlist, content type, body limit; a full POST then GET round trip", async () => {
    const h = new Harness();
    await h.started();
    const base = await served(h);
    const hostHeader = { host: "witness.test" };
    expect((await call(base, "/v1/witness", { headers: { host: "evil.test" } })).status).toBe(421);
    const described = await call(base, "/v1/witness", { headers: hostHeader });
    expect(described.status).toBe(200);
    expect(described.headers["cache-control"]).toBe("no-store");
    expect((await call(base, "/v1/nothing", { headers: hostHeader })).status).toBe(404);
    expect((await call(base, "/v1/witness?x=1", { headers: hostHeader })).status).toBe(400);

    const p = h.purchase();
    const auth = { ...hostHeader, "x-router-principal": p.owner.principalId, authorization: `Bearer ${p.owner.token}`, "x-router-owner-key": p.owner.ownerKey };
    const body = await h.request(p);
    expect((await call(base, "/v1/executions", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body })).status).toBe(400);
    expect((await call(base, "/v1/executions", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: Buffer.alloc(70 * 1024, 0x20) })).status).toBe(413);
    const posted = await call(base, "/v1/executions", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body });
    expect(posted.status).toBe(202);
    await h.scheduler.drain();
    const got = await call(base, `/v1/executions/${encodeURIComponent(p.paymentId)}`, { headers: auth });
    expect(got.status).toBe(200);
    const view = parseExecutionView(got.json);
    expect(view.ok && view.value.state).toBe("bundle_ready");
    const missing = await call(base, `/v1/executions/${encodeURIComponent(p.paymentId)}`, { headers: { ...hostHeader, "x-router-principal": "judge" } });
    expect(missing.status).toBe(401);
  });
});

describe("slots (4.5)", () => {
  async function slotGateway(): Promise<Harness> {
    const h = new Harness();
    h.config = { slotPrincipals: { [PRINCIPAL.principalId]: createHash("sha256").update(PRINCIPAL.token).digest("hex") }, slotTtlMs: 60_000 };
    await h.started(2);
    cleanup.push(() => h.scheduler.drain());
    return h;
  }
  const slotBody = (profileId: string, requestId: string) => Buffer.from(JSON.stringify({ version: "subetha-exec-slot-v1", profileId, requestId }));
  const auth = { principal: PRINCIPAL.principalId, authorization: `Bearer ${PRINCIPAL.token}` };

  it("the slot token is checked against its configured sha256 in constant time; a wrong token is unauthorized", async () => {
    const digest = createHash("sha256").update("token-a").digest("hex");
    expect(slotTokenMatches("token-a", digest)).toBe(true);
    expect(slotTokenMatches("token-a", digest.toUpperCase())).toBe(true);
    expect(slotTokenMatches("token-b", digest)).toBe(false);
    for (const bad of ["", "zz", digest.slice(2), `${digest}00`]) expect(slotTokenMatches("token-a", bad)).toBe(false);
    const h = await slotGateway();
    const p = h.purchase();
    const facts = h.facts.purchases.get(p.paymentId)!.facts;
    const wrong = h.gateway.postSlot(slotBody(facts.profileId, facts.requestId), { ...auth, authorization: `Bearer ${PRINCIPAL.token}x` }, "1.1.1.1");
    expect([wrong.status, (wrong.body as { error: string }).error]).toEqual([401, "unauthorized"]);
    expect(h.gateway.postSlot(slotBody(facts.profileId, facts.requestId), auth, "1.1.1.1").status).toBe(201);
  });

  it("a bound slot carries its ticket into the admitted record; a mismatched binding is refused", async () => {
    const h = await slotGateway();
    const p = h.purchase();
    const facts = h.facts.purchases.get(p.paymentId)!.facts;
    const slot = h.gateway.postSlot(slotBody(facts.profileId, facts.requestId), auth, "1.1.1.1");
    expect(slot.status).toBe(201);
    const slotId = (slot.body as { slotId: string }).slotId;
    expect(h.scheduler.outstanding).toBe(1);
    // At most one outstanding slot per principal.
    expect(h.gateway.postSlot(slotBody(facts.profileId, facts.requestId), auth, "1.1.1.1").status).toBe(429);

    const q = h.purchase();
    const wrong = await h.post(q, await h.request(q, { slotId }));
    expect([wrong.status, (wrong.body as { error: string }).error]).toEqual([409, "slot_mismatch"]);
    const ok = await h.post(p, await h.request(p, { slotId }));
    expect(ok.status).toBe(202);
    // The slot's ticket moved into the record: no second unit was taken.
    expect(h.scheduler.outstanding).toBe(1);
    await h.scheduler.drain();
    expect(h.scheduler.outstanding).toBe(0);
    const reuse = await h.post(q, await h.request(q, { slotId }));
    expect((reuse.body as { error: string }).error).toBe("slot_mismatch");
  });
  it("unknown principals and wrong tokens are refused; expired slots release their ticket", async () => {
    const h = await slotGateway();
    const body = slotBody("price-feed", `dlg-t-1-${"a".repeat(32)}`);
    expect(h.gateway.postSlot(body, { principal: "someone", authorization: "Bearer x" }, "1.1.1.1").status).toBe(401);
    expect(h.gateway.postSlot(body, { principal: PRINCIPAL.principalId, authorization: "Bearer wrong" }, "1.1.1.1").status).toBe(401);
    expect(h.gateway.postSlot(body, { principal: "constructor", authorization: "Bearer x" }, "1.1.1.1").status).toBe(401);
    expect(h.gateway.postSlot(Buffer.from('{"version":"subetha-exec-slot-v1","profileId":"p","requestId":"short"}'), auth, "1.1.1.1").status).toBe(400);
    expect(h.gateway.postSlot(body, auth, "1.1.1.1").status).toBe(201);
    expect(h.scheduler.outstanding).toBe(1);
    h.offsetMs = 61_000;
    h.gateway.sweepSlots();
    expect(h.scheduler.outstanding).toBe(0);
  });
});

describe("scheduler ticket contract", () => {
  it("reserve up to capacity, never refuse a ticketed job, run one at a time in order, stop admission", async () => {
    const s = new FifoScheduler({ capacity: 2 });
    const a = s.reserve("witness");
    const b = s.reserve("live");
    expect(s.reserve("witness")).toBe("full");
    const order: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const job = (name: string) => async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push(name);
      running -= 1;
    };
    s.enqueue((a as { ticket: string }).ticket, job("a"));
    s.enqueue((b as { ticket: string }).ticket, job("b"));
    expect(() => s.enqueue("not-a-ticket", job("c"))).toThrow();
    await s.drain();
    expect(order).toEqual(["a", "b"]);
    expect(maxRunning).toBe(1);
    s.release((a as { ticket: string }).ticket);
    s.stopAdmission();
    expect(s.reserve("witness")).toBe("full");
    expect(s.reserveRecovered()).not.toBe("full");
  });
});

describe("wiring from the environment", () => {
  it("names a missing variable (never a value), and builds a gateway that starts with admission off by default", async () => {
    const h = new Harness();
    const env = {
      WITNESS_ORIGIN: "https://witness.example.com",
      WITNESS_ROUTER_RECIPIENT: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
      WITNESS_DATA_DIR: h.dataDir,
      WITNESS_TMP_DIR: h.runDir,
      SUBETHA_ZKTLS_DELIVERY_BIN: process.execPath,
      SUBETHA_ZKTLS_SRS_DAT: h.controlFile,
      WITNESS_SLOT_PRINCIPALS: JSON.stringify({ judge: "0".repeat(64) }),
    };
    expect(() => witnessFromEnv({ ...env, WITNESS_ORIGIN: "" }, { facts: h.facts })).toThrow("witness: set WITNESS_ORIGIN");
    expect(() => witnessFromEnv({ ...env, WITNESS_CAPACITY: "0" }, { facts: h.facts })).toThrow("WITNESS_CAPACITY");
    expect(() => witnessFromEnv(env)).toThrow("witness: set WITNESS_ROUTER_FACTS_PORT");
    expect(() => witnessFromEnv({ ...env, WITNESS_ROUTER_FACTS_PORT: "x" })).toThrow("facts port");
    const built = witnessFromEnv(env, { facts: h.facts, containment: () => ({ ok: true }) });
    expect((await built.gateway.start()).ok).toBe(true);
    expect(built.gateway.admissionOn).toBe(false);
    await built.gateway.stop();
  });
});

describe("containment check (5.3 step 1)", () => {
  const fs = (procs: string | Error, cgroup = "0::/system.slice/proof-of-call-live.service\n") => ({
    pid: 100,
    cgroupRoot: "/sys/fs/cgroup",
    readFile: (file: string) => {
      if (file === "/proc/self/cgroup") return cgroup;
      if (file === "/sys/fs/cgroup/system.slice/proof-of-call-live.service/cgroup.procs") {
        if (procs instanceof Error) throw procs;
        return procs;
      }
      throw new Error("unexpected file");
    },
  });
  it("passes only when the unit's group holds just this process", () => {
    expect(cgroupContainment(fs("100\n"))()).toEqual({ ok: true });
    expect(cgroupContainment(fs("100\n101\n"))()).toEqual({ ok: false, reason: "cgroup_not_alone" });
    expect(cgroupContainment(fs("101\n"))()).toEqual({ ok: false, reason: "cgroup_not_alone" });
    expect(cgroupContainment(fs(new Error("EACCES")))()).toEqual({ ok: false, reason: "cgroup_unreadable" });
    expect(cgroupContainment(fs("100\n", "1:name=systemd:/x\n"))()).toEqual({ ok: false, reason: "cgroup_unreadable" });
    expect(cgroupContainment(fs("", "0::/system.slice/proof-of-call-live.service\n"))()).toEqual({ ok: false, reason: "cgroup_unreadable" });
  });
  it("accepts this process's own descendants (the esbuild service tsx starts), and nothing whose ancestry does not reach it", () => {
    const withStats = (procs: string, stats: Record<number, string>) => {
      const base = fs(procs);
      return {
        ...base,
        readFile: (file: string) => {
          const match = /^\/proc\/([0-9]+)\/stat$/.exec(file);
          if (match !== null) {
            const stat = stats[Number(match[1])];
            if (stat === undefined) throw new Error("ENOENT");
            return stat;
          }
          return base.readFile(file);
        },
      };
    };
    // A child (ppid 100) and a grandchild whose command name holds a space and parentheses.
    expect(cgroupContainment(withStats("100\n101\n102\n", { 101: "101 (esbuild) S 100 1 1", 102: "102 (a) (b c) S 101 1 1" }))()).toEqual({ ok: true });
    // A leftover of a previous instance: re-parented to init (or a subreaper), not ours.
    expect(cgroupContainment(withStats("100\n103\n", { 103: "103 (delivery) S 1 1 1" }))()).toEqual({ ok: false, reason: "cgroup_not_alone" });
    expect(cgroupContainment(withStats("100\n104\n", { 104: "104 (node) S 999 1 1", 999: "999 (supervise) S 1 1 1" }))()).toEqual({ ok: false, reason: "cgroup_not_alone" });
    // Ancestry that cannot be read fails closed.
    expect(cgroupContainment(withStats("100\n105\n", {}))()).toEqual({ ok: false, reason: "cgroup_not_alone" });
    // This process itself must be in the group.
    expect(cgroupContainment(withStats("101\n", { 101: "101 (esbuild) S 100 1 1" }))()).toEqual({ ok: false, reason: "cgroup_not_alone" });
  });
});

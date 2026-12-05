/**
 * Lane W plugged into lane R, end to end on this machine: the real worker service (lane W) on a loopback TLS server
 * with a throwaway certificate, reached through the pinned transport; a fake ENS resolution port that returns its
 * endpoint and a throwaway signer address; the requester's hire orchestrator (lane R) with the gateway double.
 * hire → signed acceptance checked against the resolved address → one paid call through the witness → supply →
 * signed answer checked → audit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hireEns, resolveWorkerView, type EnsResolutionPort, type WorkerConnection } from "../../agents/requester/src/hire-ens.js";
import { readHire, type HireApi } from "../../agents/requester/src/hire.js";
import { quoteFirstValues, scriptedBrain } from "../../agents/worker/src/agent.js";
import { DEFAULT_LIMITS } from "../../agents/worker-service/src/config.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

const NAME = "research.subetha-agents.eth";
const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
const tls = makeTestCert();

interface HostedWorker {
  readonly signer: IdentitySigner;
  readonly endpoint: string;
  readonly service: WorkerService;
  readonly store: TaskStore;
  /** POST requests received (MCP initialization, notifications and tool calls). */
  accepts: number;
  /** Answers 503 to every POST after this many. */
  downAfterPosts?: number;
}

let port = 0;
let server: HttpsServer;
const hosted = new Map<string, HostedWorker>();
const worlds: World[] = [];
const dirs: string[] = [];
const destinations: string[] = [];
let dnsLookups = 0;

/** One loopback TLS server; the request path picks the worker service (`/a/mcp`, `/b/mcp`). */
function hostWorker(prefix: string, world: World): HostedWorker {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-ens-hire-worker-"));
  dirs.push(dir);
  const store = new TaskStore(dir);
  store.open();
  const signer = signerFromPrivateKey(generatePrivateKey());
  const endpoint = `https://${TEST_HOSTNAME}/${prefix}/mcp`;
  const service = new WorkerService({ store, signer, own: { endpoint, ensNames: [NAME] }, brainFor: (task) => scriptedBrain(task.apis.map((api) => ({ call: api.id })), (outcomes) => quoteFirstValues(outcomes)), brainName: "scripted", limits: DEFAULT_LIMITS, now: world.now });
  const entry: HostedWorker = { signer, endpoint, service, store, accepts: 0 };
  hosted.set(prefix, entry);
  return entry;
}

/** The fake ENS port: whatever `current` says, re-read on every call (a fresh resolution per hire). */
let current: EnsSnapshot;
let resolutions = 0;
const resolve: EnsResolutionPort = async (name) => {
  resolutions += 1;
  return name === NAME ? { ok: true, snapshot: current } : { ok: false, reason: "ens_name_not_found", ensName: name };
};
const snapshotOf = (worker: HostedWorker, address = worker.signer.address): EnsSnapshot => ({ ensName: NAME, chainId: 11155111, address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: worker.endpoint } });

const connection = (): WorkerConnection => ({
  // The loopback test server is let through the classifier here only; production uses the real one.
  pin: {
    resolve: async () => {
      dnsLookups += 1;
      return [{ address: "127.0.0.1", family: 4 }];
    },
    isForbidden: () => false,
  },
  fetch: { port, ca: tls.cert, onConnect: (remote) => destinations.push(remote) },
});

async function newHireWorld(): Promise<World> {
  const world = newWorld();
  worlds.push(world);
  await withGateway(world);
  return world;
}

const hire = (world: World, port: EnsResolutionPort = resolve) =>
  hireEns(
    {
      router: world.router,
      lab: world.lab,
      transport: world.transport!,
      resolve: port,
      connection: connection(),
      now: world.now,
      // Virtual time for the requester, a short real wait so the worker's brain can run.
      sleep: async (ms) => {
        world.clock += Math.max(ms, 1);
        await new Promise((done) => setTimeout(done, 5));
      },
    },
    { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", name: NAME, requester: world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 60_000 },
  );

let world: World;
beforeEach(async () => {
  world = await newHireWorld();
  resolutions = 0;
  dnsLookups = 0;
  destinations.length = 0;
  server = createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    const prefix = (request.url ?? "").split("/")[1] ?? "";
    const target = hosted.get(prefix);
    if (target === undefined) {
      response.statusCode = 404;
      response.end();
      return;
    }
    if (request.method === "POST") target.accepts += 1;
    if (target.downAfterPosts !== undefined && request.method === "POST" && target.accepts > target.downAfterPosts) {
      response.statusCode = 503;
      response.end();
      return;
    }
    // The service itself listens on `/mcp` (a reverse proxy in front of it would map the public path the same way).
    request.url = (request.url ?? "").slice(prefix.length + 1);
    workerRequestListener({ service: target.service, access: workerAccessOf(target.endpoint, port, [`${TEST_HOSTNAME}:${port}`]) })(request, response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  for (const entry of hosted.values()) {
    entry.service.stop();
    entry.store.close();
  }
  hosted.clear();
  for (const each of worlds.splice(0)) await each.cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ENS hire end to end (lane W in lane R)", () => {
  it("resolve → signed acceptance → one paid call → supply → signed answer verified → audit", async () => {
    const worker = hostWorker("a", world);
    current = snapshotOf(worker);
    const result = await hire(world);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ended).toBe("done");
    // The resolution snapshot is in the hire record, with the pinned address.
    expect(result.record.worker).toEqual({ kind: "ens", ensName: NAME, chainId: 11155111, address: worker.signer.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: worker.endpoint }, pinnedAddress: "127.0.0.1" });
    expect(result.record.acceptance?.valid).toBe(true);
    expect(result.record.result).toMatchObject({ valid: true });
    expect(result.verdict?.worker).toEqual({ ensName: NAME, address: worker.signer.address, block: "7000000", acceptanceValid: true, answerSignatureValid: true });
    expect(result.verdict?.summary).toMatchObject({ paidCalls: 1, verifiedCalls: 1, quotes: "all_matched" });
    expect(result.record.supplied).toHaveLength(1);
    expect(result.record.supplied[0]).toMatchObject({ seq: 1, outcome: "verified", callNumber: 1 });
    expect(world.router.counts.purchase).toBe(1);
    // One resolution, one DNS lookup; every connection went to the pinned address.
    expect(resolutions).toBe(1);
    expect(dnsLookups).toBe(1);
    expect(destinations.length).toBeGreaterThan(4);
    expect(new Set(destinations)).toEqual(new Set(["127.0.0.1"]));

    const { auditTask } = await import("../../agents/requester/src/audit.js");
    const audited = await auditTask({ lab: world.lab }, { home: world.home });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;
    expect(audited.report.disagreements).toBe(0);
    expect(audited.report.hire).toMatchObject({ acceptanceValid: true, answerSignatureValid: true, suppliedDigestsMatch: true });
  });

  it("an ENS address that is not the worker's key: refused before any quote", async () => {
    const worker = hostWorker("a", world);
    current = snapshotOf(worker, privateKeyToAccount(generatePrivateKey()).address);
    const result = await hire(world);
    expect(result.ok && result.ended).toBe("worker_not_authenticated");
    expect({ quote: world.router.counts.quote, sign: world.router.counts.sign, purchase: world.router.counts.purchase }).toEqual({ quote: 0, sign: 0, purchase: 0 });
    expect(world.gateway!.counts.posts).toBe(0);
    expect(readHire(world.home)?.acceptance?.valid).toBe(false);
  });

  it("a changed endpoint in ENS: the next hire resolves again and uses it; the earlier hire's snapshot is unchanged", async () => {
    const first = hostWorker("a", world);
    current = snapshotOf(first);
    const one = await hire(world);
    expect(one.ok && one.ended).toBe("done");
    const acceptsAtFirst = first.accepts;

    const other = await newHireWorld();
    const second = hostWorker("b", other);
    current = snapshotOf(second);
    const two = await hire(other);
    expect(two.ok && two.ended).toBe("done");
    expect(resolutions).toBe(2);
    expect(readHire(other.home)?.worker).toMatchObject({ address: second.signer.address, endpoints: { mcp: second.endpoint } });
    expect(two.ok && two.verdict?.worker).toMatchObject({ address: second.signer.address, acceptanceValid: true, answerSignatureValid: true });
    expect(second.accepts).toBeGreaterThan(0);
    expect(first.accepts).toBe(acceptsAtFirst);
    // Resuming the first hire never resolves again: its record keeps the first snapshot.
    const again = await hire(world);
    expect(again.ok && again.ended).toBe("done");
    expect(resolutions).toBe(2);
    expect(readHire(world.home)?.worker).toMatchObject({ address: first.signer.address, endpoints: { mcp: first.endpoint } });
  });

  it("two starts of the same hire racing: the late one continues the recorded snapshot, never the endpoint it resolved", async () => {
    const recordedWorker = hostWorker("b", world);
    const lateWorker = hostWorker("a", world);
    // The early start resolves B and is cut off right after B's signed acceptance (initialize, initialized, accept_task).
    recordedWorker.downAfterPosts = 3;
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    const late: EnsResolutionPort = async () => {
      await held;
      return { ok: true, snapshot: snapshotOf(lateWorker) };
    };
    const lateRun = hire(world, late);
    current = snapshotOf(recordedWorker);
    const early = await hire(world);
    expect(early.ok && early.ended).toBe("worker_gone");
    expect(readHire(world.home)?.acceptance?.valid).toBe(true);
    release();
    const continued = await lateRun;
    expect(continued.ok && continued.ended).toBe("worker_gone");
    expect(lateWorker.accepts).toBe(0);
    expect(readHire(world.home)?.worker).toMatchObject({ address: recordedWorker.signer.address, endpoints: { mcp: recordedWorker.endpoint } });
    expect(world.router.counts.quote).toBe(0);
  });

  it("a resolved endpoint on a forbidden address is refused before the worker is contacted or anything recorded", async () => {
    const worker = hostWorker("a", world);
    current = snapshotOf(worker);
    const refused = await hireEns(
      { router: world.router, lab: world.lab, transport: world.transport!, resolve, connection: { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }] } }, now: world.now, sleep: world.sleep },
      { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", name: NAME, requester: world.payer, instruction: "Report the ETH reference price.", apis: [API] },
    );
    expect(refused).toEqual({ ok: false, reason: "endpoint_address_forbidden" });
    expect(worker.accepts).toBe(0);
    expect(readHire(world.home)).toBeUndefined();
  });

  it("resolve_worker shows the snapshot read-only; an unknown name is a fixed refusal", async () => {
    const worker = hostWorker("a", world);
    current = snapshotOf(worker);
    const view = await resolveWorkerView(resolve, NAME);
    expect(view).toMatchObject({ ok: true, value: { ensName: NAME, address: worker.signer.address, blockNumber: "7000000", endpoints: { mcp: worker.endpoint }, agentContext: { untrusted: true, text: "research worker" } } });
    expect(worker.accepts).toBe(0);
    expect(await resolveWorkerView(resolve, "nobody.eth")).toMatchObject({ ok: false, error: "ens_name_not_found" });
  });
});

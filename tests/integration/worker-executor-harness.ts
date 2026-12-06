/**
 * WE1 (specs/worker-executor-tasks.md, section 5, "WE1 — Integration on doubles"; design 13): the pieces of the
 * worker-executor increment put together.
 *
 * `startWeWorld()` builds, in THIS process:
 *  - the REAL witness: `WitnessGateway` with its session store, execution store, the grant store and the grant limits
 *    of the worker-executor mode, at a given stage of both executor modes, served on a loopback listener through the
 *    real `witnessHandler` (which mounts the grant routes) and the real upgrade handlers of both fronts
 *    (`verifierUpgradeHandler`, `grantUpgradeHandler`). Optionally a TLS terminator in front of that listener, whose
 *    origin (`https://127.0.0.1:<port>`) is then the witness origin every party uses;
 *  - the gateway's Router facts from the B1 `FactsDouble`, filled from what the requester itself recorded for the
 *    purchase (call record and final order), as the Router would know it (E1's rule, here for every requester home
 *    under the world's root);
 *  - a counting Verifier double (`LineVerifier` of E1: the lines of `fake-executor.mjs`);
 *  - the lane R world (`tests/requester-remote/world.ts`: the Router double, the lab double, a funding key generated per
 *    run, a requester home with its mandate) and its clock, which is the clock of the gateway, the worker and the
 *    worker's runner too (one virtual clock);
 *  - the REAL worker service (`WorkerService` + `WorkerExecutor` + `ExecutionStore` + `TaskStore`) behind its real MCP
 *    listener over TLS on loopback, with the REAL runner (`createRunner` over the committed `startGated`,
 *    `confirmGroupGone`, `startForwarder` and `attachGrantee`) and a FAKE `delivery`: WK3's stand-in, an executable
 *    that runs the committed `fake-executor.mjs` (this file's `STAND_IN_SOURCE` adds what the real binary also writes:
 *    `executor/private/oracle.json`, and the response of the call as the session's plaintext, so that the worker's own
 *    copy of the response is the one the requester decrypts).
 *
 * The gateway is configured as a witness host would be for the test: both executor modes at a stage of the test's
 * choice (default: worker-executor `restricted` with the requester's payer listed, requester-executor `on`), the shared
 * pause file, and the witness-executor path's slot principal (the shared principal of the world), so the inherited
 * modes run against the same gateway.
 *
 * Counters (all OUTSIDE the code under test): requests by route at the witness listener (`counts`), every grant
 * registration, grantee attach and payer attach with the gateway's answer (`registrations`, `granteeAttaches`,
 * `payerAttaches`: wrappers around the gateway instance's methods, which record and pass through), the gateway's dials,
 * the Verifier double's accepts, the B1 facts double's reads, the Router double's quotes / inbound signatures /
 * purchases (`r.router.counts`, `purchased`), the worker service's three execution tools (`worker.calls`: a wrapper
 * that records and passes through; the test may hold the hand-over's answer or rewrite a state answer to stand for a
 * lost answer or another worker), the runner's attach calls and supervisor starts, the stand-in's own counter file (one
 * line per binary start) and environment dump.
 *
 * Test-only stand-ins, stated: the run root is an ordinary directory and the executor's storage check answers "capped"
 * (the capped filesystem is WK3's, on a mounted volume); `pinnedAs` makes the worker commit to, and its runner report,
 * a PUBLISHED pin for the stand-in where the requester (the toolkit) accepts only the published pins.
 *
 * `toolkitBench()` is WT1's wiring (`prepareRequester`, the requester core, its MCP tools) on a data directory of the
 * world, against this world's witness and worker. `useRealClock()` puts the world on the real clock, for a worker
 * service run as its own process.
 *
 * `startRpc()` serves the Router double and the clock over loopback HTTP to the kill daemon
 * (`worker-executor-kill-daemon.ts`), so that what the Router saw survives a SIGKILL of the requester. The daemon's
 * `sleep` is answered here once the worker has no call running (an explicit readiness signal, not a duration).
 *
 * The old worker (WET-13): `oldWorkerBuild()` extracts the tree of commit `deac26f` with `git archive` into a temporary
 * directory (read-only on the repository) and links this worktree's `node_modules` into it; `spawnWorkerMain()` runs
 * `agents/worker-service/src/main.ts` of either tree as its own listening process behind a TLS terminator.
 *
 * Throwaway keys only, generated per run; loopback only; no secret and no local path is written into the repository.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from "node:https";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import type { RequesterCore } from "../../agents/requester-mcp/src/core.js";
import type { PreparedRequester } from "../../packages/toolkit/src/mcp.js";
import { hireEns, type EnsHireDeps, type EnsResolutionPort, type WorkerConnection } from "../../agents/requester/src/hire-ens.js";
import { workerExecutorHireDeps } from "../../agents/requester/src/hire-transport.js";
import type { HireApi, HireResult } from "../../agents/requester/src/hire.js";
import { readLedger, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import type { RequesterTransport } from "../../agents/requester/src/transport-local.js";
import { httpGrantWitnessAccess, type GrantWitnessAccess } from "../../agents/requester/src/worker-execution-port.js";
import { quoteFirstValues, scriptedBrain } from "../../agents/worker/src/agent.js";
import { startForwarder } from "../../agents/requester/src/forwarder.js";
import { attachGrantee } from "../../agents/worker-service/src/attach-client.js";
import { DEFAULT_LIMITS } from "../../agents/worker-service/src/config.js";
import { ExecutionStore } from "../../agents/worker-service/src/execution-store.js";
import { executorBoundsV1, WorkerExecutor, type CallRunner, type ExecutorConfig } from "../../agents/worker-service/src/executor.js";
import { workerAccessOf, workerRequestListener } from "../../agents/worker-service/src/mcp.js";
import { createRunner } from "../../agents/worker-service/src/runner.js";
import { taskViewOf, WorkerService } from "../../agents/worker-service/src/service.js";
import { TaskStore } from "../../agents/worker-service/src/store.js";
import type { EnsSnapshot } from "../../packages/identity/src/ens.js";
import { signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import { canonicalFinalOrder, GRANT_PATH, parseMandate, type PurchaseFacts } from "../../packages/protocol/src/index.js";
import { writePrivateJson as writePrivateJsonFile } from "../../packages/runtime/src/fsutil.js";
import { mandateDoc } from "../helpers.js";
import { confirmGroupGone, startGated, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";
import { ExecutorRunner } from "../../witness/src/executor.js";
import { SESSION_SOCKET_HIGH_WATER_MARK, WitnessGateway, type Answer, type AttachSessionResult, type RequesterExecutorStage, type WorkerExecutorStage } from "../../witness/src/gateway.js";
import { grantUpgradeHandler, isGrantPath } from "../../witness/src/grant-front.js";
import { GRANT_LIMITS_V1, GrantLimits, type GrantLimitValues } from "../../witness/src/grant-limits.js";
import { GrantStore } from "../../witness/src/grant-store.js";
import { witnessHandler, type WitnessHttpOptions } from "../../witness/src/http.js";
import type { Caller, WitnessRouterFacts } from "../../witness/src/router-facts.js";
import { FifoScheduler } from "../../witness/src/scheduler.js";
import { SessionStore, type SessionRecord } from "../../witness/src/session-store.js";
import { ExecutionStore as WitnessExecutionStore } from "../../witness/src/store.js";
import { verifierUpgradeHandler } from "../../witness/src/verifier-front.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { makeTestCert, TEST_HOSTNAME } from "../identity/tls-fixture.js";
import { newWorld, TARGET, type World } from "../requester-remote/world.js";
import { FactsDouble, FAKE_DELIVERY, ROUTER_RECIPIENT } from "../witness/harness.js";
import { makeStandIn, type StandIn } from "../worker-service/executor-kill-daemon.js";
import { holdsMarker, LineVerifier, markerFiles } from "./requester-executor-harness.js";

export { holdsMarker, LineVerifier, markerFiles };

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** The committed fake of the lab binary's executor commands (C1's frozen contract), run by the stand-in. */
export const FAKE_EXECUTOR = fileURLToPath(new URL("../requester-remote/fake-executor.mjs", import.meta.url));
export const ACCESS = { principalId: "witness-judge", token: "witness-token" } as const;
export const PROFILE_ID = "priv-a-x402-get";
export const NAME = "research.subetha-agents.eth";
export const ENDPOINT = `https://${TEST_HOSTNAME}/mcp`;
/** The witness's catalogue: one ordinary entry for the target the requester's mandate allows. */
export const CATALOGUE = {
  version: "catalogue-we1",
  profiles: [{ id: "eth-price", description: "Reference ETH price in USDC", host: TARGET.host, path: TARGET.path, profileId: PROFILE_ID, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }],
};
export const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };
export const INSTRUCTION = "Report the ETH reference price.";
/** What the lab double's `payer-decrypt` writes as the response; the stand-in's session plaintext is the same bytes. */
export const RESPONSE = CANARY.response;
/** The payment header of every final order the lab double builds (the single-use credential). */
export const CREDENTIAL = CANARY.bearer;

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `check` holds; a generous bound, so that a loaded machine does not fail a correct run. */
export async function waitFor(check: () => boolean | Promise<boolean>, what: string, limitMs = 60_000): Promise<void> {
  const until = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await pause(20);
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

type Undo = () => Promise<void> | void;

/** Runs every step (last registered first), each even when an earlier one failed; throws the first failure after all ran. */
export async function unwind(steps: Undo[]): Promise<void> {
  const failures: unknown[] = [];
  for (const step of steps.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}

// ---------------------------------------------------------------------------------------------------------------
// The fake `delivery`
// ---------------------------------------------------------------------------------------------------------------

/**
 * The stand-in's script: the committed `fake-executor.mjs`, unchanged, plus what the real binary writes and the fake
 * does not. When a session ends that wrote `executor/private/secret.json`:
 *  - `executor/private/oracle.json` is planted, holding the plaintext marker (the real binary's oracle file);
 *  - `secret.json` is rewritten so that its `payload_hex` is the control file's `responseHex` (the response of the call:
 *    the bytes the requester's lab double decrypts, so the worker's own copy and the requester's agree), with the
 *    marker beside it.
 * The marker also stays on the stand-in's stdout and stderr (the fake writes it there at every start).
 */
export const STAND_IN_SOURCE = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
// What the toolkit's setup and preflight ask of a delivery binary before running it (no session, no file).
if (args[0] === "capabilities") {
  process.stdout.write(JSON.stringify({ tls_modes: ["proxy"] }) + "\\n");
  process.exit(0);
}
if (args[0] === "executor-session") {
  const privateDir = path.join(args[args.indexOf("--executor-dir") + 1], "private");
  process.on("exit", () => {
    try {
      const secret = path.join(privateDir, "secret.json");
      if (!existsSync(secret)) return;
      const control = JSON.parse(readFileSync(process.env.DELIVERY_SRS_DAT, "utf8"));
      const marker = control.marker ?? "MARKER";
      writeFileSync(path.join(privateDir, "oracle.json"), JSON.stringify({ oracle: "stand-in", seen: marker }), { mode: 0o600 });
      if (typeof control.responseHex === "string") writeFileSync(secret, JSON.stringify({ payload_hex: control.responseHex, blinder: "00", seen: marker }), { mode: 0o600 });
    } catch {
      // The session's own exit code stands.
    }
  });
}
await import(${JSON.stringify(pathToFileURL(FAKE_EXECUTOR).href)});
`;

/** A stand-in `delivery` in `dir` whose session plaintext is `RESPONSE` (plus the marker), its sha256 the pin. */
export function makeWorkerStandIn(dir: string): StandIn {
  const standIn = makeStandIn(dir, { scriptSource: STAND_IN_SOURCE, marker: `WE1-PLAINTEXT-${randomBytes(6).toString("hex")}` });
  standIn.control({ responseHex: Buffer.from(RESPONSE, "utf8").toString("hex") });
  return standIn;
}

// ---------------------------------------------------------------------------------------------------------------
// TLS on loopback
// ---------------------------------------------------------------------------------------------------------------

/** A throwaway self-signed certificate for `127.0.0.1` (IP SAN), made per run with openssl. */
export function makeLoopbackCert(): { readonly key: string; readonly cert: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-we1-cert-"));
  try {
    const key = path.join(dir, "key.pem");
    const cert = path.join(dir, "cert.pem");
    const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(`openssl failed: ${made.stderr}`);
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A TLS terminator on loopback that pipes every connection to `backendPort` (what the reverse proxy does in front of a
 * service). With `publicHost`, the `Host` header of the connection's first request is presented as that host, as the
 * deployment's proxy on port 443 presents it (a test cannot listen on 443; every client request here is one request
 * per connection).
 */
export async function startTlsTerminator(credentials: { readonly key: string; readonly cert: string }, backendPort: () => number, publicHost?: string): Promise<{ readonly port: number; connections(): number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = tls.createServer({ key: credentials.key, cert: credentials.cert, ALPNProtocols: ["http/1.1"] }, (client) => {
    connections += 1;
    sockets.add(client);
    client.on("error", () => undefined);
    client.on("close", () => sockets.delete(client));
    const up = net.connect({ host: "127.0.0.1", port: backendPort() });
    sockets.add(up);
    up.on("error", () => client.destroy());
    up.on("close", () => {
      sockets.delete(up);
      client.destroy();
    });
    client.on("close", () => up.destroy());
    up.pipe(client);
    if (publicHost === undefined) {
      client.pipe(up);
      return;
    }
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) {
        if (head.length > 64 * 1024) client.destroy();
        return;
      }
      client.removeListener("data", onData);
      const text = head.subarray(0, end).toString("latin1").replace(/\r\nhost:[^\r\n]*/i, `\r\nhost: ${publicHost}`);
      up.write(Buffer.concat([Buffer.from(text, "latin1"), head.subarray(end)]));
      client.pipe(up);
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------------------------------------------

export type Route = "describe" | "register" | "grant_view" | "grantee_attach" | "session_attach" | "session_view" | "execution" | "slot" | "other";

export interface WeWorldOptions {
  /** `WITNESS_WORKER_EXECUTOR` (default `restricted`, today's highest stage, with the requester's payer listed). */
  readonly workerStage?: WorkerExecutorStage;
  /** `WITNESS_REQUESTER_EXECUTOR` (default `on`). */
  readonly requesterStage?: RequesterExecutorStage;
  /** The one allow-list of both restricted modes (default: the requester's payer). */
  readonly payers?: readonly string[];
  /** The witness origin is a TLS terminator in front of the listener (`https://127.0.0.1:<port>`). */
  readonly witnessTls?: boolean;
  /** Start the in-process worker service (default true). */
  readonly worker?: boolean;
  /** The grant limits of the gateway (default design 5.4's `GRANT_LIMITS_V1`). */
  readonly grantLimits?: GrantLimitValues;
  /** The gateway's idle timeout of a session, ms (default: the gateway's own 30 s). */
  readonly sessionIdleMs?: number;
  /**
   * The worker commits to this digest and its runner reports it for the stand-in (default: the stand-in's own
   * sha256). Used where the requester accepts only the toolkit's PUBLISHED pins (`DELIVERY_SHA256_PINS`): the stand-in
   * then stands for the pinned build. Everything else of the runner is real.
   */
  readonly pinnedAs?: string;
  /** `WITNESS_SESSION_MAX_BYTES`: the gateway's cap of the bytes forwarded per direction (default: the protocol's). */
  readonly sessionMaxBytesEachWay?: number;
  /** The worker's supply timeout, ms (default: `DEFAULT_LIMITS`, 15 min). A real timer (the service's own). */
  readonly supplyTimeoutMs?: number;
  /** How many times the worker's scripted brain asks for each API (default 1). */
  readonly brainCalls?: number;
}

export interface RegistrationSeen {
  readonly paymentId: string;
  readonly grantSha256: string;
  readonly status: number;
}

export interface GranteeAttachSeen {
  readonly paymentId: string;
  readonly ok: boolean;
  readonly code?: string;
}

export interface HostedWorker {
  readonly signer: IdentitySigner;
  readonly address: string;
  readonly service: WorkerService;
  readonly executor: WorkerExecutor;
  readonly taskStore: TaskStore;
  readonly executionStore: ExecutionStore;
  readonly standIn: StandIn;
  /** The worker's own directories: task store, execution store, run root. */
  readonly dataDir: string;
  readonly executionDir: string;
  readonly runDir: string;
  readonly port: number;
  readonly cert: string;
  /** Every line the worker service and its executor logged. */
  readonly logs: string[];
  /** Calls of the three execution tools reaching the service, in order. */
  readonly calls: { readonly tool: "reserve_execution" | "execute_call" | "execution_state"; readonly seq: number }[];
  /** The runner's attach-client calls (one per grantee attach the worker made). */
  readonly attaches: { readonly paymentId: string; result?: string }[];
  /** Every supervisor the runner started, with the binary's command. */
  readonly supervisors: { readonly command: string; readonly identity: SupervisorIdentity }[];
  /** When set, the service's answer to `execute_call` is passed on only after this promise (computed first). */
  executeHold: Promise<void> | undefined;
  /** When set, applied to every `execution_state` answer before it is sent (a worker that answers differently). */
  stateFilter: ((answer: unknown) => unknown) | undefined;
  /** When set, every `execution_state` answer is passed on only after this promise (a late answer). */
  stateHold: Promise<void> | undefined;
  /**
   * A restart of the worker service (same process here): the service, executor and stores are stopped and built again
   * over the same directories, with the same identity key, runner and listener (design 7.4 startup, the service's
   * restart rule). `service`, `executor`, `taskStore` and `executionStore` name the new objects afterwards.
   */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export interface WeWorld {
  readonly r: World;
  readonly root: string;
  readonly home: string;
  /** The witness origin every party uses. */
  readonly origin: string;
  /** The witness's own HTTP listener (the TLS terminator, if any, is in front of it). */
  readonly backendPort: number;
  /** The CA a client needs for a TLS witness origin. */
  readonly witnessCa: string | undefined;
  readonly verifier: LineVerifier;
  readonly facts: FactsDouble;
  readonly dataDir: string;
  readonly runDir: string;
  gateway: WitnessGateway;
  sessions: SessionStore;
  grants: GrantStore;
  readonly logs: string[];
  readonly dials: string[];
  readonly purchased: string[];
  /** Requests at the witness listener, by route. */
  readonly counts: Record<Route, number>;
  /** Every registration the gateway answered, with its status. */
  readonly registrations: RegistrationSeen[];
  /** Every grantee attach the gateway answered. */
  readonly granteeAttaches: GranteeAttachSeen[];
  /** Every payer attach (the requester-executor path) the gateway answered. */
  readonly payerAttaches: { readonly paymentId: string; readonly ok: boolean }[];
  /** When set, the gateway's answer to a registration is passed on only after this promise (the answer is computed first). */
  registrationHold: Promise<void> | undefined;
  /** When set, the gateway's dial hands its connected socket over only after this promise. */
  dialHold: Promise<void> | undefined;
  /** While true, every grant view read reaching the listener loses its connection before an answer (counted all the same). */
  grantViewFailing: boolean;
  /** When set, the in-process requester's `sleep` waits for it first (held between two polls; its clock does not move). */
  sleepHold: Promise<void> | undefined;
  readonly worker: HostedWorker | undefined;
  /** The witness's pause file (`WITNESS_SESSION_PAUSE_FILE`), shared by both executor modes. */
  readonly pauseFile: string;
  setPause(content: "withdraw" | "pause" | undefined): void;
  setWorkerStage(stage: WorkerExecutorStage): void;
  /** A new gateway instance on the same data directory (a process restart), served on the same listener. */
  restartGateway(): Promise<void>;
  /** The worker's ENS snapshot and the connection that reaches its TLS listener. */
  snapshot(): EnsSnapshot;
  connection(): WorkerConnection;
  /** The requester's client of the witness's grant routes (HTTP, or HTTPS with the world's CA). */
  witnessAccess(): GrantWitnessAccess;
  /** The two `HireDeps` members of this mode, with the world's pins and clock. */
  modeDeps(sleep?: (ms: number) => Promise<void>): ReturnType<typeof workerExecutorHireDeps>;
  /** The requester's `sleep`: once the worker has no call running, the clock advances by `ms`. */
  sleep(ms: number): Promise<void>;
  /** Runs (or resumes) the hire of `home` in this mode, in THIS process, through `hireEns`. */
  hire(overrides?: Partial<EnsHireDeps>, home?: string): Promise<HireResult>;
  /** The deliveryPins R accepts: the stand-in's digest. */
  readonly pins: readonly string[];
  ledger(home?: string): LedgerLine[];
  /** The gateway's session record of a purchase (read from its store, not through the gateway). */
  record(paymentId: string): SessionRecord | undefined;
  /** One HTTP exchange of the TEST's, to the witness listener directly (not through the TLS terminator). */
  http(method: string, target: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Record<string, string>; raw: Buffer; body: unknown }>;
  close(): Promise<void>;
}

/** A refusing stand-in for `HireDeps.transport`: this mode never uses it (every use is counted). */
export function refusingTransport(uses: string[]): RequesterTransport {
  return {
    kind: "witness",
    witnessOrigin: "https://not-this-witness.example",
    reserve: async () => {
      uses.push("reserve");
      return { ok: false, reason: "old_transport_used" };
    },
    start: async () => {
      uses.push("start");
      return { outcome: "refused", reason: "old_transport_used" };
    },
    collect: async () => {
      uses.push("collect");
      return { earlyReason: "no_bundle" };
    },
  } as unknown as RequesterTransport;
}

/** Every `calls/<n>/call.json` under `roots` whose purchase is `paymentId` (depth-bounded walk). */
function findCallDir(roots: readonly string[], paymentId: string): string | undefined {
  const pending: { dir: string; depth: number }[] = roots.filter((root) => existsSync(root)).map((dir) => ({ dir, depth: 0 }));
  while (pending.length > 0) {
    const { dir, depth } = pending.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    if (path.basename(dir) === "calls") {
      for (const entry of entries) {
        const file = path.join(dir, entry, "call.json");
        try {
          const call = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
          if (call["paymentId"] === paymentId) return path.join(dir, entry);
        } catch {
          // Not a call directory.
        }
      }
      continue;
    }
    if (depth >= 8) continue;
    for (const entry of entries) {
      const child = path.join(dir, entry);
      try {
        if (lstatSync(child).isDirectory()) pending.push({ dir: child, depth: depth + 1 });
      } catch {
        // Gone.
      }
    }
  }
  return undefined;
}

/** A world, or nothing: whatever was set up before a failure is taken down again. */
export async function startWeWorld(options: WeWorldOptions = {}): Promise<WeWorld> {
  const undo: Undo[] = [];
  try {
    return await buildWorld(options, undo);
  } catch (error) {
    await unwind(undo).catch(() => undefined);
    throw error;
  }
}

async function buildWorld(options: WeWorldOptions, undo: Undo[]): Promise<WeWorld> {
  const r = newWorld();
  undo.push(() => r.cleanup());
  // The Router's issued credential must outlive the mode's registration margin (as the real quote's policy says).
  r.router.tamperQuote = (quote) => {
    quote["private"]["policy"]["minCredentialLifetimeMs"] = 40_000;
  };
  const root = r.root;
  const dataDir = path.join(root, "witness-data");
  const runDir = path.join(root, "witness-run");
  mkdirSync(runDir, { recursive: true });
  const controlFile = path.join(root, "witness-fake-control.json");
  writeFileSync(controlFile, JSON.stringify({ counterFile: path.join(root, "witness-fake-counter.txt"), marker: "WITNESS-EXECUTOR-MARKER" }));
  const pauseFile = path.join(root, "witness-pause");
  const logs: string[] = [];
  const dials: string[] = [];
  const purchased: string[] = [];
  const registrations: RegistrationSeen[] = [];
  const granteeAttaches: GranteeAttachSeen[] = [];
  const payerAttaches: { paymentId: string; ok: boolean }[] = [];
  const counts: Record<Route, number> = { describe: 0, register: 0, grant_view: 0, grantee_attach: 0, session_attach: 0, session_view: 0, execution: 0, slot: 0, other: 0 };
  const facts = new FactsDouble();
  const verifier = new LineVerifier();
  await verifier.start();
  undo.push(() => verifier.stop());
  const payers = options.payers ?? [r.payer];
  let workerStage: WorkerExecutorStage = options.workerStage ?? "restricted";
  const requesterStage: RequesterExecutorStage = options.requesterStage ?? "on";

  // The Router's facts of a purchase, as the Router knows them: what R recorded for it once its order is final.
  const sync = (paymentId: string): void => {
    const dir = findCallDir([root], paymentId);
    if (dir === undefined || !existsSync(path.join(dir, "order_final.json"))) return;
    let call: Record<string, unknown>;
    try {
      call = JSON.parse(readFileSync(path.join(dir, "call.json"), "utf8")) as Record<string, unknown>;
    } catch {
      return;
    }
    const canonical = canonicalFinalOrder(readFileSync(path.join(dir, "order_final.json")), "lab");
    const deadlines = call["deadlines"] as { credentialExpiresAt: number; sessionBy: number } | undefined;
    if (!canonical.ok || deadlines === undefined) return;
    const header = canonical.value.order.request.payment_header?.value ?? "";
    const value: PurchaseFacts = {
      paymentId,
      status: "awaiting_session",
      orderId: String(call["orderId"]),
      intentSha256: String(call["intentSha256"]),
      headerSha256: sha256(header),
      finalOrderB64: canonical.value.bytes.toString("base64"),
      target: { host: canonical.value.order.target.host, port: 443, path: canonical.value.order.target.path, method: "GET" },
      tlsMode: "proxy",
      verifierAddress: verifier.address,
      payer: r.payer,
      profileId: PROFILE_ID,
      requestId: String(call["requestId"]),
      deadlines: { credentialExpiresAt: deadlines.credentialExpiresAt, sessionBy: deadlines.sessionBy },
    };
    facts.purchases.set(paymentId, { facts: value, owner: { principalId: ACCESS.principalId, token: ACCESS.token, ownerKey: CANARY.ownerKey } });
  };
  const routerFacts: WitnessRouterFacts = {
    owns: (paymentId: string, caller: Caller) => {
      if (!facts.purchases.has(paymentId)) sync(paymentId);
      return facts.owns(paymentId, caller);
    },
    purchase: (paymentId: string, caller: Caller) => {
      if (!facts.purchases.has(paymentId)) sync(paymentId);
      return facts.purchase(paymentId, caller);
    },
  };

  // The Router double: purchases counted here; the session is "recorded" once the witness's store says it attached.
  const router = r.router;
  const purchase = router.privatePurchase.bind(router);
  router.privatePurchase = async (input) => {
    purchased.push(input.quote.paymentId);
    return purchase(input);
  };
  let sessionsRef: SessionStore | undefined;
  const status = router.status.bind(router);
  router.status = async (paymentId, ownerKey) => {
    let seen: SessionRecord | undefined;
    try {
      seen = sessionsRef?.read(paymentId);
    } catch {
      seen = undefined;
    }
    if (seen !== undefined && (seen.state === "attached" || seen.state === "closed")) sessionRecorded(router, paymentId);
    // The witness-executor path: the witness's own execution of the purchase got past its session.
    let executed: string | undefined;
    try {
      executed = executionsRef?.read(paymentId)?.state;
    } catch {
      executed = undefined;
    }
    if (executed === "session_done" || executed === "proving" || executed === "bundle_ready") sessionRecorded(router, paymentId);
    return status(paymentId, ownerKey);
  };
  let executionsRef: WitnessExecutionStore | undefined;

  // The listener: the real handlers of the gateway in use (swapped on a restart; the port stays). Requests are
  // counted by route here, before the handler sees them.
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.destroy();
  let sessionUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void = (_req, socket) => socket.destroy();
  let grantUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void = (_req, socket) => socket.destroy();
  let stopMaintenance: () => void = () => undefined;
  const routeOf = (req: IncomingMessage, upgrade: boolean): Route => {
    const target = req.url ?? "";
    const method = req.method ?? "";
    if (isGrantPath(target)) {
      if (upgrade) return "grantee_attach";
      if (method === "POST" && target === GRANT_PATH) return "register";
      if (method === "GET") return "grant_view";
      return "other";
    }
    if (target.startsWith("/v1/verifier-sessions/")) return upgrade ? "session_attach" : method === "GET" ? "session_view" : "other";
    if (method === "GET" && target === "/v1/witness") return "describe";
    if (method === "POST" && target === "/v1/executions") return "execution";
    if (method === "POST" && target === "/v1/execution-slots") return "slot";
    return "other";
  };
  const server: Server = createServer({ highWaterMark: SESSION_SOCKET_HIGH_WATER_MARK }, (req, res) => {
    const route = routeOf(req, false);
    counts[route] += 1;
    // The authenticated grant view made unavailable on the way (the connection dropped before any answer).
    if (route === "grant_view" && world.grantViewFailing) {
      req.socket.destroy();
      return;
    }
    handler(req, res);
  });
  server.on("upgrade", (req, socket, head) => {
    const route = routeOf(req, true);
    counts[route] += 1;
    (isGrantPath(req.url) ? grantUpgrade : sessionUpgrade)(req, socket, head);
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  const serverSockets = new Set<net.Socket>();
  server.on("connection", (socket) => {
    serverSockets.add(socket);
    socket.on("close", () => serverSockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  undo.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        for (const socket of serverSockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  undo.push(() => stopMaintenance());
  const backendPort = (server.address() as AddressInfo).port;
  let origin = `http://127.0.0.1:${backendPort}`;
  let witnessCa: string | undefined;
  const allowedHosts = [`127.0.0.1:${backendPort}`];
  if (options.witnessTls === true) {
    const credentials = makeLoopbackCert();
    const terminator = await startTlsTerminator(credentials, () => backendPort);
    undo.push(() => terminator.close());
    origin = `https://127.0.0.1:${terminator.port}`;
    witnessCa = credentials.cert;
    allowedHosts.push(`127.0.0.1:${terminator.port}`);
  }
  const httpOptions: WitnessHttpOptions = { allowedHosts, now: r.now };

  const build = async (): Promise<WitnessGateway> => {
    const store = new WitnessExecutionStore(dataDir);
    const sessions = new SessionStore(dataDir);
    const grants = new GrantStore(dataDir);
    let gateway: WitnessGateway | undefined;
    const runner = new ExecutorRunner({ lab: { file: process.execPath, prefixArgs: [FAKE_DELIVERY], srsFile: controlFile }, version: "fake-1", onCleanupFailure: () => gateway?.cleanupFailed(), killGraceMs: 300 });
    gateway = new WitnessGateway({
      config: {
        origin,
        routerRecipient: ROUTER_RECIPIENT,
        runDir,
        enabled: true,
        capacity: 2,
        catalogue: CATALOGUE,
        requesterExecutor: requesterStage,
        requesterExecutorPayers: payers,
        workerExecutor: workerStage,
        sessionPauseFile: pauseFile,
        // The witness-executor path's slot reservation: the shared principal of this world (its token's sha256).
        slotPrincipals: { [ACCESS.principalId]: sha256(ACCESS.token) },
        ...(options.sessionMaxBytesEachWay === undefined ? {} : { sessionMaxBytesEachWay: options.sessionMaxBytesEachWay }),
      },
      store,
      sessions,
      grants,
      grantLimits: new GrantLimits(options.grantLimits ?? GRANT_LIMITS_V1, r.now),
      facts: routerFacts,
      scheduler: new FifoScheduler({ capacity: 2 }),
      runner,
      containment: () => ({ ok: true }),
      // A fixed owner identity whose pid is never alive: a new instance takes the data directory over at once.
      owner: { pid: 4243, bootId: "boot-we1" },
      pidAlive: () => false,
      now: r.now,
      onFatal: (reason) => void logs.push(JSON.stringify({ event: "fatal", reason })),
      log: (event, fields) => void logs.push(JSON.stringify({ event, ...(fields ?? {}) })),
      ...(options.sessionIdleMs === undefined ? {} : { sessionIdleMs: options.sessionIdleMs }),
      dialVerifier: (address: string) =>
        new Promise<net.Socket>((resolve, reject) => {
          dials.push(address);
          const socket = net.connect({ host: "127.0.0.1", port: Number(address.slice(address.lastIndexOf(":") + 1)) });
          socket.once("error", reject);
          socket.once("connect", () => {
            socket.removeListener("error", reject);
            socket.on("error", () => undefined);
            const hold = world.dialHold;
            if (hold === undefined) resolve(socket);
            else void hold.then(() => resolve(socket));
          });
        }),
    });
    const started = await gateway.start();
    if (!started.ok) throw new Error(`the gateway did not start: ${started.reason}`);
    // Counters at the gateway's boundary: they record what was asked and what was answered, and pass through.
    const registerGrant = gateway.registerGrant.bind(gateway);
    gateway.registerGrant = async (input): Promise<Answer> => {
      const answer = await registerGrant(input);
      let paymentId = "";
      let grantSha256 = "";
      try {
        const body = JSON.parse(Buffer.from(input.body).toString("utf8")) as Record<string, unknown>;
        paymentId = String(body["paymentId"]);
        grantSha256 = sha256(Buffer.from(input.body));
      } catch {
        // An unreadable body is recorded with empty fields.
      }
      registrations.push({ paymentId, grantSha256, status: answer.status });
      // The answer is held (not changed) while the test acts: a requester killed now has lost it.
      const hold = world.registrationHold;
      if (hold !== undefined) await hold;
      return answer;
    };
    const attach = gateway.attachGrantee.bind(gateway);
    gateway.attachGrantee = async (input): Promise<AttachSessionResult> => {
      const result = await attach(input);
      granteeAttaches.push({ paymentId: input.paymentId, ok: result.ok, ...(result.ok ? {} : { code: String((result.answer.body as { error?: unknown } | undefined)?.error ?? "") }) });
      return result;
    };
    const attachSession = gateway.attachSession.bind(gateway);
    gateway.attachSession = async (input): Promise<AttachSessionResult> => {
      const result = await attachSession(input);
      payerAttaches.push({ paymentId: input.paymentId, ok: result.ok });
      return result;
    };
    stopMaintenance();
    stopMaintenance = gateway.startMaintenance();
    handler = witnessHandler(gateway, httpOptions);
    sessionUpgrade = verifierUpgradeHandler(gateway, httpOptions);
    grantUpgrade = grantUpgradeHandler(gateway, httpOptions);
    world.sessions = sessions;
    world.grants = grants;
    sessionsRef = sessions;
    executionsRef = store;
    return gateway;
  };

  const http = (method: string, target: string, headers: Record<string, string>, body?: string): Promise<{ status: number; headers: Record<string, string>; raw: Buffer; body: unknown }> =>
    new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(body, "utf8");
      const req = httpRequest({ host: "127.0.0.1", port: backendPort, method, path: target, agent: false, headers: { host: new URL(origin).host, ...headers, ...(payload === undefined ? {} : { "content-length": String(payload.length) }) } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw.toString("utf8"));
          } catch {
            parsed = undefined;
          }
          const flat: Record<string, string> = {};
          for (const [name, value] of Object.entries(res.headers)) if (typeof value === "string") flat[name] = value;
          resolve({ status: res.statusCode ?? 0, headers: flat, raw, body: parsed });
        });
      });
      req.on("error", reject);
      req.end(payload);
    });

  const pins: string[] = [];
  const witnessAccess = (): GrantWitnessAccess => {
    const ca = witnessCa;
    if (ca === undefined) return httpGrantWitnessAccess({ origin, access: ACCESS });
    // HTTPS to the TLS terminator with the world's own CA (the runtime's store does not hold it).
    const request = ((url: URL, requestOptions: Record<string, unknown>, callback?: never) => httpsRequest(url, { ...requestOptions, ca }, callback)) as unknown as typeof httpsRequest;
    return httpGrantWitnessAccess({ origin, access: ACCESS, request });
  };

  const sleep = async (ms: number): Promise<void> => {
    // The test may hold the requester between two polls (no time passes for it meanwhile).
    if (world.sleepHold !== undefined) await world.sleepHold;
    // Readiness, not duration: a call the worker runs right now is finished before the requester's clock moves on.
    if (world.worker !== undefined) await world.worker.executor.idle();
    await pause(2);
    r.clock += Math.max(ms, 1);
  };

  const world: WeWorld = {
    r,
    root,
    home: r.home,
    origin,
    backendPort,
    witnessCa,
    verifier,
    facts,
    dataDir,
    runDir,
    gateway: undefined as unknown as WitnessGateway,
    sessions: undefined as unknown as SessionStore,
    grants: undefined as unknown as GrantStore,
    logs,
    dials,
    purchased,
    counts,
    registrations,
    granteeAttaches,
    payerAttaches,
    registrationHold: undefined,
    dialHold: undefined,
    grantViewFailing: false,
    sleepHold: undefined,
    worker: undefined,
    pauseFile,
    setPause: (content) => {
      if (content === undefined) rmSync(pauseFile, { force: true });
      else {
        writeFileSync(`${pauseFile}.tmp`, content);
        // A complete file renamed onto the path, as the runbook says.
        rmSync(pauseFile, { force: true });
        writeFileSync(pauseFile, readFileSync(`${pauseFile}.tmp`));
        rmSync(`${pauseFile}.tmp`, { force: true });
      }
    },
    setWorkerStage: (stage) => {
      workerStage = stage;
      world.gateway.setWorkerExecutor(stage);
    },
    restartGateway: async () => {
      world.gateway = await build();
    },
    snapshot: () => ({ ensName: NAME, chainId: 11155111, address: world.worker?.address ?? privateKeyToAccount(generatePrivateKey()).address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: ENDPOINT } }),
    connection: () => ({ pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port: world.worker!.port, ca: world.worker!.cert } }),
    witnessAccess,
    modeDeps: (customSleep) =>
      workerExecutorHireDeps({
        witness: witnessAccess(),
        signText: (text) => signPersonalWithKey(r.fundingKey, text),
        payerAddress: r.payer,
        deliveryPins: pins,
        now: r.now,
        sleep: customSleep ?? sleep,
      }),
    sleep,
    hire: (overrides = {}, home = r.home) => {
      const resolve: EnsResolutionPort = async () => ({ ok: true, snapshot: world.snapshot() });
      const mode = world.modeDeps();
      const deps: EnsHireDeps = { router: r.router, lab: r.lab, transport: refusingTransport([]), resolve, connection: world.connection(), ...mode, now: r.now, sleep, ...overrides };
      return hireEns(deps, { home, handoffDir: r.handoff, trust: "lab-fixture-ca", requester: r.payer, instruction: INSTRUCTION, apis: [API], idleTimeoutMs: 600_000, name: NAME });
    },
    pins,
    ledger: (home = r.home) => readLedger(path.join(home, "ledger.jsonl")),
    record: (paymentId) => world.sessions.read(paymentId),
    http,
    close: async () => {
      undo.push(() => killProcessesUnder(root));
      await unwind(undo);
    },
  };
  world.gateway = await build();
  if (options.worker !== false) {
    const worker = await startWorker(world, options);
    (world as { worker: HostedWorker | undefined }).worker = worker;
    pins.push(options.pinnedAs ?? worker.standIn.sha256);
    undo.push(() => worker.stop());
  }
  return world;
}

// ---------------------------------------------------------------------------------------------------------------
// The worker: the real worker service, executor and runner, the stand-in `delivery`, TLS on loopback
// ---------------------------------------------------------------------------------------------------------------

async function startWorker(world: WeWorld, options: WeWorldOptions): Promise<HostedWorker> {
  const pinnedAs = options.pinnedAs;
  const base = path.join(world.root, "worker");
  mkdirSync(base, { mode: 0o700 });
  const dataDir = path.join(base, "data");
  const executionDir = path.join(base, "executions");
  const runDir = path.join(base, "run");
  const binDir = path.join(world.root, "worker-bin");
  mkdirSync(runDir, { mode: 0o700 });
  mkdirSync(binDir, { mode: 0o700 });
  const standIn = makeWorkerStandIn(binDir);
  const signer = signerFromPrivateKey(generatePrivateKey());
  const logs: string[] = [];
  const calls: HostedWorker["calls"] = [];
  const attaches: HostedWorker["attaches"] = [];
  const supervisors: HostedWorker["supervisors"] = [];
  const now = world.r.now;
  const config: ExecutorConfig = { on: true, witnessOrigins: [world.origin], deliveryBin: standIn.file, srsDat: standIn.controlFile, deliverySha256: pinnedAs ?? standIn.sha256, runDir, executionDir, storage: "capped" };
  const bounds = executorBoundsV1();
  const real: CallRunner = createRunner({
    config,
    bounds,
    startGated: async (file, args, gatedOptions) => {
      const run = await startGated(file, args, gatedOptions);
      supervisors.push({ command: args.includes("executor-prove") ? "executor-prove" : "executor-session", identity: run.identity });
      return run;
    },
    confirmGroupGone,
    startForwarder,
    attach: async (attachOptions) => {
      const seen: { paymentId: string; result?: string } = { paymentId: attachOptions.paymentId };
      attaches.push(seen);
      const result = await attachGrantee(attachOptions);
      seen.result = result.ok ? "ok" : result.code;
      return result;
    },
    signText: (text) => signer.signText(text),
    address: signer.address,
    now,
    killGraceMs: 300,
  });
  const runner: CallRunner =
    pinnedAs === undefined
      ? real
      : {
          run: (call, on) => real.run(call, on),
          cleanup: (record) => real.cleanup(record),
          recover: (input) => real.recover(input),
          resolveByOperator: (input) => real.resolveByOperator(input),
          listRunRoot: () => real.listRunRoot(),
          binarySha256: async () => pinnedAs,
        };
  // Filled in below; the tool wrappers read the test switches at call time.
  const hosted = { executeHold: undefined, stateFilter: undefined, stateHold: undefined } as unknown as HostedWorker;
  const limits = { ...DEFAULT_LIMITS, ...(options.supplyTimeoutMs === undefined ? {} : { supplyTimeoutMs: options.supplyTimeoutMs }) };
  const calls_ = options.brainCalls ?? 1;
  const brainFor = (task: { apis: readonly { id: string }[] }) =>
    scriptedBrain(
      Array.from({ length: calls_ }, () => task.apis.map((api) => ({ call: api.id }))).flat(),
      (outcomes) => quoteFirstValues(outcomes),
    );

  /** One instance of the service process's objects over the worker's directories (a start, or a restart). */
  const build = async (): Promise<{ service: WorkerService; executor: WorkerExecutor; taskStore: TaskStore; executionStore: ExecutionStore }> => {
    const taskStore = new TaskStore(dataDir);
    taskStore.open();
    const executionStore = new ExecutionStore(executionDir, bounds, now);
    const executor = new WorkerExecutor({
      store: executionStore,
      runner,
      sign: (text) => signer.signText(text),
      address: signer.address,
      config,
      now,
      taskOf: (taskId) => {
        const task = taskStore.get(taskId);
        return task === undefined ? undefined : taskViewOf(task, now());
      },
      // The run root is an ordinary directory here; the capped-filesystem checks are WK3's (a mounted volume).
      storageCheck: () => ({ ok: true, totalBytes: 32 * 1024 * 1024 }),
      log: (line) => void logs.push(line),
      collectEveryMs: 0,
    });
    const report = await executor.startup();
    if (!report.enabled) throw new Error(`the worker executor did not start: ${report.reasons.join(", ")}`);
    const service = new WorkerService({ store: taskStore, signer, own: { endpoint: ENDPOINT, ensNames: [NAME] }, brainFor, brainName: "scripted", limits, now, log: (line) => void logs.push(line), executor });
    await service.start();
    // The three execution tools, counted where they reach the service (a wrapper that records and passes through; the
    // test may hold an answer, or rewrite a state answer, to stand for a lost or late answer or another worker).
    const methods = service as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const [method, tool] of [["reserveExecution", "reserve_execution"], ["executeCall", "execute_call"], ["executionState", "execution_state"]] as const) {
      const original = methods[method]!.bind(service);
      methods[method] = (...args: unknown[]) => {
        calls.push({ tool, seq: Number((args[0] as { seq?: unknown } | undefined)?.seq) });
        const out = original(...args);
        const held = (hold: Promise<void> | undefined, value: unknown): unknown =>
          hold === undefined
            ? value
            : Promise.resolve(value).then(async (answer) => {
                await hold;
                return answer;
              });
        if (tool === "execute_call") return held(hosted.executeHold, out);
        if (tool === "execution_state") {
          const filter = hosted.stateFilter;
          // The service's answer is `{ ok: true, value }` (or an error envelope, passed through): the filter sees `value`.
          const apply = (answer: unknown): unknown => {
            const envelope = answer as { ok?: unknown; value?: unknown };
            return filter === undefined || envelope.ok !== true ? answer : { ...envelope, value: filter(envelope.value) };
          };
          return held(hosted.stateHold, out instanceof Promise ? out.then(apply) : apply(out));
        }
        return out;
      };
    }
    return { service, executor, taskStore, executionStore };
  };
  let current = await build();
  const cert = makeTestCert();
  let listener: ReturnType<typeof workerRequestListener> | undefined;
  const server: HttpsServer = createHttpsServer({ key: cert.key, cert: cert.cert }, (request, response) => listener!(request, response));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as AddressInfo).port;
  const listen = (): void => {
    listener = workerRequestListener({ service: current.service, access: workerAccessOf(ENDPOINT, port, [`${TEST_HOSTNAME}:${port}`, TEST_HOSTNAME]) });
  };
  listen();
  const halt = async (): Promise<void> => {
    current.service.stop();
    await current.executor.idle();
    current.executor.stop();
    current.taskStore.close();
    current.executionStore.close();
  };
  let stopped = false;
  Object.assign(hosted, current, {
    signer,
    address: signer.address,
    standIn,
    dataDir,
    executionDir,
    runDir,
    port,
    cert: cert.cert,
    logs,
    calls,
    attaches,
    supervisors,
    restart: async () => {
      await halt();
      current = await build();
      Object.assign(hosted, current);
      listen();
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      });
      await halt();
      // Whatever a supervisor's group still holds (a descendant that ignored its stop) goes with the world.
      for (const entry of supervisors) {
        try {
          process.kill(-entry.identity.pgid, "SIGKILL");
        } catch {
          // Gone.
        }
      }
    },
  });
  return hosted;
}

// ---------------------------------------------------------------------------------------------------------------
// Locks left by a killed requester
// ---------------------------------------------------------------------------------------------------------------

/** The requester's lock entries the crash-recovery tasks own (E1 today, CR2 / CR4 next): files now, directories later. */
export const REQUESTER_LOCK_NAMES: readonly string[] = ["plan.lock", "verify.lock", "hire.lock", "owner.lock"];

/**
 * After a REAL kill of the requester, before its restart: removes every leftover `plan.lock`, `verify.lock`,
 * `hire.lock` and `owner.lock` under `root`, whether it is a file or a directory (recursive). WE1 neither asserts that a
 * stale lock blocks nor that it is taken over: the lock behaviour itself is covered by the crash-recovery tasks (E1
 * today; CR2 replaces the files by directories with takeover, CR4 tests it). Everything else after the restart is
 * asserted as usual. Returns what was removed (relative to `root`).
 */
export function removeLeftoverLocks(root: string): string[] {
  const removed: string[] = [];
  const pending = existsSync(root) ? [root] : [];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const entry = path.join(dir, name);
      if (REQUESTER_LOCK_NAMES.includes(name)) {
        rmSync(entry, { recursive: true, force: true });
        removed.push(path.relative(root, entry));
        continue;
      }
      try {
        if (lstatSync(entry).isDirectory()) pending.push(entry);
      } catch {
        // Gone.
      }
    }
  }
  return removed.sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------------------------

interface Listed {
  readonly pid: number;
  readonly pgid: number;
  readonly command: string;
}

/**
 * Every live process (`ps`), bounded. A failed or empty inspection THROWS: an answer of "no process" must be evidence,
 * never the absence of it (cleanup and the "nothing left" assertions depend on it).
 */
function listProcessesSync(): Listed[] {
  const out = spawnSync("ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 30_000 });
  if (out.status !== 0 || out.error !== undefined) throw new Error(`process inspection failed (ps exit ${String(out.status)})`);
  const listed = out.stdout
    .split("\n")
    .map((line) => /^\s*([0-9]+)\s+([0-9]+)\s+(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => ({ pid: Number(match[1]), pgid: Number(match[2]), command: match[3] ?? "" }));
  // This process itself is always running: a listing without it is not a listing.
  if (!listed.some((entry) => entry.pid === process.pid)) throw new Error("process inspection failed (this process is not listed)");
  return listed;
}

/** Live processes whose command line names something under `root` (every supervisor, binary and daemon of a world does). */
export function processesUnder(root: string): Listed[] {
  return listProcessesSync().filter((entry) => entry.command.includes(root) && entry.pid !== process.pid);
}

/** Live members of any of these process groups (a descendant need not name anything under the root). */
export function processesInGroups(pgids: readonly number[]): Listed[] {
  const wanted = new Set(pgids);
  return listProcessesSync().filter((entry) => wanted.has(entry.pgid));
}

export async function killProcessesUnder(root: string): Promise<void> {
  const listed = processesUnder(root);
  for (const entry of listed) {
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  const pids = new Set(listed.map((entry) => entry.pid));
  await waitFor(() => !listProcessesSync().some((entry) => pids.has(entry.pid)), "the end of the processes under the root", 15_000);
}

// ---------------------------------------------------------------------------------------------------------------
// Plaintext and retention
// ---------------------------------------------------------------------------------------------------------------

/** The files under a run directory that hold plaintext (design 7.3 step 8; WK3's list). */
export const PLAINTEXT_FILE_NAMES: readonly string[] = ["secret.json", "oracle.json", "session.json", "order_final.json", "order.json"];

/** Files under `roots` with one of the plaintext file names (links not followed). */
export function namedPlaintextFiles(roots: readonly string[]): string[] {
  const found: string[] = [];
  const pending = roots.filter((root) => existsSync(root));
  while (pending.length > 0) {
    const current = pending.pop()!;
    const stat = lstatSync(current);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current)) pending.push(path.join(current, name));
      continue;
    }
    if (PLAINTEXT_FILE_NAMES.includes(path.basename(current))) found.push(current);
  }
  return found.sort();
}

/**
 * The complete plaintext scan of a world (design 13 WET-10; WE1's plaintext rule), over every application-controlled
 * directory under `roots` (default: the world's root — the requester's homes and hand-off directory, the witness's data
 * and run directories, the worker's directories, every process's working and home directory placed there), each file
 * searched as text and hex-encoded. The fixtures that carry a marker by construction are excluded BY EXACT PATH: the
 * worker stand-in's control file, the witness fake's control file, and `fixtures`. Returns the violations
 * (`<rule>: <path relative to the world's root>`):
 *  - `marker`: the worker's session-plaintext marker (and `markers`), anywhere;
 *  - `credential`: the payment header outside a requester call directory's `order_final.json` / `payment_header.json`
 *    (the requester's own retention, the same in every mode);
 *  - `response`: the response outside a requester call directory's `response.bin` / `keys/decrypt-*.bin` (its verified
 *    result and the lab's decryption output) and outside `responseAllowedUnder` (a worker of another mode that is
 *    supplied the response by design).
 */
export function plaintextViolations(w: WeWorld, options: { readonly roots?: readonly string[]; readonly fixtures?: readonly string[]; readonly markers?: readonly string[]; readonly responseAllowedUnder?: readonly string[] } = {}): string[] {
  const roots = options.roots ?? [w.root];
  const fixtures = new Set([path.join(w.root, "witness-fake-control.json"), ...(w.worker === undefined ? [] : [w.worker.standIn.controlFile]), ...(options.fixtures ?? [])]);
  const markers = [...(w.worker === undefined ? [] : [w.worker.standIn.marker]), ...(options.markers ?? [])];
  const out: string[] = [];
  const name = (file: string): string => path.relative(w.root, file);
  const inCall = (file: string): { dir: string; rest: string } | undefined => {
    const match = /^(.*[\\/]calls[\\/][0-9]+)[\\/](.+)$/.exec(file);
    return match === null ? undefined : { dir: match[1]!, rest: match[2]! };
  };
  const under = (file: string, dirs: readonly string[]): boolean => dirs.some((dir) => file.startsWith(`${dir}${path.sep}`));
  const keep = (files: string[]): string[] => files.filter((file) => !fixtures.has(file));
  if (markers.length > 0) for (const file of keep(markerFiles(roots, markers))) out.push(`marker: ${name(file)}`);
  for (const file of keep(markerFiles(roots, [CREDENTIAL]))) {
    const call = inCall(file);
    if (call === undefined || !["order_final.json", "payment_header.json"].includes(call.rest)) out.push(`credential: ${name(file)}`);
  }
  for (const file of keep(markerFiles(roots, [RESPONSE]))) {
    const call = inCall(file);
    if (call !== undefined && (call.rest === "response.bin" || /^keys[\\/]decrypt-[0-9a-f]+\.bin$/.test(call.rest))) continue;
    if (under(file, options.responseAllowedUnder ?? [])) continue;
    out.push(`response: ${name(file)}`);
  }
  return out.sort();
}

/** Relative paths, for assertions that name files. */
export const relativeTo = (root: string, files: readonly string[]): string[] => files.map((file) => path.relative(root, file)).sort();

// ---------------------------------------------------------------------------------------------------------------
// The kill daemon's view of this process: the Router double and the clock over loopback HTTP
// ---------------------------------------------------------------------------------------------------------------

export async function startRpc(w: WeWorld, hooks: { onSleep?: (ms: number) => Promise<void> | void } = {}): Promise<{ readonly origin: string; close(): Promise<void> }> {
  const router = w.r.router as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
  const answer = async (op: string, args: Record<string, unknown> | null): Promise<unknown> => {
    switch (op) {
      case "clock":
        return null;
      case "sleep":
        await hooks.onSleep?.(Number(args?.["ms"] ?? 0));
        await w.sleep(Number(args?.["ms"] ?? 0));
        return null;
      case "router/status":
        return router["status"]!(String(args?.["paymentId"]), String(args?.["ownerKey"]));
      case "router/privateQuote":
      case "router/privatePurchase":
      case "router/privateAttest":
      case "router/privateRecord":
      case "router/signInbound":
        return router[op.slice("router/".length)]!(args);
      default:
        throw new Error(`unknown rpc ${op}`);
    }
  };
  const sockets = new Set<net.Socket>();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        let body: { clock: number; value?: unknown; thrown?: string };
        try {
          const value = await answer((req.url ?? "/").slice(1), JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") as Record<string, unknown> | null);
          body = { clock: w.r.clock, value };
        } catch (error) {
          body = { clock: w.r.clock, thrown: error instanceof Error ? error.message : String(error) };
        }
        const bytes = Buffer.from(JSON.stringify(body));
        res.writeHead(200, { "content-type": "application/json", "content-length": String(bytes.length) });
        res.end(bytes);
      })();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The listening worker service as its own process (`main.ts`), of this tree or of the old build
// ---------------------------------------------------------------------------------------------------------------

/** The commit WET-13 names: a worker service that does not know worker-executor mode. */
export const OLD_WORKER_COMMIT = "deac26f";

/**
 * The tree of `OLD_WORKER_COMMIT`, extracted with `git archive` (read-only on the repository) into a temporary
 * directory, with this worktree's `node_modules` linked in. `undefined` when the commit is not in this checkout (a
 * shallow clone): the test that needs it is then skipped and reported as skipped.
 */
export interface OldBuild {
  readonly dir: string;
  /** Files of the tree (relative paths, `node_modules` excluded) that are not byte-identical to the extracted ones. */
  changedFiles(): string[];
  cleanup(): void;
}

/** The bound of each `git` / `tar` call (a blocked synchronous call cannot be interrupted by a hook timeout). */
const OLD_BUILD_STEP_MS = 120_000;

export function oldWorkerBuild(): OldBuild | undefined {
  const known = spawnSync("git", ["-C", REPO, "cat-file", "-e", `${OLD_WORKER_COMMIT}^{commit}`], { encoding: "utf8", timeout: OLD_BUILD_STEP_MS });
  if (known.error !== undefined) throw new Error(`the lookup of ${OLD_WORKER_COMMIT} failed: ${known.error.message}`);
  // Only a CONFIRMED missing commit (a shallow clone) makes the old-worker cases skip; any other failure (no
  // repository, an unreadable or corrupt object store) throws.
  if (known.status !== 0) {
    if (known.status === 128 && /Not a valid object name|could not get object info/.test(known.stderr)) return undefined;
    throw new Error(`the lookup of ${OLD_WORKER_COMMIT} failed (exit ${String(known.status)}): ${known.stderr.trim().slice(0, 200)}`);
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "poc-we1-old-worker-"));
  const fail = (what: string): never => {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`the old worker's tree could not be built: ${what}`);
  };
  const archive = spawnSync("git", ["-C", REPO, "archive", "--format=tar", OLD_WORKER_COMMIT], { maxBuffer: 256 * 1024 * 1024, timeout: OLD_BUILD_STEP_MS });
  if (archive.error !== undefined || archive.status !== 0) return fail(`git archive (${String(archive.status)})`);
  const extract = spawnSync("tar", ["-x", "-C", dir], { input: archive.stdout, timeout: OLD_BUILD_STEP_MS });
  if (extract.error !== undefined || extract.status !== 0) return fail(`tar (${String(extract.status)})`);
  try {
    symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"), "dir");
  } catch {
    return fail("the dependencies link");
  }
  const pristine = treeDigests(dir);
  return {
    dir,
    changedFiles: () => {
      const now = treeDigests(dir);
      return [...now.entries()].filter(([file, digest]) => pristine.get(file) !== digest).map(([file]) => file).sort();
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** sha256 of every regular file under `dir` (relative paths), the dependencies link and its target excluded. */
function treeDigests(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const name of readdirSync(current)) {
      const entry = path.join(current, name);
      if (current === dir && name === "node_modules") continue;
      const stat = lstatSync(entry);
      if (stat.isDirectory()) pending.push(entry);
      else if (stat.isFile()) out.set(path.relative(dir, entry), sha256(readFileSync(entry)));
    }
  }
  return out;
}

export interface WorkerProcess {
  readonly child: ChildProcess;
  readonly address: string;
  /** The TLS terminator's port (the worker's endpoint is reached there). */
  readonly port: number;
  readonly cert: string;
  readonly dataDir: string;
  output(): string;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  stop(): Promise<void>;
}

/** The hard deadline of a spawned worker service: it is killed then whatever it is doing (each test's bound is larger). */
export const WORKER_PROCESS_DEADLINE_MS = 240_000;

/**
 * `agents/worker-service/src/main.ts` of `tree` (this worktree, or the old build) as its own listening process with
 * `WORKER_BRAIN=scripted`, behind a TLS terminator on loopback (the worker's endpoint is `https://worker.test/mcp`,
 * reached through the pinned address and the terminator's port). `env` adds the executor's variables. The process's
 * environment is minimal (no Router, payment or funding variable). Resolves once it says it is listening.
 */
export async function spawnWorkerMain(tree: string, base: string, env: Record<string, string> = {}): Promise<WorkerProcess> {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dataDir = path.join(base, "data");
  const key = generatePrivateKey();
  const address = privateKeyToAccount(key).address;
  const keyFile = path.join(base, "identity.json");
  writeFileSync(keyFile, JSON.stringify({ private_key: key }), { mode: 0o600 });
  const backend = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
  const cert = makeTestCert();
  const terminator = await startTlsTerminator(cert, () => backend, TEST_HOSTNAME);
  const childEnv: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: base,
    WORKER_DATA_DIR: dataDir,
    WORKER_SIGNER_KEY_FILE: keyFile,
    WORKER_ENDPOINT: ENDPOINT,
    WORKER_ENS_NAMES: NAME,
    WORKER_BRAIN: "scripted",
    WORKER_HOST: "127.0.0.1",
    WORKER_PORT: String(backend),
    ...env,
  };
  const child = spawn(process.execPath, ["--import", "tsx", path.join(tree, "agents/worker-service/src/main.ts")], { cwd: tree, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGKILL"), WORKER_PROCESS_DEADLINE_MS);
  let out = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
    child.once("error", () => done({ code: null, signal: null }));
  }).finally(() => clearTimeout(deadline));
  let ended = false;
  void exited.then(() => (ended = true));
  const stop = async (): Promise<void> => {
    if (!ended) child.kill("SIGKILL");
    await exited;
    await terminator.close();
  };
  try {
    await waitFor(() => {
      if (ended) throw new Error(`the worker service ended before listening: ${out.slice(-3000)}`);
      return out.includes("listening on");
    }, "the worker service's listening line", 120_000);
  } catch (error) {
    await stop();
    throw error;
  }
  return { child, address, port: terminator.port, cert: cert.cert, dataDir, output: () => out, exited, stop };
}

/** The ENS snapshot of a worker process and the connection that reaches its TLS terminator. */
export function processWorkerSeam(worker: WorkerProcess): { snapshot: EnsSnapshot; connection: WorkerConnection; resolve: EnsResolutionPort } {
  const snapshot: EnsSnapshot = { ensName: NAME, chainId: 11155111, address: worker.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: ENDPOINT } };
  return { snapshot, connection: { pin: { resolve: async () => [{ address: "127.0.0.1", family: 4 }], isForbidden: () => false }, fetch: { port: worker.port, ca: worker.cert } }, resolve: async () => ({ ok: true, snapshot }) };
}

/**
 * The world on the REAL clock (a worker service run as its own process reads `Date.now`): the clock reads the time
 * from now on, and the home's mandate is rewritten to be valid for the next hour.
 */
export function useRealClock(w: WeWorld): void {
  Object.defineProperty(w.r, "clock", { configurable: true, get: () => Date.now(), set: () => undefined });
  writeMandate(w.home, "task-1");
}

/** A requester home (0700) with the lane R mandate for `taskId`, valid on the world's clock for the next hour. */
export function writeMandate(home: string, taskId: string, nowMs = Date.now()): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const mandate = parseMandate(mandateDoc({ taskId, createdAtMs: nowMs - 1_000, expiresAtMs: nowMs + 3_600_000 }));
  if (!mandate.ok) throw new Error(mandate.reason);
  writePrivateJsonFile(path.join(home, "mandate.json"), mandate.value);
}

// ---------------------------------------------------------------------------------------------------------------
// The toolkit (WT1's wiring): a data directory set up in a mode, `prepareRequester`, the requester core, its MCP tools
// ---------------------------------------------------------------------------------------------------------------

export interface Toolkit {
  readonly core: RequesterCore;
  readonly deps: PreparedRequester["deps"];
  call(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, unknown> }>;
  /** Polls `task_status` (no waiting inside the core) until the task has ended; bounded in real time. */
  ended(taskId: string): Promise<Record<string, unknown>>;
  stop(): Promise<void>;
}

export interface ToolkitBench {
  readonly dataDir: string;
  readonly logged: string[];
  /** ENS resolutions asked of the stand-in port. */
  resolutions(): number;
  /** The requester-executor delivery stand-in (the committed fake executor) and its control file (the SRS file). */
  readonly delivery: StandIn;
  writeConfig(mode: "witness-executor" | "requester-executor" | "worker-executor", acceptance: boolean): Promise<void>;
  /** One toolkit process (same OS process here): `prepareRequester`, the core, its MCP tools over an in-memory client. */
  start(): Promise<Toolkit>;
  /** The requester home of a task of this data directory. */
  homeOf(taskId: string): string;
}

export async function toolkitBench(w: WeWorld): Promise<ToolkitBench> {
  const { HireBudget } = await import("../../agents/requester-mcp/src/budget.js");
  const { RequesterCore: Core } = await import("../../agents/requester-mcp/src/core.js");
  const { toolkitServerFor } = await import("../../agents/requester-mcp/src/tools.js");
  const { CONFIG_VERSION, configFile } = await import("../../packages/toolkit/src/config.js");
  const { sha256File } = await import("../../packages/toolkit/src/delivery.js");
  const { gatedCore, prepareRequester } = await import("../../packages/toolkit/src/mcp.js");
  const { TOOLKIT_VERSION } = await import("../../packages/toolkit/src/pins.js");
  const { writePrivateJson } = await import("../../packages/runtime/src/fsutil.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const scratch = path.join(w.root, "toolkit");
  mkdirSync(scratch, { mode: 0o700 });
  const file = (name: string, content: string, mode = 0o600): string => {
    const target = path.join(scratch, name);
    writeFileSync(target, content, { mode });
    return target;
  };
  const dataDir = path.join(scratch, "data");
  mkdirSync(dataDir, { mode: 0o700 });
  const deliveryDir = path.join(scratch, "delivery");
  mkdirSync(deliveryDir, { mode: 0o700 });
  // The requester-executor binary of this requester: the committed fake executor behind the stand-in wrapper.
  const delivery = makeStandIn(deliveryDir, { scriptSource: STAND_IN_SOURCE, marker: `WE1-RE-${randomBytes(6).toString("hex")}` });
  const keyFile = file("key", w.r.fundingKey);
  const accessFile = file("access", JSON.stringify(ACCESS));
  const logged: string[] = [];
  let resolutions = 0;
  const bench: ToolkitBench = {
    dataDir,
    logged,
    resolutions: () => resolutions,
    delivery,
    homeOf: (taskId) => path.join(dataDir, "tasks", taskId, "requester-home"),
    writeConfig: async (mode, acceptance) => {
      const config = {
        version: CONFIG_VERSION,
        witnessOrigin: w.origin,
        routerUrl: w.origin,
        fundingKeyFile: keyFile,
        payerAddress: w.r.payer,
        routerAccessFile: accessFile,
        deliveryBin: delivery.file,
        deliverySha256: await sha256File(delivery.file),
        deliverySource: "own" as const,
        srsFile: delivery.controlFile,
        witness: { routerRecipient: ROUTER_RECIPIENT, executorVersion: "fake-1", catalogueVersion: CATALOGUE.version, seenAtMs: 1 },
        executionMode: mode,
        ...(acceptance ? { acceptance: true as const } : {}),
      };
      writePrivateJson(configFile(dataDir), config);
    },
    start: async () => {
      const resolve: EnsResolutionPort = async () => {
        resolutions += 1;
        return { ok: true, snapshot: w.snapshot() };
      };
      const srs = readFileSync(delivery.controlFile);
      const platform = `${process.platform}-${process.arch}`;
      const prepared = await prepareRequester(
        dataDir,
        { PATH: process.env["PATH"] },
        (reason) => {
          throw new Error(`refused to start: ${reason}`);
        },
        {
          log: (line) => void logged.push(line),
          // The stand-ins cannot have the published digests: the requester-executor preflight is told theirs.
          mode: { deliveryPins: { [platform]: { sha256: delivery.sha256, bytes: readFileSync(delivery.file).length } }, srsPin: { sha256: sha256(srs), bytes: srs.length }, now: w.r.now },
          ports: { router: w.r.router, lab: w.r.lab, ens: { resolve, connection: w.connection() }, clock: { now: w.r.now, sleep: (ms) => w.sleep(ms) } },
          // One clock: the requester-executor transport's own `now` as well.
          now: w.r.now,
        },
      );
      const baseDir = path.join(dataDir, "tasks");
      const opened = HireBudget.open(baseDir);
      if (!opened.ok) throw new Error("budget");
      const core = new Core({ ...prepared.deps, budget: opened.budget, baseDir, now: w.r.now, sleep: (ms: number) => w.sleep(ms) });
      const server = toolkitServerFor(gatedCore(core, prepared.newWork), TOOLKIT_VERSION, prepared.resolve === undefined ? {} : { resolve: prepared.resolve });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "we1-requester-agent", version: "0.0.0" });
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      let stopped = false;
      const toolkit: Toolkit = {
        core,
        deps: prepared.deps,
        call: async (name, args = {}) => {
          const reply = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text: string }[] };
          return { isError: reply.isError === true, body: JSON.parse(reply.content[0]!.text) as Record<string, unknown> };
        },
        ended: async (taskId) => {
          const until = Date.now() + 90_000;
          for (;;) {
            const status = await toolkit.call("task_status", { taskId });
            const state = status.body["state"];
            if (state === "done" || state === "failed") return status.body;
            if (Date.now() > until) throw new Error(`task ${taskId} did not end: ${JSON.stringify(status.body)}`);
            await pause(20);
          }
        },
        stop: async () => {
          if (stopped) return;
          stopped = true;
          await core.shutdown();
          await client.close();
          await server.close();
        },
      };
      return toolkit;
    },
  };
  return bench;
}


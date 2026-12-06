/**
 * E1 (specs/requester-executor-tasks.md, section 5): the pieces of lanes B and C put together for the first time.
 *
 * `startWorld()` builds, in THIS process:
 *  - the REAL `WitnessGateway` (session store, execution store, the stage seam) with the Verifier front, served on a
 *    loopback listener through the real `witnessHandler` and `verifierUpgradeHandler`;
 *  - in front of that listener a counting loopback RELAY, whose origin is the witness origin the requester and the
 *    gateway both use. It counts every request by kind and can lose an answer or deliver a request twice (the
 *    network path of RT-22); it never makes an answer up;
 *  - the gateway's Router facts from the B1 `FactsDouble` (imported, not edited), filled from what the requester
 *    itself recorded for the purchase (call record and final order), as the Router would know it;
 *  - a counting Verifier double that speaks the lines of `tests/requester-remote/fake-executor.mjs`;
 *  - the lane R world (`tests/requester-remote/world.ts`: the Router double, the lab double, a funding key generated
 *    per run, a requester home with its mandate) and its clock, which is the clock of the gateway and the front too;
 *  - the real transport, forwarder and gated supervisor with the fake executor (`transport()`).
 *
 * Counters (all OUTSIDE the code under test): payments signed and purchases (the Router double, wrapped here),
 * attach requests and view reads (the relay), Verifier accepts and bytes to the Verifier (the Verifier double), the
 * gateway's dials (the dial seam), binary starts (the fake executor's counter file).
 *
 * `startRpc()` serves the Router double and the clock over loopback HTTP to the kill daemon
 * (`requester-executor-kill-daemon.ts`), so that what the Router saw survives a SIGKILL of the requester.
 *
 * No key material is in the repository: the funding key and every other key are generated per run.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect } from "vitest";

import { CHILDREN_DIR } from "../../agents/requester/src/budget-tree.js";
import { readLedger, type LedgerLine } from "../../agents/requester/src/ledger.js";
import { callDirOf, planCall, resumeCall, type PlanCallResult, type ResumeOutcome } from "../../agents/requester/src/plan-call.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { readExecution, type RequesterTransport, type SessionProgress } from "../../agents/requester/src/transport-local.js";
import { RequesterExecutorTransport, type RequesterExecutorOptions } from "../../agents/requester/src/transport-requester-executor.js";
import { verifyCall, type VerifyResult } from "../../agents/requester/src/verify.js";
import {
  attachRequestHeaders,
  canonicalFinalOrder,
  decodeSessionRequest,
  executionRequestText,
  HEADER_SESSION_REQUEST,
  SESSION_PATH_PREFIX,
  SESSION_REQUEST_VERSION,
  sessionRequestText,
  sha256Hex,
  viewRequestHeaders,
  type PurchaseFacts,
} from "../../packages/protocol/src/index.js";
import { listProcesses, startGated, type ListedProcess } from "../../packages/runtime/src/gated-exec.js";
import { ExecutorRunner } from "../../witness/src/executor.js";
import { SESSION_SOCKET_HIGH_WATER_MARK, WitnessGateway, type RequesterExecutorStage } from "../../witness/src/gateway.js";
import { witnessHandler, type WitnessHttpOptions } from "../../witness/src/http.js";
import type { Caller, WitnessRouterFacts } from "../../witness/src/router-facts.js";
import { FifoScheduler } from "../../witness/src/scheduler.js";
import { SessionStore, type SessionRecord } from "../../witness/src/session-store.js";
import { ExecutionStore } from "../../witness/src/store.js";
import { verifierUpgradeHandler } from "../../witness/src/verifier-front.js";
import { CANARY, sessionRecorded } from "../fakes.js";
import { PAY_TO, USDC } from "../helpers.js";
import { newWorld, TARGET, type World } from "../requester-remote/world.js";
import { FactsDouble } from "../witness/harness.js";
import { FAKE_DELIVERY, ROUTER_RECIPIENT } from "../witness/harness.js";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** The fake of the lab binary's two executor commands (C1's frozen contract). */
export const FAKE_EXECUTOR = fileURLToPath(new URL("../requester-remote/fake-executor.mjs", import.meta.url));
/** Written by the fake executor into the session's plaintext (hex-encoded there), its stdout and its stderr. */
export const MARKER = "E1-PLAINTEXT-MARKER-3b9d";
export const ACCESS = { principalId: "witness-judge", token: "witness-token" } as const;
export const PROFILE_ID = "priv-a-x402-get";
/** The witness's catalogue: one ordinary entry for the target the requester's mandate allows. */
export const CATALOGUE = {
  version: "catalogue-e1",
  profiles: [{ id: "eth-price", description: "Reference ETH price in USDC", host: TARGET.host, path: TARGET.path, profileId: PROFILE_ID, upstream: { protocol: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, maxAmount: "10000" } }],
};

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until `check` holds; a generous bound, so that a loaded machine does not fail a correct run. */
export async function waitFor(check: () => boolean | Promise<boolean>, what: string, limitMs = 30_000): Promise<void> {
  const until = Date.now() + limitMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await pause(20);
  }
}

/** A barrier the test opens when it chooses. */
export function gate(): { readonly wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

// ---------------------------------------------------------------------------------------------------------------
// The Verifier double
// ---------------------------------------------------------------------------------------------------------------

/**
 * A purchase's loopback Verifier, speaking the lines of the fake executor: it answers `WELCOME\n` to the first line
 * it receives and ends the stream when the other side does. It accepts any number of connections, so that an excess
 * shows in `accepts`.
 */
export class LineVerifier {
  readonly server: net.Server;
  readonly sockets = new Set<net.Socket>();
  accepts = 0;
  open = 0;
  bytesToVerifier = 0;
  bytesFromVerifier = 0;
  /** What reached the Verifier, per accepted connection. */
  readonly received: string[] = [];
  /** When set, `WELCOME` waits for it (a session held open while the test acts). */
  holdWelcome: Promise<void> | undefined;
  /** The next this many connections are closed by the Verifier after their first line (a lost session). */
  dropAfterHello = 0;
  /**
   * When set, `WELCOME` is sent only after `forMs` of REAL time, with one `.` every `everyMs` until then (traffic that
   * keeps the front's idle timer from ending a long session; the fake executor ignores what precedes `WELCOME`).
   */
  trickle: { readonly everyMs: number; readonly forMs: number } | undefined;
  port = 0;

  constructor() {
    this.server = net.createServer((socket) => {
      this.accepts += 1;
      this.open += 1;
      this.sockets.add(socket);
      const index = this.received.push("") - 1;
      const drop = this.dropAfterHello > 0;
      if (drop) this.dropAfterHello -= 1;
      let welcomed = false;
      socket.on("data", (chunk: Buffer) => {
        this.bytesToVerifier += chunk.length;
        this.received[index] += chunk.toString("utf8");
        if (welcomed || !this.received[index]!.includes("\n")) return;
        welcomed = true;
        if (drop) {
          socket.destroy();
          return;
        }
        const welcome = (): void => {
          if (socket.destroyed) return;
          this.bytesFromVerifier += "WELCOME\n".length;
          socket.write("WELCOME\n");
        };
        const trickle = this.trickle;
        void (this.holdWelcome ?? Promise.resolve()).then(() => {
          if (trickle === undefined) return welcome();
          const until = Date.now() + trickle.forMs;
          const tick = (): void => {
            if (socket.destroyed) return;
            if (Date.now() >= until) return welcome();
            this.bytesFromVerifier += 1;
            socket.write(".");
            setTimeout(tick, trickle.everyMs);
          };
          tick();
        });
      });
      socket.on("end", () => socket.end());
      socket.on("error", () => undefined);
      socket.on("close", () => {
        this.open -= 1;
        this.sockets.delete(socket);
      });
    });
  }

  get address(): string {
    return `127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The relay in front of the witness listener
// ---------------------------------------------------------------------------------------------------------------

export type RequestKind = "attach" | "view" | "describe" | "execution" | "other";

/**
 * What the relay does with the next ATTACH request (other requests always pass):
 *  - `pass`: forwards both ways;
 *  - `drop_request`: forwards nothing and closes the client's connection (the request never arrived);
 *  - `drop_answer`: forwards the request, reads the witness's answer head, and closes both sides without passing it
 *    on (the `101` lost on the way);
 *  - `duplicate`: delivers the request twice, as a path that retransmits it: the first copy as `drop_answer`; then
 *    `between` runs; then the second copy, whose complete answer (an error envelope) is held until `beforeAnswer` has
 *    run and then passed to the client.
 */
export type RelayPlan =
  | { readonly kind: "pass" }
  | { readonly kind: "drop_request" }
  | { readonly kind: "drop_answer" }
  | { readonly kind: "duplicate"; readonly between?: (head: Buffer) => Promise<void>; readonly beforeAnswer?: () => Promise<void> | void };

export interface RelayedRequest {
  readonly kind: RequestKind;
  readonly line: string;
  /** The request's header block exactly as the requester sent it. */
  readonly head: string;
  /** The answer's status line as the witness sent it (attach requests under a plan other than `pass` only). */
  answers: string[];
  /** A view read's answer as the witness sent it (status and parsed body), when it was passed on to the requester. */
  view?: { readonly status: number; readonly body: unknown };
}

/** The nonce of an attach request's `x-subetha-session-request` header, as the witness decodes it. */
export function attachNonce(request: RelayedRequest): string | undefined {
  const value = request.head.split("\r\n").find((line) => line.toLowerCase().startsWith(`${HEADER_SESSION_REQUEST}:`));
  const paymentId = (request.line.split(" ")[1] ?? "").slice(SESSION_PATH_PREFIX.length);
  if (value === undefined) return undefined;
  const decoded = decodeSessionRequest(value.slice(value.indexOf(":") + 1).trim(), paymentId);
  return decoded.ok ? decoded.value.nonce : undefined;
}

function headEnd(buffer: Buffer): number {
  const at = buffer.indexOf("\r\n\r\n");
  return at === -1 ? -1 : at + 4;
}

function classify(head: Buffer): { kind: RequestKind; line: string } {
  const text = head.toString("latin1");
  const lines = text.split("\r\n");
  const line = lines[0] ?? "";
  const [method, target] = line.split(" ");
  const upgrade = lines.some((header) => /^upgrade\s*:/i.test(header));
  if (target !== undefined && target.startsWith(SESSION_PATH_PREFIX)) return { kind: upgrade ? "attach" : method === "GET" ? "view" : "other", line };
  if (method === "GET" && target === "/v1/witness") return { kind: "describe", line };
  if (method === "POST" && target === "/v1/executions") return { kind: "execution", line };
  return { kind: "other", line };
}

/** Reads one complete HTTP answer (head and `content-length` body) from `socket`, or what arrived before it closed. */
function readAnswer(socket: net.Socket): Promise<Buffer> {
  return new Promise((resolve) => {
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      resolve(buffer);
    };
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = headEnd(buffer);
      if (end === -1) return;
      const head = buffer.subarray(0, end).toString("latin1");
      if (head.startsWith("HTTP/1.1 101")) return finish();
      const length = /\r\ncontent-length:\s*([0-9]+)/i.exec(head);
      if (length !== null && buffer.length - end >= Number(length[1])) finish();
    });
    socket.on("error", finish);
    socket.on("close", finish);
  });
}

export class Relay {
  readonly server: net.Server;
  readonly sockets = new Set<net.Socket>();
  readonly requests: RelayedRequest[] = [];
  /** Plans for the next attach requests, in order. Empty: `pass`. */
  readonly plans: RelayPlan[] = [];
  /** Plans for the next view reads, in order (`drop_answer`: no usable answer reaches the requester). Empty: `pass`. */
  readonly viewPlans: ("pass" | "drop_answer")[] = [];
  port = 0;

  constructor(readonly backendPort: () => number) {
    this.server = net.createServer((client) => this.#accept(client));
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  count(kind: RequestKind): number {
    return this.requests.filter((request) => request.kind === kind).length;
  }

  kinds(): RequestKind[] {
    return this.requests.map((request) => request.kind);
  }

  #track(socket: net.Socket): net.Socket {
    this.sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => this.sockets.delete(socket));
    return socket;
  }

  #upstream(): net.Socket {
    return this.#track(net.connect({ host: "127.0.0.1", port: this.backendPort() }));
  }

  #accept(client: net.Socket): void {
    this.#track(client);
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = headEnd(buffer);
      if (end === -1) {
        if (buffer.length > 64 * 1024) client.destroy();
        return;
      }
      client.removeListener("data", onData);
      client.pause();
      void this.#handle(client, buffer.subarray(0, end), buffer.subarray(end));
    };
    client.on("data", onData);
  }

  async #handle(client: net.Socket, head: Buffer, rest: Buffer): Promise<void> {
    const { kind, line } = classify(head);
    const entry: RelayedRequest = { kind, line, head: head.toString("latin1"), answers: [] };
    this.requests.push(entry);
    const viewPlan = kind === "view" ? (this.viewPlans.shift() ?? "pass") : "pass";
    const plan: RelayPlan = kind === "attach" ? (this.plans.shift() ?? { kind: "pass" }) : viewPlan === "drop_answer" ? { kind: "drop_answer" } : { kind: "pass" };
    if (plan.kind === "pass") {
      const up = this.#upstream();
      if (kind === "view") {
        // Observed on the way: the witness's own answer to this view read, exactly as it is passed on.
        void readAnswer(up).then((bytes) => {
          const end = headEnd(bytes);
          let body: unknown;
          try {
            body = end === -1 ? undefined : JSON.parse(bytes.subarray(end).toString("utf8"));
          } catch {
            body = undefined;
          }
          entry.view = { status: Number(bytes.toString("latin1").split(" ")[1]), body };
        });
      }
      up.once("connect", () => {
        up.write(Buffer.concat([head, rest]));
        client.pipe(up);
        up.pipe(client);
        client.resume();
      });
      up.on("close", () => client.destroy());
      client.on("close", () => up.destroy());
      return;
    }
    if (plan.kind === "drop_request") {
      client.destroy();
      return;
    }
    const lostCopy = async (): Promise<void> => {
      const up = this.#upstream();
      const answer = readAnswer(up);
      up.once("connect", () => up.write(head));
      const bytes = await answer;
      entry.answers.push(bytes.toString("latin1").split("\r\n")[0] ?? "");
      up.destroy();
    };
    await lostCopy();
    if (plan.kind === "drop_answer") {
      client.destroy();
      return;
    }
    await plan.between?.(head);
    const second = this.#upstream();
    const answer = readAnswer(second);
    second.once("connect", () => second.write(head));
    const bytes = await answer;
    entry.answers.push(bytes.toString("latin1").split("\r\n")[0] ?? "");
    second.destroy();
    await plan.beforeAnswer?.();
    client.end(bytes);
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------------------------------------------

export interface StartWorldOptions {
  readonly stage?: RequesterExecutorStage;
  /** The one allow-list of the restricted mode (default: one throwaway address that is not the requester's payer). */
  readonly payers?: readonly string[];
}

export interface E1World {
  /** The lane R world: Router double, lab double, requester home, funding key, clock. */
  readonly r: World;
  readonly root: string;
  readonly home: string;
  /** The witness origin: the relay's. The requester sends everything here; the gateway signs texts with it. */
  readonly origin: string;
  readonly relay: Relay;
  readonly verifier: LineVerifier;
  readonly facts: FactsDouble;
  readonly dataDir: string;
  gateway: WitnessGateway;
  sessions: SessionStore;
  /** What the gateway logged (event names and fields; never a header or a body). */
  readonly logs: string[];
  /** Every address the gateway dialed for a session. */
  readonly dials: string[];
  /** When set, the gateway's dial hands its connected socket over only after this promise. */
  dialHold: Promise<void> | undefined;
  /** Payment ids of every purchase the Router double was sent, in order. */
  readonly purchased: string[];
  readonly controlFile: string;
  readonly counterFile: string;
  /** Rewrites the fake executor's control file (`session` / `prove` as its header documents them). */
  control(options?: { readonly session?: Record<string, unknown>; readonly prove?: Record<string, unknown> }): void;
  /** Lines of the fake executor's counter: `<command> executor-run-<token>`, one per binary start. */
  starts(command?: "executor-session" | "executor-prove"): string[];
  /** Requester homes whose calls the Router facts are looked up in (the root home, its children, and added ones). */
  homes(): string[];
  /** Another requester home with the same mandate (another task of the same payer). */
  addHome(name: string): string;
  /** The stage of NEW sessions, at run time (B2's seam). */
  setStage(stage: RequesterExecutorStage): void;
  /** A new gateway instance on the same data directory (a process restart), served on the same listener. */
  restartGateway(stage?: RequesterExecutorStage): Promise<void>;
  /** The real transport of a home, with the fake executor behind the real gated supervisor. */
  transport(home?: string, overrides?: Partial<RequesterExecutorOptions>): RequesterExecutorTransport;
  plan(transport: RequesterTransport, home?: string): Promise<PlanCallResult>;
  verify(transport: RequesterTransport, callNumber?: number, home?: string): Promise<VerifyResult>;
  resume(transport: RequesterTransport, callNumber?: number, home?: string): Promise<ResumeOutcome>;
  ledger(home?: string): LedgerLine[];
  session(callNumber?: number, home?: string): SessionProgress | undefined;
  runDirs(callNumber?: number, home?: string): string[];
  /** The gateway's session record of a purchase (read from its store, not through the gateway). */
  record(paymentId: string): SessionRecord | undefined;
  /** Supervisor groups started by in-process transports, or added by a test (killed on close, and waited for). */
  readonly groups: number[];
  /** Where a requester process of this world appends the process group of every supervisor it starts (one per line). */
  readonly groupsFile: string;
  /** Overrides of the Router's facts of every purchase, applied at each facts read (a purchase the Router no longer executes, say). */
  factsPatch: Partial<PurchaseFacts> | undefined;
  /** A signed attach request of the payer's for a purchase (a replay or a later attach, sent by the test). */
  attachHead(callNumber?: number, home?: string, nonce?: string): Promise<string>;
  /** One HTTP exchange of the TEST's (not counted by the relay); resolves the status and the parsed body. */
  http(method: string, target: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: unknown }>;
  /** A view read of the session record of a call, with the owner's credentials. */
  view(callNumber?: number, home?: string): Promise<{ status: number; body: unknown }>;
  /** `POST /v1/executions` for a call's purchase, signed by the payer (the witness-executor path). */
  postExecution(callNumber?: number, home?: string): Promise<{ status: number; body: unknown }>;
  close(): Promise<void>;
}

const sha256 = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

type Undo = () => Promise<void> | void;

/** Runs every step (last registered first), each even when an earlier one failed; throws the first failure after all ran. */
async function unwind(steps: Undo[]): Promise<void> {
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

/** SIGKILL to each group, then waits (bounded) until no member of it is listed any more. */
async function endGroups(pgids: readonly number[]): Promise<void> {
  for (const pgid of pgids) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // No member left.
    }
  }
  for (const pgid of pgids) await waitFor(async () => (await groupMembers(pgid)).length === 0, `the end of process group ${pgid}`, 15_000);
}

/** A world, or nothing: whatever was set up before a failure is taken down again. */
export async function startWorld(options: StartWorldOptions = {}): Promise<E1World> {
  const undo: Undo[] = [];
  try {
    return await buildWorld(options, undo);
  } catch (error) {
    await unwind(undo).catch(() => undefined);
    throw error;
  }
}

async function buildWorld(options: StartWorldOptions, undo: Undo[]): Promise<E1World> {
  const r = newWorld();
  undo.push(() => r.cleanup());
  const root = r.root;
  const dataDir = path.join(root, "witness-data");
  const runDir = path.join(root, "witness-run");
  mkdirSync(runDir, { recursive: true });
  const controlFile = path.join(root, "fake-control.json");
  const counterFile = path.join(root, "fake-counter.txt");
  const extraHomes: string[] = [];
  const logs: string[] = [];
  const dials: string[] = [];
  const purchased: string[] = [];
  const groups: number[] = [];
  const facts = new FactsDouble();
  const verifier = new LineVerifier();
  await verifier.start();
  undo.push(() => verifier.stop());
  const groupsFile = path.join(root, "groups.txt");
  const payers = options.payers ?? [privateKeyToAccount(generatePrivateKey()).address];
  let stage: RequesterExecutorStage = options.stage ?? "on";

  const homes = (): string[] => {
    const out = [r.home, ...extraHomes];
    for (const base of [r.home, ...extraHomes]) {
      const children = path.join(base, CHILDREN_DIR);
      if (existsSync(children)) for (const name of readdirSync(children)) out.push(path.join(children, name));
    }
    return out;
  };

  // The Router's facts of a purchase, as the Router knows them: what R recorded for it once its order is final.
  const sync = (paymentId: string): void => {
    // Read again at every facts read: a patch set by the test applies from the next read on.
    for (const home of homes()) {
      const calls = path.join(home, "calls");
      if (!existsSync(calls)) continue;
      for (const entry of readdirSync(calls)) {
        const dir = path.join(calls, entry);
        let call: Record<string, unknown>;
        try {
          call = JSON.parse(readFileSync(path.join(dir, "call.json"), "utf8")) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (call["paymentId"] !== paymentId || !existsSync(path.join(dir, "order_final.json"))) continue;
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
          ...(world.factsPatch ?? {}),
        };
        facts.purchases.set(paymentId, { facts: value, owner: { principalId: ACCESS.principalId, token: ACCESS.token, ownerKey: CANARY.ownerKey } });
        return;
      }
    }
  };
  const routerFacts: WitnessRouterFacts = {
    owns: (paymentId: string, caller: Caller) => {
      sync(paymentId);
      return facts.owns(paymentId, caller);
    },
    purchase: (paymentId: string, caller: Caller) => {
      sync(paymentId);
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
    return status(paymentId, ownerKey);
  };

  // The listener: the real handlers of the gateway in use (swapped on a restart; the port stays).
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => res.destroy();
  let upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void = (_req, socket) => socket.destroy();
  let stopMaintenance: () => void = () => undefined;
  const server: Server = createServer({ highWaterMark: SESSION_SOCKET_HIGH_WATER_MARK }, (req, res) => handler(req, res));
  server.on("upgrade", (req, socket, head) => upgrade(req, socket, head));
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
  const relay = new Relay(() => backendPort);
  await relay.start();
  undo.push(() => relay.stop());
  const origin = relay.origin;
  const httpOptions: WitnessHttpOptions = { allowedHosts: [`127.0.0.1:${relay.port}`], now: r.now };

  const build = async (): Promise<WitnessGateway> => {
    const sessions = new SessionStore(dataDir);
    let gateway: WitnessGateway | undefined;
    const runner = new ExecutorRunner({ lab: { file: process.execPath, prefixArgs: [FAKE_DELIVERY], srsFile: controlFile }, version: "fake-1", onCleanupFailure: () => gateway?.cleanupFailed(), killGraceMs: 300 });
    gateway = new WitnessGateway({
      config: { origin, routerRecipient: ROUTER_RECIPIENT, runDir, enabled: true, capacity: 2, catalogue: CATALOGUE, requesterExecutor: stage, requesterExecutorPayers: payers },
      store: new ExecutionStore(dataDir),
      sessions,
      facts: routerFacts,
      scheduler: new FifoScheduler({ capacity: 2 }),
      runner,
      containment: () => ({ ok: true }),
      // A fixed owner identity whose pid is never alive: a new instance takes the data directory over at once.
      owner: { pid: 4242, bootId: "boot-e1" },
      pidAlive: () => false,
      now: r.now,
      onFatal: (reason) => void logs.push(JSON.stringify({ event: "fatal", reason })),
      log: (event, fields) => void logs.push(JSON.stringify({ event, ...(fields ?? {}) })),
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
    stopMaintenance();
    stopMaintenance = gateway.startMaintenance();
    handler = witnessHandler(gateway, httpOptions);
    upgrade = verifierUpgradeHandler(gateway, httpOptions);
    world.sessions = sessions;
    sessionsRef = sessions;
    return gateway;
  };

  const control = (opts: { readonly session?: Record<string, unknown>; readonly prove?: Record<string, unknown> } = {}): void => {
    writeFileSync(controlFile, JSON.stringify({ counterFile, marker: MARKER, ...opts }));
  };
  control();

  const callOf = (callNumber: number, home: string): Record<string, unknown> => JSON.parse(readFileSync(path.join(callDirOf(home, callNumber), "call.json"), "utf8")) as Record<string, unknown>;
  const credentials = { principalId: ACCESS.principalId, token: ACCESS.token, ownerKey: CANARY.ownerKey };
  const account = privateKeyToAccount(r.fundingKey);

  const http = (method: string, target: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: unknown }> =>
    new Promise((resolve, reject) => {
      // The test's own requests go to the listener directly (with the witness's Host): the relay counts the requester's only.
      const socket = net.connect({ host: "127.0.0.1", port: backendPort });
      const lines = [`${method} ${target} HTTP/1.1`, `host: 127.0.0.1:${relay.port}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`), "connection: close"];
      if (body !== undefined) lines.push(`content-length: ${Buffer.byteLength(body)}`);
      const answer = readAnswer(socket);
      socket.on("error", reject);
      socket.once("connect", () => socket.write(`${lines.join("\r\n")}\r\n\r\n${body ?? ""}`));
      void answer.then((bytes) => {
        socket.destroy();
        const end = headEnd(bytes);
        const statusCode = Number(bytes.toString("latin1").split(" ")[1]);
        let parsed: unknown;
        try {
          parsed = end === -1 ? undefined : JSON.parse(bytes.subarray(end).toString("utf8"));
        } catch {
          parsed = undefined;
        }
        resolve({ status: statusCode, body: parsed });
      });
    });

  const world: E1World = {
    r,
    root,
    home: r.home,
    origin,
    relay,
    verifier,
    facts,
    dataDir,
    gateway: undefined as unknown as WitnessGateway,
    sessions: undefined as unknown as SessionStore,
    logs,
    dials,
    dialHold: undefined,
    purchased,
    controlFile,
    counterFile,
    control,
    starts: (command) => (existsSync(counterFile) ? readFileSync(counterFile, "utf8").split("\n").filter((line) => line.length > 0 && (command === undefined || line.startsWith(`${command} `))) : []),
    homes,
    addHome: (name) => {
      const home = path.join(root, name);
      mkdirSync(home, { recursive: true, mode: 0o700 });
      writeFileSync(path.join(home, "mandate.json"), readFileSync(path.join(r.home, "mandate.json")), { mode: 0o600 });
      extraHomes.push(home);
      return home;
    },
    setStage: (next) => {
      stage = next;
      world.gateway.setRequesterExecutor(next);
    },
    restartGateway: async (next) => {
      if (next !== undefined) stage = next;
      world.gateway = await build();
    },
    transport: (home = r.home, overrides = {}) =>
      new RequesterExecutorTransport({
        home,
        witnessOrigin: origin,
        access: ACCESS,
        signText: (text) => signPersonalWithKey(r.fundingKey, text),
        delivery: { file: process.execPath, prefixArgs: [FAKE_EXECUTOR], srsFile: controlFile },
        preflight: async () => ({ ok: true }),
        now: r.now,
        sleep: r.sleep,
        supervisor: async (file, args, gated) => {
          const run = await startGated(file, args, gated);
          groups.push(run.identity.pgid);
          return run;
        },
        killGraceMs: 300,
        ...overrides,
      }),
    plan: (transport, home = r.home) => planCall({ router: r.router, lab: r.lab, now: r.now, transport }, { home, handoffDir: r.handoff, target: TARGET, trust: "lab-fixture-ca" }),
    verify: (transport, callNumber = 1, home = r.home) => verifyCall({ router: r.router, lab: r.lab, now: r.now, sleep: r.sleep, transport }, { home, handoffDir: r.handoff, callNumber }),
    resume: (transport, callNumber = 1, home = r.home) => resumeCall({ router: r.router, lab: r.lab, now: r.now, transport }, { home, handoffDir: r.handoff, callNumber }),
    ledger: (home = r.home) => readLedger(path.join(home, "ledger.jsonl")),
    session: (callNumber = 1, home = r.home) => readExecution(callDirOf(home, callNumber))?.session,
    runDirs: (callNumber = 1, home = r.home) => {
      const dir = callDirOf(home, callNumber);
      return existsSync(dir) ? readdirSync(dir).filter((entry) => entry.startsWith("executor-run-")) : [];
    },
    record: (paymentId) => world.sessions.read(paymentId),
    groups,
    attachHead: async (callNumber = 1, home = r.home, nonce?: string) => {
      const call = callOf(callNumber, home);
      const execution = call["execution"] as { idempotencyKey: string } | undefined;
      const fields = {
        witnessOrigin: origin,
        paymentId: String(call["paymentId"]),
        orderId: String(call["orderId"]),
        intentSha256: String(call["intentSha256"]),
        finalOrderSha256: String(call["finalOrderSha256"]),
        nonce: nonce ?? execution?.idempotencyKey ?? "c".repeat(32),
        expiresAtMs: r.now() + 60_000,
      };
      const payerSignature = await account.signMessage({ message: sessionRequestText(fields) });
      const headers = attachRequestHeaders(credentials, { version: SESSION_REQUEST_VERSION, paymentId: fields.paymentId, orderId: fields.orderId, intentSha256: fields.intentSha256, finalOrderSha256: fields.finalOrderSha256, nonce: fields.nonce, expiresAtMs: fields.expiresAtMs, payerSignature });
      const lines = [`GET ${SESSION_PATH_PREFIX}${fields.paymentId} HTTP/1.1`, `host: 127.0.0.1:${relay.port}`, ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`)];
      return `${lines.join("\r\n")}\r\n\r\n`;
    },
    http,
    view: (callNumber = 1, home = r.home) => http("GET", `${SESSION_PATH_PREFIX}${String(callOf(callNumber, home)["paymentId"])}`, viewRequestHeaders(credentials)),
    postExecution: async (callNumber = 1, home = r.home) => {
      const call = callOf(callNumber, home);
      const fields = { witnessOrigin: origin, paymentId: String(call["paymentId"]), orderId: String(call["orderId"]), intentSha256: String(call["intentSha256"]), finalOrderSha256: String(call["finalOrderSha256"]), idempotencyKey: "d".repeat(32), expiresAtMs: r.now() + 60_000 };
      const payerSignature = await account.signMessage({ message: executionRequestText(fields) });
      const body = JSON.stringify({ version: "subetha-exec-request-v1", paymentId: fields.paymentId, orderId: fields.orderId, intentSha256: fields.intentSha256, finalOrderSha256: fields.finalOrderSha256, idempotencyKey: fields.idempotencyKey, expiresAtMs: fields.expiresAtMs, payerSignature });
      return http("POST", "/v1/executions", { ...viewRequestHeaders(credentials), "content-type": "application/json" }, body);
    },
    groupsFile,
    factsPatch: undefined,
    close: async () => {
      // Processes first (the groups this process and the requester processes started, then anything still naming
      // the root), each waited for; then the listeners and the directories, every step run whatever the others did.
      const recorded = existsSync(groupsFile) ? readFileSync(groupsFile, "utf8").split("\n").filter((line) => /^[0-9]+$/.test(line)).map(Number) : [];
      undo.push(() => killProcessesUnder(root));
      undo.push(() => endGroups([...new Set([...groups.splice(0), ...recorded])]));
      await unwind(undo);
    },
  };
  world.gateway = await build();
  return world;
}

/** Sends exactly `bytes` to a loopback port and resolves the answer's status and parsed JSON body (none: undefined). */
export function exchange(port: number, bytes: string | Buffer): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const answer = readAnswer(socket);
    socket.on("error", reject);
    socket.once("connect", () => socket.write(bytes));
    void answer.then((received) => {
      socket.destroy();
      const end = headEnd(received);
      let body: unknown;
      try {
        body = end === -1 ? undefined : JSON.parse(received.subarray(end).toString("utf8"));
      } catch {
        body = undefined;
      }
      resolve({ status: Number(received.toString("latin1").split(" ")[1]), body });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Processes and plaintext
// ---------------------------------------------------------------------------------------------------------------

/** Live processes whose command line names something under `root` (every supervisor and binary of this world does). */
export async function processesUnder(root: string): Promise<ListedProcess[]> {
  return (await listProcesses()).filter((entry) => entry.command.includes(root) && entry.pid !== process.pid);
}

/** Live members of a process group. */
export async function groupMembers(pgid: number): Promise<ListedProcess[]> {
  return (await listProcesses()).filter((entry) => entry.pgid === pgid);
}

export async function killProcessesUnder(root: string): Promise<void> {
  let listed: ListedProcess[] = [];
  try {
    listed = await processesUnder(root);
  } catch {
    return;
  }
  for (const entry of listed) {
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      // Gone.
    }
  }
  const pids = new Set(listed.map((entry) => entry.pid));
  await waitFor(async () => !(await listProcesses()).some((entry) => pids.has(entry.pid)), "the end of the processes under the root", 15_000);
}

/**
 * E-4, observed on the wire: every attach of a call carries the call's own nonce (its `idempotencyKey`), and every
 * attach after the first directly follows a view read of the same purchase that the witness answered
 * `404 session_not_found` — the one authoritative "no claim exists".
 */
export function attachDiscipline(world: E1World, callNumber = 1, home: string = world.home): void {
  const call = JSON.parse(readFileSync(path.join(callDirOf(home, callNumber), "call.json"), "utf8")) as { paymentId: string; execution?: { idempotencyKey: string } };
  const mine = world.relay.requests.filter((request) => (request.kind === "attach" || request.kind === "view") && request.line.includes(`${SESSION_PATH_PREFIX}${call.paymentId} `));
  mine.forEach((request, index) => {
    if (request.kind !== "attach") return;
    expect(attachNonce(request)).toBe(call.execution?.idempotencyKey);
    if (!mine.slice(0, index).some((earlier) => earlier.kind === "attach")) return;
    const previous = mine[index - 1];
    expect(previous?.kind).toBe("view");
    expect(previous?.view).toMatchObject({ status: 404, body: { error: "session_not_found" } });
  });
}

const needlesOf = (markers: readonly string[]): Buffer[] =>
  markers.flatMap((marker) => {
    const hex = Buffer.from(marker, "utf8").toString("hex");
    return [Buffer.from(marker, "utf8"), Buffer.from(hex, "utf8"), Buffer.from(hex.toUpperCase(), "utf8")];
  });

/** Whether `text` (captured output, a log line) holds any of `markers`, as text or hex-encoded (either case). */
export function holdsMarker(text: string | Buffer, markers: readonly string[]): boolean {
  const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
  return needlesOf(markers).some((needle) => bytes.includes(needle));
}

/**
 * Every file under the world's root — the requester's homes, the hand-off directory, the witness's data and run
 * directories, the pause directory and anything else this world's processes write — that holds the plaintext marker
 * (text or hex), except the one fixture that carries it by design: the fake executor's control file.
 */
export function plaintextFiles(world: E1World): string[] {
  return markerFiles([world.root], [MARKER]).filter((file) => file !== world.controlFile);
}

/** Files under `roots` that contain any of `markers`, as text or hex-encoded (either case). */
export function markerFiles(roots: readonly string[], markers: readonly string[]): string[] {
  const needles = needlesOf(markers);
  const found: string[] = [];
  const pending = roots.filter((root) => existsSync(root));
  while (pending.length > 0) {
    const current = pending.pop()!;
    const stat = lstatSync(current);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current)) pending.push(path.join(current, name));
      continue;
    }
    if (!stat.isFile()) continue;
    const bytes = readFileSync(current);
    if (needles.some((needle) => bytes.includes(needle))) found.push(current);
  }
  return found.sort();
}

// ---------------------------------------------------------------------------------------------------------------
// The kill daemon's view of this process: the Router double and the clock over loopback HTTP
// ---------------------------------------------------------------------------------------------------------------

export async function startRpc(w: E1World): Promise<{ readonly origin: string; close(): Promise<void> }> {
  const router = w.r.router as unknown as Record<string, (...input: unknown[]) => Promise<unknown>>;
  const answer = async (op: string, args: Record<string, unknown> | null): Promise<unknown> => {
    switch (op) {
      case "clock":
        return null;
      case "sleep":
        w.r.clock += Math.max(Number(args?.["ms"] ?? 0), 1);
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** The sha256 of a file's bytes. */
export const fileSha256 = (file: string): string => sha256Hex(readFileSync(file));

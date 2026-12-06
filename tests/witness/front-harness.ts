/**
 * Test harness of the Verifier front (requester-executor design 4; task B1), on top of the gateway harness:
 *
 *  - `VerifierDouble`: a counting TCP server standing in for a purchase's loopback Verifier. Accepts and bytes are
 *    counted here, outside the code under test;
 *  - `FrontHarness`: a gateway with the mode on, the dial observed, per-purchase facts delays, helpers to build and
 *    sign 3.1 session requests, and the HTTP listener with the upgrade handler;
 *  - `rawRequest`: an HTTP/1.1 client over a plain socket (the exact bytes of a request are the test's);
 *  - a DAEMON MODE: this same file run as its own OS process (`node --import tsx front-harness.ts`, selected by the
 *    environment variable `FRONT_DAEMON_CONFIG`) is a real gateway process on a given data directory, which the
 *    failure tests pause at a named step of a session-record publication and kill with SIGKILL (RT-29).
 *
 * No key material is in the repository: payers are generated per run.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { writeHeapSnapshot } from "node:v8";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { canonicalJson, type PurchaseFacts } from "../../packages/protocol/src/witness.js";
import { encodeSessionRequest, SESSION_PATH_PREFIX, SESSION_REQUEST_VERSION, SESSION_UPGRADE_TOKEN, sessionRequestText, type VerifierSessionRequest } from "../../packages/protocol/src/verifier-session.js";
import {
  encodeGranteeRequest,
  GRANT_PATH,
  GRANT_UPGRADE_TOKEN,
  GRANT_VERSION,
  grantBody,
  GRANTEE_REQUEST_VERSION,
  granteeSessionText,
  grantSessionPath,
  grantSha256,
  grantText,
  grantTextOf,
  grantViewPath,
  HEADER_GRANT_SESSION_REQUEST,
  type BodyPrivacyState,
  type ExecutionGrant,
  type GranteeSessionRequest,
} from "../../packages/protocol/src/execution-grant.js";
import { pidAlive } from "../../witness/src/containment.js";
import { ExecutorRunner } from "../../witness/src/executor.js";
import { WitnessGateway, type Answer, type AttachSessionResult } from "../../witness/src/gateway.js";
import { GRANT_LIMITS_V1, GrantLimits, type GrantLimitValues } from "../../witness/src/grant-limits.js";
import { GrantStore, type GrantRegistration } from "../../witness/src/grant-store.js";
import { startWitnessServer } from "../../witness/src/http.js";
import type { Caller, WitnessRouterFacts } from "../../witness/src/router-facts.js";
import { FifoScheduler } from "../../witness/src/scheduler.js";
import { SessionStore, type SessionRecord } from "../../witness/src/session-store.js";
import { ExecutionStore, recordKey } from "../../witness/src/store.js";
import { FAKE_DELIVERY, Harness, ORIGIN, PAYER, ROUTER_RECIPIENT, type Purchase } from "./harness.js";

export const HOST = "witness.test";
export const FRONT_HARNESS_FILE = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(FRONT_HARNESS_FILE), "..", "..");

export type Account = ReturnType<typeof privateKeyToAccount>;
export const newAccount = (): Account => privateKeyToAccount(generatePrivateKey());

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Lets the event loop run `count` full turns (timers, I/O callbacks, immediates): a barrier in loop turns, not in
 * time, for "everything already queued has been processed".
 */
export async function turns(count = 5): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** A promise and the function that resolves it: an explicit barrier a test opens when it chooses. */
export function gate(): { readonly wait: Promise<void>; open(): void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

/** Polls until `check` is true; fails after `limitMs` (generous: a loaded machine must not fail a correct run). */
export async function until(check: () => boolean, limitMs = 20_000, what = "condition"): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > limitMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The Verifier double
// ---------------------------------------------------------------------------------------------------------------

/** A loopback TCP server that counts what reaches it. One per test; it accepts any number so that excess shows. */
export class VerifierDouble {
  readonly server: net.Server;
  readonly sockets: net.Socket[] = [];
  /** Connections accepted, ever. */
  accepts = 0;
  /** Connections open right now, and the most there ever were at once. */
  open = 0;
  maxOpen = 0;
  /** Connections that have been closed. */
  closed = 0;
  /** Bytes received over all connections. */
  bytes = 0;
  readonly received: Buffer[] = [];
  port = 0;

  constructor() {
    this.server = net.createServer((socket) => {
      this.accepts += 1;
      this.open += 1;
      this.maxOpen = Math.max(this.maxOpen, this.open);
      this.sockets.push(socket);
      socket.on("data", (chunk: Buffer) => {
        this.bytes += chunk.length;
        this.received.push(chunk);
      });
      socket.on("error", () => undefined);
      socket.on("close", () => {
        this.open -= 1;
        this.closed += 1;
      });
    });
  }

  get address(): string {
    return `127.0.0.1:${this.port}`;
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  receivedBytes(): Buffer {
    return Buffer.concat(this.received);
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The raw HTTP client
// ---------------------------------------------------------------------------------------------------------------

export interface RawResponse {
  readonly status: number;
  /** Lower-cased names; the last value of a repeated name. */
  readonly headers: Readonly<Record<string, string>>;
  /** The exact header block, up to and including the empty line. */
  readonly head: string;
  /** Every byte received after the header block, so far. */
  after(): Buffer;
  /** The body parsed as JSON (`undefined` when it is not JSON). */
  json(): unknown;
  readonly socket: net.Socket;
  /** Resolves when the socket has closed. */
  readonly closed: Promise<void>;
  isClosed(): boolean;
}

/**
 * Sends exactly `request` (and `extra`, in the same write) and resolves once the response head has arrived — for a
 * JSON answer, once its `content-length` bytes are there. Resolves to `undefined` when the connection closes without
 * a complete response head.
 */
export function rawRequest(port: number, request: string, options: { readonly extra?: Buffer } = {}): Promise<RawResponse | undefined> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let headEnd = -1;
    let done = false;
    let isClosed = false;
    let markClosed!: () => void;
    const closed = new Promise<void>((r) => (markClosed = r));
    const all = (): Buffer => Buffer.concat(chunks);
    const finish = (): void => {
      if (done) return;
      const buffer = all();
      if (headEnd === -1) headEnd = buffer.indexOf("\r\n\r\n");
      if (headEnd === -1) return;
      const head = buffer.subarray(0, headEnd + 4).toString("latin1");
      const lines = head.split("\r\n");
      const status = Number((lines[0] ?? "").split(" ")[1]);
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) headers[line.slice(0, colon).toLowerCase()] = line.slice(colon + 1).trim();
      }
      const length = headers["content-length"] === undefined ? 0 : Number(headers["content-length"]);
      if (status !== 101 && buffer.length - (headEnd + 4) < length) return;
      done = true;
      const start = headEnd + 4;
      const after = (): Buffer => all().subarray(start);
      resolve({
        status,
        headers,
        head,
        after,
        json: () => {
          try {
            return JSON.parse(after().toString("utf8")) as unknown;
          } catch {
            return undefined;
          }
        },
        socket,
        closed,
        isClosed: () => isClosed,
      });
    };
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      finish();
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      isClosed = true;
      markClosed();
      finish();
      if (!done) {
        done = true;
        resolve(undefined);
      }
    });
    socket.on("connect", () => {
      socket.setNoDelay(true);
      socket.write(options.extra === undefined ? Buffer.from(request, "latin1") : Buffer.concat([Buffer.from(request, "latin1"), options.extra]));
    });
  });
}

/** The header block of a request to the session route: the request line, `host`, then `headers` in the given order. */
export function requestText(paymentId: string, headers: readonly (readonly [string, string])[], options: { readonly method?: string; readonly target?: string; readonly host?: string | null } = {}): string {
  const lines = [`${options.method ?? "GET"} ${options.target ?? `${SESSION_PATH_PREFIX}${paymentId}`} HTTP/1.1`];
  if (options.host !== null) lines.push(`host: ${options.host ?? HOST}`);
  for (const [name, value] of headers) lines.push(`${name}: ${value}`);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// The gateway with the front
// ---------------------------------------------------------------------------------------------------------------

export interface SessionRequestOptions {
  readonly nonce?: string;
  readonly expiresAtMs?: number;
  readonly signer?: Account;
  readonly orderId?: string;
  readonly intentSha256?: string;
  readonly finalOrderSha256?: string;
  readonly origin?: string;
  /** Signs this text instead of the 3.1 text (another kind of signature). */
  readonly signedText?: string;
}

export class FrontHarness extends Harness {
  readonly verifier = new VerifierDouble();
  sessions!: SessionStore;
  /** Every address the gateway dialed, in order (the dial seam; it then connects for real). */
  readonly dials: string[] = [];
  /** The sockets the dial seam connected, in order. */
  readonly dialed: net.Socket[] = [];
  /** When set, the dial seam hands its connected socket over only after this promise (an injected dial that is late). */
  dialHold: Promise<void> | undefined;
  /** When true the gateway is built without the dial seam: its own loopback dial runs (and `dials` stays empty). */
  defaultDial = false;
  /** Facts reads that have started, by payment id. */
  readonly factsStarted: string[] = [];
  /** Facts reads that have answered (or failed), by payment id. */
  readonly factsDone: string[] = [];
  /** A facts read of this purchase waits for this promise first (a slow Router answer). */
  readonly factsWait = new Map<string, Promise<void>>();
  /** The authentication budget of the next gateway built (default: the gateway's own 15 s). */
  authBudgetMs: number | undefined;
  /** The idle timeout of the next gateway built (default: the gateway's own 30 s). */
  idleMs: number | undefined;
  /** The pause file of this harness's gateways (`config.sessionPauseFile` must name it for it to be read). */
  get pauseFile(): string {
    return path.join(this.root, "session-pause");
  }
  /** Puts `content` in place as the runbook says: a complete temporary file renamed onto the path. */
  writePause(content: string): void {
    const temp = `${this.pauseFile}.tmp`;
    writeFileSync(temp, content);
    renameSync(temp, this.pauseFile);
  }
  removePause(): void {
    rmSync(this.pauseFile, { force: true });
  }
  /** Results of successful `attach` calls, ended on cleanup. */
  readonly attached: Extract<AttachSessionResult, { ok: true }>[] = [];
  readonly servers: Server[] = [];
  readonly clients: net.Socket[] = [];
  /** Sockets the HTTP listener accepted (their configuration is asserted). */
  readonly accepted: net.Socket[] = [];

  constructor() {
    super();
    this.config = { requesterExecutor: "on" };
  }

  /** A new gateway instance on the same directories (a process restart), with a new scheduler and the front's seams. */
  override build(capacity = 2): WitnessGateway {
    this.scheduler = new FifoScheduler({ capacity });
    this.store = new ExecutionStore(this.dataDir);
    this.sessions = new SessionStore(this.dataDir);
    let gateway: WitnessGateway | undefined;
    this.runner = new ExecutorRunner({ lab: { file: process.execPath, prefixArgs: [FAKE_DELIVERY], srsFile: this.controlFile }, version: "fake-1", onCleanupFailure: () => gateway?.cleanupFailed(), killGraceMs: 300 });
    const facts: WitnessRouterFacts = {
      owns: (paymentId, caller) => this.facts.owns(paymentId, caller),
      purchase: async (paymentId, caller) => {
        this.factsStarted.push(paymentId);
        this.factsCallers.push({ paymentId, caller });
        const wait = this.factsWait.get(paymentId);
        if (wait !== undefined) await wait;
        try {
          return await this.facts.purchase(paymentId, caller);
        } finally {
          this.factsDone.push(paymentId);
        }
      },
    };
    // Worker-executor mode (task WS1): only a harness whose config switches the mode on gets the grant seams; every
    // other harness builds its gateway exactly as before (the gateway then opens its own default grant store).
    // Task WS2: a stage given by name (`off`, `restricted`, `on`) gets them too, so a restart at another stage keeps
    // `grants` and `grantLimits` pointing at the gateway in use.
    const stage = this.config.workerExecutor;
    const grantSeams = stage === true || stage === "on" || stage === "restricted" || stage === "off" ? this.buildGrantSeams() : {};
    gateway = new WitnessGateway({
      config: { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT, runDir: this.runDir, enabled: true, capacity, catalogue: { version: "test-1", profiles: [] }, ...this.config },
      store: this.store,
      sessions: this.sessions,
      ...grantSeams,
      facts,
      scheduler: this.scheduler,
      runner: this.runner,
      containment: () => this.containment(),
      owner: { pid: this.pid, bootId: this.bootId },
      pidAlive: (pid) => this.alive.has(pid),
      now: () => this.now(),
      onFatal: (reason) => this.fatals.push(reason),
      log: (event, fields) => this.logs.push(JSON.stringify({ event, ...(fields ?? {}) })),
      ...(this.defaultDial ? {} : { dialVerifier: (address: string) => this.#dial(address) }),
      ...(this.authBudgetMs === undefined ? {} : { sessionAuthBudgetMs: this.authBudgetMs }),
      ...(this.idleMs === undefined ? {} : { sessionIdleMs: this.idleMs }),
      ...(this.bodyPrivacyState === undefined ? {} : { bodyPrivacyState: this.bodyPrivacyState }),
    });
    this.gateway = gateway;
    return gateway;
  }

  /** Task WS2: the body-privacy state the next gateway's description is worded for (default: the release's). */
  bodyPrivacyState: BodyPrivacyState | undefined;

  /** The gateway's clock (and the front's, when served through `serve`). */
  now(): number {
    return Date.now() + this.offsetMs;
  }

  #dial(address: string): Promise<net.Socket> {
    this.dials.push(address);
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: Number(address.slice(address.lastIndexOf(":") + 1)) });
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.removeListener("error", reject);
        socket.on("error", () => undefined);
        this.dialed.push(socket);
        const hold = this.dialHold;
        if (hold === undefined) resolve(socket);
        else void hold.then(() => resolve(socket));
      });
    });
  }

  /** A purchase whose Verifier is this harness's double. */
  bought(overrides: Partial<PurchaseFacts> = {}): Purchase {
    return this.purchase({ verifierAddress: this.verifier.address, ...overrides });
  }

  /** The owner of a purchase is another principal from now on (many principals in one test). */
  ownedBy(p: Purchase, principalId: string): Purchase {
    const owner: Caller = { ...p.owner, principalId };
    this.facts.purchases.get(p.paymentId)!.owner = owner;
    return { ...p, owner };
  }

  async sessionRequest(p: Purchase, options: SessionRequestOptions = {}): Promise<VerifierSessionRequest> {
    const fields = {
      witnessOrigin: options.origin ?? ORIGIN,
      paymentId: p.paymentId,
      orderId: options.orderId ?? p.orderId,
      intentSha256: options.intentSha256 ?? p.intentSha256,
      finalOrderSha256: options.finalOrderSha256 ?? p.finalOrderSha256,
      nonce: options.nonce ?? "b".repeat(32),
      expiresAtMs: options.expiresAtMs ?? this.now() + 60_000,
    };
    const payerSignature = await (options.signer ?? PAYER).signMessage({ message: options.signedText ?? sessionRequestText(fields) });
    return { version: SESSION_REQUEST_VERSION, paymentId: fields.paymentId, orderId: fields.orderId, intentSha256: fields.intentSha256, finalOrderSha256: fields.finalOrderSha256, nonce: fields.nonce, expiresAtMs: fields.expiresAtMs, payerSignature };
  }

  /** The encoded `x-subetha-session-request` value. */
  async sessionHeader(p: Purchase, options: SessionRequestOptions = {}): Promise<string> {
    return encodeSessionRequest(await this.sessionRequest(p, options));
  }

  /** `gateway.attachSession` directly (no HTTP). A successful result is remembered and ended on cleanup. */
  async attach(p: Purchase, options: SessionRequestOptions & { readonly header?: string; readonly ip?: string; readonly credentials?: Partial<Caller>; readonly clientAlive?: () => boolean; readonly cancelled?: () => boolean } = {}): Promise<AttachSessionResult> {
    const header = options.header ?? (await this.sessionHeader(p, options));
    const result = await this.gateway.attachSession({
      paymentId: p.paymentId,
      sessionRequestHeader: header,
      headers: this.headers(p, options.credentials ?? {}),
      ip: options.ip ?? "203.0.113.7",
      clientAlive: options.clientAlive ?? (() => true),
      cancelled: options.cancelled ?? (() => false),
    });
    if (result.ok) this.attached.push(result);
    return result;
  }

  view(p: Purchase, credentials: Partial<Caller> = {}, ip = "203.0.113.9") {
    return this.gateway.getSession(p.paymentId, this.headers(p, credentials), ip);
  }

  /** The session record file of a purchase. */
  recordFile(p: Purchase | string): string {
    return path.join(this.sessions.sessionsDir, `${recordKey(typeof p === "string" ? p : p.paymentId)}.json`);
  }

  /**
   * The HTTP listener with the upgrade handler. The client address is the request's `x-test-ip` header when present
   * (many addresses from one test process); the front's clock is the gateway's unless `now` is given.
   */
  async serve(options: { readonly now?: () => number } = {}): Promise<number> {
    const server = await startWitnessServer(this.gateway, {
      port: 0,
      host: "127.0.0.1",
      allowedHosts: [HOST],
      clientIp: (req: IncomingMessage) => (typeof req.headers["x-test-ip"] === "string" ? req.headers["x-test-ip"] : (req.socket.remoteAddress ?? "unknown")),
      now: options.now ?? (() => this.now()),
    });
    server.on("connection", (socket) => this.accepted.push(socket));
    this.servers.push(server);
    return (server.address() as AddressInfo).port;
  }

  credentialHeaders(p: Purchase, override: Partial<Caller> = {}): [string, string][] {
    const caller = { ...p.owner, ...override };
    return [
      ["x-router-principal", caller.principalId],
      ["authorization", `Bearer ${caller.token}`],
      ["x-router-owner-key", caller.ownerKey],
    ];
  }

  /** The header block of a well-formed attach (design 3.2). `ip` becomes the client address the gateway sees. */
  async attachText(p: Purchase, options: SessionRequestOptions & { readonly header?: string; readonly ip?: string; readonly credentials?: Partial<Caller>; readonly more?: readonly (readonly [string, string])[] } = {}): Promise<string> {
    const header = options.header ?? (await this.sessionHeader(p, options));
    return requestText(p.paymentId, [
      ["connection", "Upgrade"],
      ["upgrade", SESSION_UPGRADE_TOKEN],
      ...this.credentialHeaders(p, options.credentials ?? {}),
      ["x-subetha-session-request", header],
      ...(options.ip === undefined ? [] : ([["x-test-ip", options.ip]] as const)),
      ...(options.more ?? []),
    ]);
  }

  /** One attach over HTTP. The client socket is remembered and destroyed on cleanup. */
  async httpAttach(port: number, p: Purchase, options: Parameters<FrontHarness["attachText"]>[1] & { readonly extra?: Buffer } = {}): Promise<RawResponse | undefined> {
    const response = await rawRequest(port, await this.attachText(p, options), options.extra === undefined ? {} : { extra: options.extra });
    if (response !== undefined) this.clients.push(response.socket);
    return response;
  }

  /** One view read over HTTP. */
  async httpView(port: number, p: Purchase, options: { readonly credentials?: Partial<Caller>; readonly ip?: string } = {}): Promise<RawResponse | undefined> {
    const response = await rawRequest(port, requestText(p.paymentId, [...this.credentialHeaders(p, options.credentials ?? {}), ["x-test-ip", options.ip ?? "198.51.100.200"], ["connection", "close"]]));
    if (response !== undefined) this.clients.push(response.socket);
    return response;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Worker-executor mode (task WS1): grants, registrations, the grantee's attach. Additions only.
  // -------------------------------------------------------------------------------------------------------------

  /** Every facts read the gateway made, with the credentials it presented (whose credentials read which purchase). */
  readonly factsCallers: { readonly paymentId: string; readonly caller: Caller }[] = [];
  /** The registration store and the limits of the last gateway built with `config.workerExecutor: true`. */
  grants!: GrantStore;
  grantLimits!: GrantLimits;
  /** The limit values of the next gateway built (default: design 5.4's). */
  grantLimitValues: GrantLimitValues = GRANT_LIMITS_V1;

  /** The grant seams of a gateway with the mode on: its own store on the data directory, limits on the harness clock. */
  buildGrantSeams(): { readonly grants: GrantStore; readonly grantLimits: GrantLimits; readonly grantCredentialsMax?: number } {
    this.grants = new GrantStore(this.dataDir);
    this.grantLimits = new GrantLimits(this.grantLimitValues, () => this.now());
    return { grants: this.grants, grantLimits: this.grantLimits, ...(this.grantCredentialsMax === undefined ? {} : { grantCredentialsMax: this.grantCredentialsMax }) };
  }
  /** A lower bound on the owners' credentials the next gateway keeps in memory (default: the gateway's own 1,024). */
  grantCredentialsMax: number | undefined;

  /** A grant for `p` to `grantee`, signed by the payer (text 7.5 with this harness's origin unless overridden). */
  async grant(p: Purchase, grantee: string, options: GrantOptions = {}): Promise<ExecutionGrant> {
    const fields = {
      witnessOrigin: options.origin ?? ORIGIN,
      paymentId: options.paymentId ?? p.paymentId,
      orderId: options.orderId ?? p.orderId,
      intentSha256: options.intentSha256 ?? p.intentSha256,
      finalOrderSha256: options.finalOrderSha256 ?? p.finalOrderSha256,
      grantee,
      nonce: options.nonce ?? "a".repeat(32),
      expiresAtMs: options.expiresAtMs ?? this.now() + 60_000,
    };
    const payerSignature = await (options.signer ?? PAYER).signMessage({ message: options.signedText ?? grantText(fields) });
    return { version: GRANT_VERSION, paymentId: fields.paymentId, orderId: fields.orderId, intentSha256: fields.intentSha256, finalOrderSha256: fields.finalOrderSha256, grantee, nonce: fields.nonce, expiresAtMs: fields.expiresAtMs, payerSignature };
  }

  /** The digest the witness records for a grant: of the 7.5 text with the witness's own origin. */
  grantDigest(grant: ExecutionGrant): string {
    return grantSha256(grantTextOf(grant, ORIGIN));
  }

  /** `gateway.registerGrant` directly (no HTTP), with the owner's credentials of `p` unless overridden. */
  register(p: Purchase, grant: ExecutionGrant, options: { readonly credentials?: Partial<Caller>; readonly ip?: string; readonly body?: Uint8Array } = {}): Promise<Answer> {
    return this.gateway.registerGrant({ body: options.body ?? Buffer.from(grantBody(grant), "utf8"), headers: this.headers(p, options.credentials ?? {}), ip: options.ip ?? "203.0.113.21" });
  }

  /** `gateway.readGrant` directly. */
  grantView(p: Purchase, credentials: Partial<Caller> = {}, ip = "203.0.113.22"): Promise<Answer> {
    return this.gateway.readGrant({ paymentId: p.paymentId, headers: this.headers(p, credentials), ip });
  }

  /** A grantee session request (text 7.6) for `grantDigest`, signed by `worker`. */
  async granteeRequest(p: Purchase | string, grantDigest: string, worker: Account, options: GranteeRequestOptions = {}): Promise<GranteeSessionRequest> {
    const fields = {
      witnessOrigin: options.origin ?? ORIGIN,
      paymentId: typeof p === "string" ? p : p.paymentId,
      grantSha256: grantDigest,
      nonce: options.nonce ?? "c".repeat(32),
      expiresAtMs: options.expiresAtMs ?? this.now() + 30_000,
    };
    const granteeSignature = await worker.signMessage({ message: options.signedText ?? granteeSessionText(fields) });
    return { version: GRANTEE_REQUEST_VERSION, paymentId: fields.paymentId, grantSha256: fields.grantSha256, nonce: fields.nonce, expiresAtMs: fields.expiresAtMs, granteeSignature };
  }

  /** The encoded `x-subetha-grant-session-request` value. */
  async granteeHeader(p: Purchase | string, grantDigest: string, worker: Account, options: GranteeRequestOptions = {}): Promise<string> {
    return encodeGranteeRequest(await this.granteeRequest(p, grantDigest, worker, options));
  }

  /** `gateway.attachGrantee` directly (no HTTP). A successful result is remembered and ended on cleanup. */
  async attachGrantee(p: Purchase | string, header: string, options: { readonly ip?: string; readonly clientAlive?: () => boolean; readonly cancelled?: () => boolean } = {}): Promise<AttachSessionResult> {
    const result = await this.gateway.attachGrantee({
      paymentId: typeof p === "string" ? p : p.paymentId,
      grantRequestHeader: header,
      ip: options.ip ?? "203.0.113.31",
      clientAlive: options.clientAlive ?? (() => true),
      cancelled: options.cancelled ?? (() => false),
    });
    if (result.ok) this.attached.push(result);
    return result;
  }

  /** The registration record file of a purchase. */
  grantRecordFile(p: Purchase | string): string {
    return path.join(this.grants.grantsDir, `${recordKey(typeof p === "string" ? p : p.paymentId)}.json`);
  }

  /** One registration over HTTP: the exact body `grantBody(grant)` unless `body` is given. */
  async httpRegister(port: number, p: Purchase, grant: ExecutionGrant, options: GrantHttpOptions & { readonly body?: string; readonly contentType?: string | null } = {}): Promise<RawResponse | undefined> {
    const body = Buffer.from(options.body ?? grantBody(grant), "utf8");
    const headers: (readonly [string, string])[] = [
      ...(options.credentials === null ? [] : this.credentialHeaders(p, options.credentials ?? {})),
      ...(options.contentType === null ? [] : ([["content-type", options.contentType ?? "application/json"]] as [string, string][])),
      ["content-length", String(body.length)],
      ["x-test-ip", options.ip ?? "198.51.100.210"],
      ["connection", "close"],
      ...(options.more ?? []),
    ];
    const response = await rawRequest(port, requestText(p.paymentId, headers, { method: "POST", target: GRANT_PATH }), { extra: body });
    if (response !== undefined) this.clients.push(response.socket);
    return response;
  }

  /** One grant view read over HTTP. `credentials: null` sends none. */
  async httpGrantView(port: number, p: Purchase | string, options: GrantHttpOptions = {}): Promise<RawResponse | undefined> {
    const paymentId = typeof p === "string" ? p : p.paymentId;
    const headers: (readonly [string, string])[] = [
      ...(options.credentials === null || typeof p === "string" ? [] : this.credentialHeaders(p, options.credentials ?? {})),
      ["x-test-ip", options.ip ?? "198.51.100.211"],
      ["connection", "close"],
      ...(options.more ?? []),
    ];
    const response = await rawRequest(port, requestText(paymentId, headers, { target: grantViewPath(paymentId) }));
    if (response !== undefined) this.clients.push(response.socket);
    return response;
  }

  /** The header block of a well-formed grantee attach (design 3.4): no Router credential header. */
  granteeAttachText(p: Purchase | string, header: string, options: { readonly ip?: string; readonly more?: readonly (readonly [string, string])[] } = {}): string {
    const paymentId = typeof p === "string" ? p : p.paymentId;
    return requestText(
      paymentId,
      [["connection", "Upgrade"], ["upgrade", GRANT_UPGRADE_TOKEN], [HEADER_GRANT_SESSION_REQUEST, header], ...(options.ip === undefined ? [] : ([["x-test-ip", options.ip]] as const)), ...(options.more ?? [])],
      { target: grantSessionPath(paymentId) },
    );
  }

  /** One grantee attach over HTTP. The client socket is remembered and destroyed on cleanup. */
  async httpGranteeAttach(port: number, p: Purchase | string, header: string, options: { readonly ip?: string; readonly more?: readonly (readonly [string, string])[]; readonly extra?: Buffer } = {}): Promise<RawResponse | undefined> {
    const response = await rawRequest(port, this.granteeAttachText(p, header, options), options.extra === undefined ? {} : { extra: options.extra });
    if (response !== undefined) this.clients.push(response.socket);
    return response;
  }

  /** Ends everything a test left open: client sockets, sessions, listeners, the Verifier double, the scheduler. */
  async cleanup(): Promise<void> {
    for (const socket of this.clients.splice(0)) socket.destroy();
    for (const session of this.attached.splice(0)) {
      session.verifier.destroy();
      session.onEnd("peer_closed", { toVerifier: 0, fromVerifier: 0 });
    }
    for (const server of this.servers.splice(0)) {
      server.closeAllConnections();
      for (const socket of this.accepted) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await this.verifier.stop();
    await this.scheduler?.drain();
  }
}

/** A started `FrontHarness` with its Verifier double listening. */
export async function frontHarness(setup: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  const h = new FrontHarness();
  await h.verifier.start();
  setup(h);
  await h.started();
  return h;
}

export interface GrantOptions {
  readonly paymentId?: string;
  readonly nonce?: string;
  readonly expiresAtMs?: number;
  readonly signer?: Account;
  readonly orderId?: string;
  readonly intentSha256?: string;
  readonly finalOrderSha256?: string;
  /** The witness origin in the signed text (the gateway always rebuilds the text with its own). */
  readonly origin?: string;
  /** Signs this text instead of the 7.5 text (another kind of signature). */
  readonly signedText?: string;
}

export interface GranteeRequestOptions {
  readonly nonce?: string;
  readonly expiresAtMs?: number;
  readonly origin?: string;
  /** Signs this text instead of the 7.6 text. */
  readonly signedText?: string;
}

export interface GrantHttpOptions {
  /** Overrides of the owner's credentials; `null` sends no credential header at all. */
  readonly credentials?: Partial<Caller> | null;
  readonly ip?: string;
  readonly more?: readonly (readonly [string, string])[];
}

/** A started `FrontHarness` with the worker-executor mode on (and the payer's mode on, as every front harness). */
export async function grantHarness(setup: (h: FrontHarness) => void = () => undefined): Promise<FrontHarness> {
  return frontHarness((h) => {
    h.config = { ...h.config, workerExecutor: true };
    setup(h);
  });
}

/** The registration record on disk, parsed as JSON (its exact keys are the test's to assert). */
export function readGrantRecord(h: FrontHarness, p: Purchase | string): GrantRegistration & Record<string, unknown> {
  return JSON.parse(readFileSync(h.grantRecordFile(p), "utf8")) as GrantRegistration & Record<string, unknown>;
}

/** A session request with a key the contract does not have (canonical JSON, encoded as the header value). */
export function encodeRaw(value: unknown): string {
  return Buffer.from(canonicalJson(value), "utf8").toString("base64url");
}

// ---------------------------------------------------------------------------------------------------------------
// Daemon mode: a real gateway process for the kill tests (RT-29)
// ---------------------------------------------------------------------------------------------------------------

/** `record_synced` (added by task WS1): the record's directory is synced — it is durable — and `write` has not returned. */
export type PausePoint = "record_tmp_written" | "record_renamed" | "record_synced";

/** The sha256 (hex) of each of an owner's three credential values: all the daemon is told of a "hashed" purchase's owner. */
export interface OwnerSha256 {
  readonly principalId: string;
  readonly token: string;
  readonly ownerKey: string;
}

export interface DaemonConfig {
  readonly dataDir: string;
  readonly runDir: string;
  readonly controlFile: string;
  /** Where the daemon writes `ready.json` ({ pid, port, recovered }) and, when it pauses, `paused`. */
  readonly stateDir: string;
  /** The Router double's purchases, with the caller that owns each. */
  readonly purchases: readonly { readonly facts: PurchaseFacts; readonly owner: Caller }[];
  /** Blocks the whole process at this step of the `write`-th session-record publication (1-based). */
  readonly pause?: { readonly point: PausePoint; readonly write: number };
  // ---- task WS1 (additions; a config without them starts exactly the daemon of B1) ----
  /** The worker-executor mode on, with a registration store on the data directory. */
  readonly workerExecutor?: boolean;
  /** Blocks the whole process at this step of the first registration-record publication. */
  readonly grantPause?: { readonly point: "record_tmp_written" | "record_renamed" };
  /**
   * More purchases, whose owners the daemon knows by the sha256 of their credentials only: the Router double hashes
   * what a caller presents and compares. No credential value of these owners is in the daemon's configuration or in
   * its Router double, so a heap snapshot of the daemon shows what the GATEWAY keeps of them.
   */
  readonly hashedPurchases?: readonly { readonly facts: PurchaseFacts; readonly ownerSha256: OwnerSha256 }[];
  /**
   * Opens the control listener (127.0.0.1, its port in `ready.json` as `controlPort`) and runs the gateway on a clock
   * the test SETS: `POST /clock?nowMs=<ms since epoch>` freezes the gateway's clock at that instant (until the next
   * such call; before the first one it is the system clock), `POST /heap?name=<name>` writes
   * `<stateDir>/<name>.heapsnapshot`, `GET /state` answers the gateway's counts and every facts read as
   * { paymentId, ownerKeySha256 }.
   */
  readonly control?: boolean;
}

export interface Daemon {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly port: number;
  /** The control listener's port (`DaemonConfig.control`). */
  readonly controlPort?: number;
  readonly recovered: Readonly<Record<string, number>>;
  /** Waits until the daemon has reached its pause point. */
  paused(): Promise<void>;
  /** SIGKILL, and waits until the process is gone. */
  kill(): Promise<void>;
}

/** Starts this file as a gateway process and waits until it listens. */
export async function startDaemon(config: DaemonConfig): Promise<Daemon> {
  mkdirSync(config.stateDir, { recursive: true });
  const configFile = path.join(config.stateDir, "config.json");
  const readyFile = path.join(config.stateDir, "ready.json");
  const pausedFile = path.join(config.stateDir, "paused");
  for (const file of [readyFile, pausedFile]) if (existsSync(file)) writeFileSync(file, "");
  writeFileSync(configFile, JSON.stringify(config));
  const child = spawn(process.execPath, ["--import", "tsx", FRONT_HARNESS_FILE], { cwd: REPO, env: { ...process.env, FRONT_DAEMON_CONFIG: configFile }, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  let exited = false;
  const gone = new Promise<void>((resolve) =>
    child.once("exit", () => {
      exited = true;
      resolve();
    }),
  );
  const readReady = (): { pid: number; port: number; controlPort?: number; recovered: Record<string, number> } | undefined => {
    try {
      const text = readFileSync(readyFile, "utf8");
      return text === "" ? undefined : (JSON.parse(text) as { pid: number; port: number; controlPort?: number; recovered: Record<string, number> });
    } catch {
      return undefined;
    }
  };
  const started = Date.now();
  let ready = readReady();
  while (ready === undefined) {
    if (exited) throw new Error(`the gateway daemon exited before it was ready: ${stderr.slice(0, 2000)}`);
    if (Date.now() - started > 30_000) {
      child.kill("SIGKILL");
      throw new Error("the gateway daemon did not become ready");
    }
    await sleep(20);
    ready = readReady();
  }
  return {
    child,
    pid: ready.pid,
    port: ready.port,
    ...(ready.controlPort === undefined ? {} : { controlPort: ready.controlPort }),
    recovered: ready.recovered,
    paused: () => until(() => existsSync(pausedFile) && readFileSync(pausedFile, "utf8") !== "", 15_000, "the daemon's pause point"),
    kill: async () => {
      child.kill("SIGKILL");
      await gone;
    },
  };
}

async function daemonMain(configFile: string): Promise<void> {
  const config = JSON.parse(readFileSync(configFile, "utf8")) as DaemonConfig;
  const purchases = new Map(config.purchases.map((entry) => [entry.facts.paymentId, entry]));
  const hashed = new Map((config.hashedPurchases ?? []).map((entry) => [entry.facts.paymentId, entry]));
  const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
  /** Every facts read: which purchase, and the sha256 of the owner key presented for it (never the key). */
  const factsReads: { paymentId: string; ownerKeySha256: string }[] = [];
  /** The control listener's clock: frozen at the instant last set; the system clock until then. */
  let frozenMs: number | undefined;
  const controlledNow = (): number => frozenMs ?? Date.now();
  const lookup = (paymentId: string, caller: Caller): PurchaseFacts | "not_found" => {
    const byHash = hashed.get(paymentId);
    if (byHash !== undefined) {
      const owner = byHash.ownerSha256;
      return sha(caller.principalId) === owner.principalId && sha(caller.token) === owner.token && sha(caller.ownerKey) === owner.ownerKey ? byHash.facts : "not_found";
    }
    const entry = purchases.get(paymentId);
    if (entry === undefined || entry.owner.principalId !== caller.principalId || entry.owner.token !== caller.token || entry.owner.ownerKey !== caller.ownerKey) return "not_found";
    return entry.facts;
  };
  const facts: WitnessRouterFacts = {
    owns: async (paymentId, caller) => lookup(paymentId, caller) !== "not_found",
    purchase: async (paymentId, caller) => {
      if (config.control === true) factsReads.push({ paymentId, ownerKeySha256: sha(caller.ownerKey) });
      return lookup(paymentId, caller);
    },
  };
  const sessions = new SessionStore(config.dataDir);
  let writes = 0;
  let counted: SessionRecord | undefined;
  sessions.crashAt = (point, record) => {
    // One publication passes both points: count it once.
    if (counted !== record) {
      counted = record;
      writes += 1;
    }
    if (config.pause === undefined || config.pause.point !== point || config.pause.write !== writes) return;
    writeFileSync(path.join(config.stateDir, "paused"), `${process.pid}\n`);
    // Blocks this thread (the whole gateway: no timer, socket or promise runs again) until the process is killed.
    const cell = new Int32Array(new SharedArrayBuffer(4));
    for (;;) Atomics.wait(cell, 0, 0);
  };
  const scheduler = new FifoScheduler({ capacity: 2 });
  let gateway: WitnessGateway | undefined;
  const runner = new ExecutorRunner({ lab: { file: process.execPath, prefixArgs: [FAKE_DELIVERY], srsFile: config.controlFile }, version: "fake-1", onCleanupFailure: () => gateway?.cleanupFailed(), killGraceMs: 300 });
  // Task WS1: the registration store (the session store above has created the data directory), with its pause point.
  const grants = config.workerExecutor === true ? new GrantStore(config.dataDir) : undefined;
  if (grants !== undefined && config.grantPause !== undefined) {
    const pauseAt = config.grantPause.point;
    grants.crashAt = (point) => {
      if (point !== pauseAt) return;
      writeFileSync(path.join(config.stateDir, "paused"), `${process.pid}\n`);
      const cell = new Int32Array(new SharedArrayBuffer(4));
      for (;;) Atomics.wait(cell, 0, 0);
    };
  }
  gateway = new WitnessGateway({
    config: { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT, runDir: config.runDir, enabled: true, capacity: 2, catalogue: { version: "test-1", profiles: [] }, requesterExecutor: true, ...(config.workerExecutor === true ? { workerExecutor: true } : {}) },
    store: new ExecutionStore(config.dataDir),
    sessions,
    ...(grants === undefined ? {} : { grants }),
    ...(config.control === true ? { now: controlledNow } : {}),
    facts,
    scheduler,
    runner,
    containment: () => ({ ok: true }),
    // A fixed boot id: the killed instance's lock is taken over because its pid is gone (the real check).
    owner: { pid: process.pid, bootId: "boot-kill-tests" },
    pidAlive,
    onFatal: () => setImmediate(() => process.exit(70)),
  });
  const result = await gateway.start();
  if (!result.ok) {
    process.stderr.write(`front daemon: start refused: ${result.reason}\n`);
    process.exit(3);
  }
  const server = await startWitnessServer(gateway, { port: 0, host: "127.0.0.1", allowedHosts: [HOST], ...(config.control === true ? { now: controlledNow } : {}) });
  let controlPort: number | undefined;
  if (config.control === true) {
    const started = gateway;
    const control = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const reply = (status: number, body: unknown): void => {
        const bytes = Buffer.from(JSON.stringify(body));
        res.writeHead(status, { "content-type": "application/json", "content-length": String(bytes.length), connection: "close" });
        res.end(bytes);
      };
      try {
        if (req.method === "POST" && url.pathname === "/clock" && /^[0-9]{10,15}$/.test(url.searchParams.get("nowMs") ?? "")) {
          frozenMs = Number(url.searchParams.get("nowMs"));
          reply(200, { nowMs: frozenMs });
        } else if (req.method === "POST" && url.pathname === "/heap" && /^[a-z0-9-]{1,32}$/.test(url.searchParams.get("name") ?? "")) {
          const name = `${url.searchParams.get("name")}.heapsnapshot`;
          // Synchronous, after a full collection: what the file names is what is still reachable in this process.
          writeHeapSnapshot(path.join(config.stateDir, name));
          reply(200, { name });
        } else if (req.method === "GET" && url.pathname === "/state") {
          reply(200, { grantLoad: started.grantLoad, sessionLoad: started.sessionLoad, factsReads });
        } else {
          reply(404, { error: "not_found" });
        }
      } catch {
        reply(500, { error: "internal" });
      }
    });
    await new Promise<void>((resolve, reject) => {
      control.once("error", reject);
      control.listen(0, "127.0.0.1", () => resolve());
    });
    controlPort = (control.address() as AddressInfo).port;
  }
  writeFileSync(path.join(config.stateDir, "ready.json"), JSON.stringify({ pid: process.pid, port: (server.address() as AddressInfo).port, ...(controlPort === undefined ? {} : { controlPort }), recovered: result.recovered }));
}

/** One request to a daemon's control listener (`DaemonConfig.control`); resolves to the parsed JSON answer. */
export function daemonControl(daemon: Daemon, method: "GET" | "POST", target: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (daemon.controlPort === undefined) {
      reject(new Error("the daemon has no control listener"));
      return;
    }
    const request = httpRequest({ host: "127.0.0.1", port: daemon.controlPort, method, path: target, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        if (response.statusCode !== 200) reject(new Error(`daemon control answered ${String(response.statusCode)}`));
        else resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      });
    });
    // A heap snapshot of a loaded process takes a while: no client-side timeout shorter than the test's own.
    request.on("error", reject);
    request.end();
  });
}

const daemonConfig = process.env["FRONT_DAEMON_CONFIG"];
if (daemonConfig !== undefined && daemonConfig !== "" && process.argv[1] !== undefined && path.resolve(process.argv[1]) === FRONT_HARNESS_FILE) {
  void daemonMain(daemonConfig).catch(() => {
    process.stderr.write("front daemon: failed to start\n");
    process.exit(4);
  });
}

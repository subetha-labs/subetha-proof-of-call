/**
 * Test harness of the witness gateway: a `WitnessRouterFacts` double (the Router's caller-authorized read and the
 * T3b facts read), the fake lab executor (`fake-delivery.mjs`) behind the real runner and process-group supervisor,
 * a payer key, and helpers to sign 7.3 requests.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { executionRequestText, finalOrderBytes, sha256Hex, type FinalOrder, type PurchaseFacts } from "../../packages/protocol/src/witness.js";
import type { ContainmentCheck } from "../../witness/src/containment.js";
import { ExecutorRunner } from "../../witness/src/executor.js";
import { WitnessGateway, type GatewayConfig } from "../../witness/src/gateway.js";
import { RouterFactsUnavailable, type Caller, type WitnessRouterFacts } from "../../witness/src/router-facts.js";
import { FifoScheduler } from "../../witness/src/scheduler.js";
import { ExecutionStore } from "../../witness/src/store.js";

export const FAKE_DELIVERY = fileURLToPath(new URL("./fake-delivery.mjs", import.meta.url));
export const ORIGIN = "https://witness.example.com";
export const ROUTER_RECIPIENT = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
export const MARKER = "PLAINTEXT-MARKER-7f3a91";
export const PRINCIPAL = { principalId: "judge", token: "judge-token-public" };
/** Throwaway keys generated per test run (no key material in the repository). */
export const PAYER = privateKeyToAccount(generatePrivateKey());
export const OTHER = privateKeyToAccount(generatePrivateKey());

export class FactsDouble implements WitnessRouterFacts {
  readonly purchases = new Map<string, { facts: PurchaseFacts; owner: Caller }>();
  reads = 0;
  unreachable = false;

  #lookup(paymentId: string, caller: Caller): PurchaseFacts | "not_found" {
    if (this.unreachable) throw new RouterFactsUnavailable("router_unreachable");
    const entry = this.purchases.get(paymentId);
    // The Router's rule: principal match plus owner key; unknown and unauthorized alike.
    if (entry === undefined || entry.owner.principalId !== caller.principalId || entry.owner.token !== caller.token || entry.owner.ownerKey !== caller.ownerKey) return "not_found";
    return entry.facts;
  }
  async owns(paymentId: string, caller: Caller): Promise<boolean> {
    return this.#lookup(paymentId, caller) !== "not_found";
  }
  async purchase(paymentId: string, caller: Caller): Promise<PurchaseFacts | "not_found"> {
    this.reads += 1;
    if (this.gate !== undefined) await this.gate;
    const found = this.#lookup(paymentId, caller);
    // T3b's 409 answers for an owned purchase.
    const refusal = this.refusals.get(paymentId);
    if (found !== "not_found" && refusal !== undefined) throw new RouterFactsUnavailable(refusal);
    return found;
  }
  /** When set, every facts read waits for it (a pending Router answer). */
  gate: Promise<void> | undefined;
  readonly refusals = new Map<string, "payer_unrecorded" | "facts_not_available">();
  async facts(paymentId: string): Promise<PurchaseFacts | "not_found"> {
    if (this.unreachable) throw new RouterFactsUnavailable("router_unreachable");
    return this.purchases.get(paymentId)?.facts ?? "not_found";
  }
  update(paymentId: string, patch: Partial<PurchaseFacts>): void {
    const entry = this.purchases.get(paymentId)!;
    entry.facts = { ...entry.facts, ...patch } as PurchaseFacts;
  }
  without(paymentId: string, key: "payer" | "finalOrderB64"): void {
    const entry = this.purchases.get(paymentId)!;
    const { [key]: _gone, ...rest } = entry.facts;
    entry.facts = rest as PurchaseFacts;
  }
}

export interface Control {
  readonly sessionExit?: number;
  readonly proveExit?: number;
  readonly sessionSleepMs?: number;
  readonly proveSleepMs?: number;
  readonly sessionChildSleepMs?: number;
}

export interface Purchase {
  readonly paymentId: string;
  readonly owner: Caller;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly finalOrder: Buffer;
  readonly finalOrderSha256: string;
}

export class Harness {
  readonly root: string;
  readonly dataDir: string;
  readonly runDir: string;
  readonly controlFile: string;
  readonly counterFile: string;
  readonly facts = new FactsDouble();
  readonly logs: string[] = [];
  scheduler!: FifoScheduler;
  store!: ExecutionStore;
  runner!: ExecutorRunner;
  gateway!: WitnessGateway;
  containment: ContainmentCheck = () => ({ ok: true });
  pid = 4242;
  bootId = "boot-1";
  alive = new Set<number>();
  config: Partial<GatewayConfig> = {};
  /** Added to the gateway's clock (retention tests). */
  offsetMs = 0;
  readonly fatals: string[] = [];

  constructor() {
    this.root = mkdtempSync(path.join(tmpdir(), "witness-gw-"));
    this.dataDir = path.join(this.root, "data");
    this.runDir = path.join(this.root, "run");
    this.controlFile = path.join(this.root, "control.json");
    this.counterFile = path.join(this.root, "counter.log");
    writeFileSync(this.counterFile, "");
    this.control({});
  }

  control(control: Control): void {
    writeFileSync(this.controlFile, JSON.stringify({ ...control, counterFile: this.counterFile, marker: MARKER }));
  }

  /** A new gateway instance on the same directories (a process restart), with a new scheduler. */
  build(capacity = 2): WitnessGateway {
    this.scheduler = new FifoScheduler({ capacity });
    this.store = new ExecutionStore(this.dataDir);
    let gateway: WitnessGateway | undefined;
    this.runner = new ExecutorRunner({ lab: { file: process.execPath, prefixArgs: [FAKE_DELIVERY], srsFile: this.controlFile }, version: "fake-1", onCleanupFailure: () => gateway?.cleanupFailed(), killGraceMs: 300 });
    gateway = new WitnessGateway({
      config: { origin: ORIGIN, routerRecipient: ROUTER_RECIPIENT, runDir: this.runDir, enabled: true, capacity, catalogue: { version: "test-1", profiles: [] }, ...this.config },
      store: this.store,
      facts: this.facts,
      scheduler: this.scheduler,
      runner: this.runner,
      containment: () => this.containment(),
      owner: { pid: this.pid, bootId: this.bootId },
      pidAlive: (pid) => this.alive.has(pid),
      now: () => Date.now() + this.offsetMs,
      onFatal: (reason) => this.fatals.push(reason),
      log: (event, fields) => this.logs.push(JSON.stringify({ event, ...(fields ?? {}) })),
    });
    this.gateway = gateway;
    return gateway;
  }

  async started(capacity = 2): Promise<WitnessGateway> {
    const gateway = this.build(capacity);
    const result = await gateway.start();
    if (!result.ok) throw new Error(`start failed: ${result.reason}`);
    return gateway;
  }

  purchase(overrides: Partial<PurchaseFacts> = {}, paymentId = `pay-${randomBytes(6).toString("hex")}`): Purchase {
    const orderId = `${"0".repeat(32)}${randomBytes(16).toString("hex")}`;
    const order: FinalOrder = {
      order_id: orderId,
      payer_pk: { x: "11".repeat(32), y: "22".repeat(32) },
      curve: "grumpkin",
      target: { host: "api.example.com", port: 443, path: "/v1/price" },
      request: {
        framing: "phase5-get-public-v1",
        method: "GET",
        content_type: "",
        body_len: 0,
        body_commitment_hex: "",
        executor_header: "",
        max_executor_value_len: 0,
        payment_header: { name: "PAYMENT-SIGNATURE", value: `hdr-${MARKER}` },
      },
    };
    const bytes = finalOrderBytes(order);
    const intentSha256 = sha256Hex(randomBytes(32));
    const owner: Caller = { ...PRINCIPAL, ownerKey: `owner-${randomBytes(8).toString("hex")}` };
    const now = Date.now();
    const facts: PurchaseFacts = {
      paymentId,
      status: "awaiting_session",
      orderId,
      intentSha256,
      headerSha256: sha256Hex(`hdr-${MARKER}`),
      finalOrderB64: bytes.toString("base64"),
      target: { host: "api.example.com", port: 443, path: "/v1/price", method: "GET" },
      tlsMode: "proxy",
      verifierAddress: "127.0.0.1:47001",
      payer: PAYER.address,
      profileId: "price-feed",
      requestId: `dlg-task-1-1-${randomBytes(16).toString("hex")}`,
      deadlines: { credentialExpiresAt: now + 600_000, sessionBy: now + 600_000 },
      ...overrides,
    };
    this.facts.purchases.set(paymentId, { facts, owner });
    return { paymentId, owner, orderId, intentSha256, finalOrder: bytes, finalOrderSha256: sha256Hex(bytes) };
  }

  async request(p: Purchase, options: { idempotencyKey?: string; expiresAtMs?: number; signer?: typeof PAYER; finalOrderSha256?: string; orderId?: string; slotId?: string; origin?: string; extra?: Record<string, unknown> } = {}): Promise<Buffer> {
    const fields = {
      witnessOrigin: options.origin ?? ORIGIN,
      paymentId: p.paymentId,
      orderId: options.orderId ?? p.orderId,
      intentSha256: p.intentSha256,
      finalOrderSha256: options.finalOrderSha256 ?? p.finalOrderSha256,
      idempotencyKey: options.idempotencyKey ?? "a".repeat(32),
      expiresAtMs: options.expiresAtMs ?? Date.now() + 120_000,
    };
    const signature = await (options.signer ?? PAYER).signMessage({ message: executionRequestText(fields) });
    const body = {
      version: "subetha-exec-request-v1",
      paymentId: fields.paymentId,
      orderId: fields.orderId,
      intentSha256: fields.intentSha256,
      finalOrderSha256: fields.finalOrderSha256,
      idempotencyKey: fields.idempotencyKey,
      expiresAtMs: fields.expiresAtMs,
      payerSignature: signature,
      ...(options.slotId === undefined ? {} : { slotId: options.slotId }),
      ...(options.extra ?? {}),
    };
    return Buffer.from(JSON.stringify(body));
  }

  headers(p: Purchase, override: Partial<Caller> = {}): { principal: string; authorization: string; ownerKey: string } {
    const caller = { ...p.owner, ...override };
    return { principal: caller.principalId, authorization: `Bearer ${caller.token}`, ownerKey: caller.ownerKey };
  }

  post(p: Purchase, body: Buffer, override: Partial<Caller> = {}) {
    return this.gateway.postExecution(body, this.headers(p, override), "203.0.113.7");
  }
  get(p: Purchase, override: Partial<Caller> = {}) {
    return this.gateway.getExecution(p.paymentId, this.headers(p, override), "203.0.113.7");
  }

  /** Lines of the fake lab's counter: `<command> <execution dir key>`. */
  runs(command?: "executor-session" | "executor-prove"): string[] {
    const lines = readFileSync(this.counterFile, "utf8").split("\n").filter((line) => line.length > 0);
    return command === undefined ? lines : lines.filter((line) => line.startsWith(`${command} `));
  }

  /** Every regular file under a directory. */
  files(dir: string): string[] {
    if (!existsSync(dir)) return [];
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) out.push(...this.files(full));
      else out.push(full);
    }
    return out;
  }

  /** Files outside the execution directories that contain the marker (must be none). */
  leaks(): string[] {
    return this.files(this.dataDir).filter((file) => readFileSync(file).includes(MARKER));
  }
}

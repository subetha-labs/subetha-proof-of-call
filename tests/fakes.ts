/**
 * Test doubles for the two pre-existing systems this repository drives: the zkTLS lab binary and the SubEtha Router.
 * They record what they were asked and write the same files the real ones write, with canary values in the places
 * where real secrets would be, so tests can assert where those values do and do not travel.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { Handover, PrivateQuote, RouterPort } from "../agents/requester/src/router.js";
import type { Lab } from "../packages/runtime/src/lab.js";

export const CANARY = {
  grumpkinSecret: "CANARY-GRUMPKIN-SECRET-7f3a",
  ownerKey: "CANARY-OWNER-KEY-91bc",
  fundingKey: "CANARY-FUNDING-KEY-55de",
  principalToken: "CANARY-PRINCIPAL-TOKEN-08aa",
  bearer: "CANARY-BEARER-PAYMENT-HEADER-c4c4",
  response: '{"data":{"priceUsdcPerWeth":"3120.55"}}',
};
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = "0x9014000000000000000000000000000000006fE1";
const ROUTER_PAY_TO = "0x5cb0000000000000000000000000000000dc3d00";

function argAfter(args: readonly string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || args[index + 1] === undefined) throw new Error(`fake lab: missing ${flag}`);
  return args[index + 1]!;
}

export interface FakeLab extends Lab {
  readonly calls: string[][];
  failOn?: string;
}

export function fakeLab(): FakeLab {
  const lab: FakeLab = {
    calls: [],
    async run(args) {
      lab.calls.push([...args]);
      const command = args[0]!;
      if (lab.failOn === command) return { code: 1 };
      if (command === "payer-keygen") {
        const dir = argAfter(args, "--payer-dir");
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, "secret.json"), JSON.stringify({ sk: CANARY.grumpkinSecret }));
        writeFileSync(path.join(dir, "order.json"), JSON.stringify({ order_id: argAfter(args, "--order-id"), payer_pk: { x: "11".repeat(32), y: "22".repeat(32) }, curve: "grumpkin", target: { host: argAfter(args, "--host"), port: 443, path: argAfter(args, "--path") }, request: { framing: "phase5-get-public-v1", method: "GET", content_type: "", body_len: 0, body_commitment_hex: "", executor_header: "", max_executor_value_len: 0 } }));
      } else if (command === "payer-finalize-order") {
        const header = JSON.parse(readFileSync(argAfter(args, "--payment-header-file"), "utf8")) as { name: string; value: string };
        const intent = JSON.parse(readFileSync(argAfter(args, "--intent"), "utf8")) as { order: Record<string, unknown> & { request: Record<string, unknown> } };
        // Like the real binary: pretty-printed, in the lab's struct order, and it refuses to overwrite (design 4.4, 14.1 C2).
        const out = argAfter(args, "--out");
        if (existsSync(out)) return { code: 1 };
        writeFileSync(out, JSON.stringify({ ...intent.order, request: { ...intent.order.request, payment_header: { name: header.name, value: header.value } } }, null, 2));
      } else if (command === "executor-session") {
        const exec = argAfter(args, "--executor-dir");
        mkdirSync(path.join(exec, "private"), { recursive: true });
        writeFileSync(path.join(exec, "private", "secret.json"), JSON.stringify({ payload_hex: Buffer.from(CANARY.response).toString("hex") }));
      } else if (command === "executor-prove") {
        writeFileSync(path.join(argAfter(args, "--executor-dir"), "bundle.json"), JSON.stringify({ public: { order_id: "x" }, proof: "aa" }));
      } else if (command === "payer-decrypt") {
        const keys = argAfter(args, "--payer-dir");
        const name = argAfter(args, "--result-name");
        writeFileSync(path.join(keys, `${name}_result.json`), JSON.stringify({ ok: true, verified_bundle_before_decrypt: true, decrypted_sha256: "ignored", payload_len: CANARY.response.length }));
        writeFileSync(path.join(keys, `${name}.bin`), CANARY.response);
      }
      return { code: 0 };
    },
  };
  return lab;
}

export interface FakeRouter extends RouterPort {
  readonly counts: { quote: number; sign: number; purchase: number; attest: number; record: number; status: number };
  /** Total the Router asks for (upstream 10000 + fee). */
  total: string;
  purchaseOutcome: "awaiting_session" | "unknown" | "rejected" | "throw";
  /** What attest does to the purchase. */
  attestResult: "delivered_private" | "unknown" | "refuse";
  tls: "proxy" | "mpc";
  /** Whether the status of a delivered purchase carries the receipt digest (the real Router always records one). */
  receiptRecorded: boolean;
  /** Test hook: change the quote before it is returned (an inconsistent or tampered quote). */
  tamperQuote?: (quote: Record<string, any>) => void;
  /** The offers `signInbound` was asked to sign. */
  readonly signedOffers: unknown[];
  now: () => number;
}

export function fakeRouter(now: () => number): FakeRouter {
  const state = new Map<string, { status: string; terminalReason?: string; intentSha256: string; host: string; path: string }>();
  const router: FakeRouter = {
    counts: { quote: 0, sign: 0, purchase: 0, attest: 0, record: 0, status: 0 },
    total: "11000",
    purchaseOutcome: "awaiting_session",
    attestResult: "delivered_private",
    tls: "proxy",
    receiptRecorded: true,
    signedOffers: [],
    now,
    envelopeBytes(order, outbound, inbound) {
      return Buffer.from(JSON.stringify({ version: "phase5-intent-v1", order, outbound, inbound }), "utf8");
    },
    async privateQuote(input) {
      router.counts.quote += 1;
      const bytes = Buffer.from(input.intentB64, "base64");
      const intent = JSON.parse(bytes.toString("utf8")) as { order: { order_id: string; payer_pk: { x: string; y: string }; target: { host: string; path: string } } };
      const intentSha256 = createHash("sha256").update(bytes).digest("hex");
      const paymentId = `pay-${router.counts.quote}`;
      state.set(paymentId, { status: "awaiting_payment", intentSha256, host: intent.order.target.host, path: intent.order.target.path });
      const quote: PrivateQuote = {
        quoteId: `quote-${router.counts.quote}`,
        paymentId,
        routeId: input.profileId,
        source: { offer: { scheme: "exact", network: "eip155:84532", asset: USDC, amount: router.total, payTo: ROUTER_PAY_TO, extra: { routeBinding: ["private", input.profileId, "GET", `https://${intent.order.target.host}${intent.order.target.path}`, intentSha256].map(encodeURIComponent).join("|") } } },
        pricing: { total: router.total, fee: String(BigInt(router.total) - 10_000n) },
        approval: { required: true, boundTo: "x", deadlineMs: now() + 60_000 },
        ownerKey: CANARY.ownerKey,
        private: {
          intentSha256,
          orderId: intent.order.order_id,
          payerPk: intent.order.payer_pk,
          target: { host: intent.order.target.host, port: 443, path: intent.order.target.path },
          method: "GET",
          outbound: { rail: "x402", network: "eip155:84532", asset: USDC, payTo: PAY_TO, amount: "10000" },
          inbound: { rail: "x402", network: "eip155:84532", asset: USDC, payTo: ROUTER_PAY_TO, total: router.total, fee: String(BigInt(router.total) - 10_000n) },
          policy: { attestTimeoutMs: 600_000 },
          ...(router.tls === "proxy" ? { tls: { mode: "proxy" } } : {}),
        },
      };
      if (router.tamperQuote === undefined) return { ok: true, quote };
      const edited = JSON.parse(JSON.stringify(quote)) as Record<string, any>;
      router.tamperQuote(edited);
      return { ok: true, quote: edited as unknown as PrivateQuote };
    },
    async signInbound(offer) {
      router.counts.sign += 1;
      router.signedOffers.push(offer);
      return `signed-with-${CANARY.fundingKey}`;
    },
    async privatePurchase(input) {
      router.counts.purchase += 1;
      if (router.purchaseOutcome === "throw") throw new Error("transport");
      const entry = state.get(input.quote.paymentId)!;
      if (router.purchaseOutcome !== "awaiting_session") {
        entry.status = router.purchaseOutcome;
        return { outcome: router.purchaseOutcome, reason: "private_issue_failed" };
      }
      entry.status = "awaiting_session";
      const handover: Handover = {
        paymentId: input.quote.paymentId,
        verifier: { address: "127.0.0.1:41234" },
        headerFile: { order_id: String(input.quote.private["orderId"]), intent_sha256: entry.intentSha256, name: "PAYMENT-SIGNATURE", value: CANARY.bearer },
        releaseB64: Buffer.from(JSON.stringify({ version: "phase5-release-v1", intent_sha256: entry.intentSha256 })).toString("base64"),
        deadlines: { credentialExpiresAt: now() + 40_000, sessionBy: now() + 180_000 },
      };
      return { outcome: "awaiting_session", handover };
    },
    async privateAttest(input) {
      router.counts.attest += 1;
      const entry = state.get(input.paymentId)!;
      if (router.attestResult === "refuse") return { ok: false, error: "attest_foreign" };
      entry.status = router.attestResult;
      if (router.attestResult === "unknown") entry.terminalReason = "private_attest_invalid";
      return { ok: true, status: entry.status, ...(entry.terminalReason === undefined ? {} : { terminalReason: entry.terminalReason }) };
    },
    async privateRecord() {
      router.counts.record += 1;
      return { ok: true, recordB64: Buffer.from(JSON.stringify({ record: true })).toString("base64"), releaseB64: "" };
    },
    async status(paymentId, ownerKey) {
      router.counts.status += 1;
      const entry = state.get(paymentId);
      if (entry === undefined || ownerKey !== CANARY.ownerKey) return { found: false, reason: "not_found" };
      const delivered = entry.status === "delivered_private";
      return {
        found: true,
        projection: {
          paymentId,
          status: entry.status,
          ...(entry.terminalReason === undefined ? {} : { terminalReason: entry.terminalReason }),
          private: {
            intentSha256: entry.intentSha256,
            ...(entry.status === "awaiting_session" || entry.status === "awaiting_payment" ? {} : { verifier: { serverName: entry.host, target: { host: entry.host, port: 443, path: entry.path }, requestLine: `GET ${entry.path} HTTP/1.1`, statusLine: "HTTP/1.1 200 OK" } }),
            outbound: { issued: entry.status !== "awaiting_payment", ...(delivered && router.receiptRecorded ? { receiptSha256: createHash("sha256").update("receipt").digest("hex") } : {}) },
            ...(delivered ? { proof: { delivery: true, requestBinding: false, onChainFinality: "not_checked" } } : {}),
            ...(router.tls === "proxy" ? { tls: { mode: "proxy" } } : {}),
          },
        },
      };
    },
  };
  /** Test hook: the Verifier finished recording the session (what the real Router does when the executor completes). */
  (router as FakeRouter & { sessionRecorded(paymentId: string): void }).sessionRecorded = (paymentId: string) => {
    const entry = state.get(paymentId);
    if (entry !== undefined && entry.status === "awaiting_session") entry.status = "attesting";
  };
  return router;
}

export function sessionRecorded(router: FakeRouter, paymentId: string): void {
  (router as FakeRouter & { sessionRecorded(paymentId: string): void }).sessionRecorded(paymentId);
}

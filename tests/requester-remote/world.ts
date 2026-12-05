/** Shared setup for the lane R tests: a requester home, the lab and Router doubles, a funding key and the gateway double. */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { canonicalFinalOrder, parseMandate } from "../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../packages/runtime/src/fsutil.js";
import { signPersonalWithKey } from "../../agents/requester/src/router.js";
import { WitnessTransport } from "../../agents/requester/src/transport-witness.js";
import { CANARY, fakeLab, fakeRouter, sessionRecorded, type FakeLab, type FakeRouter } from "../fakes.js";
import { mandateDoc } from "../helpers.js";
import { startGatewayDouble, type GatewayDouble } from "./gateway-double.js";

export interface World {
  readonly root: string;
  readonly home: string;
  readonly handoff: string;
  clock: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly lab: FakeLab;
  readonly router: FakeRouter & { attested: Map<string, string>; attestBundleOverride?: string; attestHidden?: boolean };
  readonly fundingKey: `0x${string}`;
  readonly payer: string;
  /** Every text the funding key signed with EIP-191. */
  readonly signedTexts: string[];
  gateway?: GatewayDouble;
  transport?: WitnessTransport;
  cleanup(): Promise<void>;
}

export const TARGET = { method: "GET", host: "api.example.com", path: "/v1/price" };

export function newWorld(): World {
  const root = mkdtempSync(path.join(os.tmpdir(), "proof-of-call-lane-r-"));
  const home = privateDir(path.join(root, "requester"));
  const handoff = privateDir(path.join(root, "handoff"));
  const fundingKey = generatePrivateKey();
  const world: World = {
    root,
    home,
    handoff,
    clock: 100_000,
    now: () => world.clock,
    sleep: async (ms) => {
      world.clock += Math.max(ms, 1);
    },
    lab: fakeLab(),
    router: undefined as unknown as World["router"],
    fundingKey,
    payer: privateKeyToAccount(fundingKey).address,
    signedTexts: [],
    cleanup: async () => {
      await world.gateway?.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  const base = fakeRouter(world.now) as World["router"];
  base.attested = new Map();
  // The real Router's authenticated projection carries `private.attest` (design 14.1 C3); the base double does not.
  const attest = base.privateAttest.bind(base);
  base.privateAttest = async (input) => {
    base.attested.set(input.paymentId, createHash("sha256").update(Buffer.from(input.bundleB64, "base64")).digest("hex"));
    return attest(input);
  };
  const status = base.status.bind(base);
  base.status = async (paymentId, ownerKey) => {
    const result = await status(paymentId, ownerKey);
    const digest = base.attested.get(paymentId);
    if (!result.found || digest === undefined || base.attestHidden === true) return result;
    const projection = result.projection as Record<string, unknown> & { private: Record<string, unknown>; status: string };
    return { found: true, projection: { ...projection, private: { ...projection.private, attest: { bundleSha256: base.attestBundleOverride ?? digest, result: projection.status === "delivered_private" ? "delivered_private" : "unknown" } } } };
  };
  (world as { router: World["router"] }).router = base;
  const mandate = parseMandate(mandateDoc({ createdAtMs: 1_000, expiresAtMs: 10_000_000 }));
  if (!mandate.ok) throw new Error(mandate.reason);
  writePrivateJson(path.join(home, "mandate.json"), mandate.value);
  return world;
}

/** The Router's facts for the gateway double, as the T3b facts read would return them (from R's call records here). */
function factsFrom(world: World, paymentId: string) {
  const calls = path.join(world.home, "calls");
  if (!existsSync(calls)) return undefined;
  for (const entry of readdirSync(calls)) {
    const call = readJson(path.join(calls, entry, "call.json")) as Record<string, unknown> | undefined;
    if (call?.["paymentId"] !== paymentId) continue;
    const orderFile = path.join(calls, entry, "order_final.json");
    if (!existsSync(orderFile)) return undefined;
    const canonical = canonicalFinalOrder(readFileSync(orderFile), "lab");
    if (!canonical.ok) return undefined;
    return { ownerKey: CANARY.ownerKey, orderId: String(call["orderId"]), intentSha256: String(call["intentSha256"]), payer: world.payer, finalOrderSha256: canonical.value.sha256 };
  }
  return undefined;
}

export async function withGateway(world: World, overrides: { readonly signText?: (text: string) => Promise<string> } = {}): Promise<WitnessTransport> {
  const gateway = await startGatewayDouble({ facts: (id) => factsFrom(world, id), now: world.now, onSession: (id) => sessionRecorded(world.router, id) });
  world.gateway = gateway;
  const transport = new WitnessTransport({
    home: world.home,
    witnessOrigin: gateway.origin,
    access: { principalId: "witness-judge", token: "witness-token" },
    signText:
      overrides.signText ??
      (async (text) => {
        world.signedTexts.push(text);
        return signPersonalWithKey(world.fundingKey, text);
      }),
    now: world.now,
    sleep: world.sleep,
    pollMs: 1_000,
  });
  world.transport = transport;
  return transport;
}

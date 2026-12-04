/**
 * Wiring of the witness gateway from the service's environment (D1-A: inside the live service process; D1-B:
 * standalone). Nothing here is started by importing it. Values that are secrets (the operator principal's token) are
 * read from the environment and never printed.
 *
 *   WITNESS_ENABLED=1|0             global admission switch (default 0)
 *   WITNESS_ORIGIN                  e.g. https://witness.subethalabs.com
 *   WITNESS_ROUTER_RECIPIENT        EIP-55 address of the witness Router's inbound recipient
 *   WITNESS_DATA_DIR                execution store (in the unit's ReadWritePaths=)
 *   WITNESS_TMP_DIR                 per-execution directories (RuntimeDirectory=proof-of-call-witness, tmpfs)
 *   WITNESS_CAPACITY                tickets (default 2)
 *   WITNESS_ROUTER_PUBLIC_BASE      the witness Router's public API as reached from the gateway (loopback)
 *   WITNESS_ROUTER_INTERNAL_BASE    the loopback facts read (T3b)
 *   WITNESS_ROUTER_OPERATOR_PRINCIPAL / WITNESS_ROUTER_OPERATOR_TOKEN
 *   WITNESS_SLOT_PRINCIPALS         JSON {principalId: sha256(token)} allowed to reserve slots (optional)
 *   WITNESS_CATALOGUE_FILE          the versioned catalogue of enabled zkTLS profiles (JSON)
 *   WITNESS_EXECUTOR_VERSION        reported executor version
 *   SUBETHA_ZKTLS_DELIVERY_BIN / SUBETHA_ZKTLS_SRS_DAT   the lab binary and the SRS file
 */
import { readFileSync } from "node:fs";

import { envValue } from "../../packages/runtime/src/lab.js";
import { cgroupContainment, currentBootId, pidAlive, type ContainmentCheck } from "./containment.js";
import { ExecutorRunner } from "./executor.js";
import { WitnessGateway } from "./gateway.js";
import { httpRouterFacts, type WitnessRouterFacts } from "./router-facts.js";
import { FifoScheduler } from "./scheduler.js";
import { ExecutionStore } from "./store.js";

export type Env = Readonly<Record<string, string | undefined>>;

export interface BuiltWitness {
  readonly gateway: WitnessGateway;
  readonly scheduler: FifoScheduler;
}

/** Builds the gateway from the environment. Throws with a fixed message (naming the variable, never its value). */
export function witnessFromEnv(env: Env, seams: { readonly facts?: WitnessRouterFacts; readonly containment?: ContainmentCheck; readonly scheduler?: FifoScheduler } = {}): BuiltWitness {
  const need = (name: string): string => {
    const value = envValue(env, name);
    if (value === undefined) throw new Error(`witness: set ${name}`);
    return value;
  };
  const capacity = Number(envValue(env, "WITNESS_CAPACITY") ?? "2");
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 8) throw new Error("witness: WITNESS_CAPACITY must be 1..8");
  let slotPrincipals: Record<string, string> = {};
  const slotText = envValue(env, "WITNESS_SLOT_PRINCIPALS");
  if (slotText !== undefined) {
    const parsed = JSON.parse(slotText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.values(parsed).every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) throw new Error("witness: WITNESS_SLOT_PRINCIPALS must map principal ids to sha256 hex");
    slotPrincipals = parsed as Record<string, string>;
  }
  const catalogueFile = envValue(env, "WITNESS_CATALOGUE_FILE");
  const catalogue = catalogueFile === undefined ? { version: "none", profiles: [] } : (JSON.parse(readFileSync(catalogueFile, "utf8")) as unknown);

  const scheduler = seams.scheduler ?? new FifoScheduler({ capacity });
  const store = new ExecutionStore(need("WITNESS_DATA_DIR"));
  let gateway: WitnessGateway | undefined;
  const runner = new ExecutorRunner({
    lab: { file: need("SUBETHA_ZKTLS_DELIVERY_BIN"), srsFile: need("SUBETHA_ZKTLS_SRS_DAT") },
    version: envValue(env, "WITNESS_EXECUTOR_VERSION") ?? "unknown",
    onCleanupFailure: () => gateway?.cleanupFailed(),
  });
  const facts =
    seams.facts ??
    httpRouterFacts({
      publicBase: need("WITNESS_ROUTER_PUBLIC_BASE"),
      internalBase: need("WITNESS_ROUTER_INTERNAL_BASE"),
      operator: { principalId: need("WITNESS_ROUTER_OPERATOR_PRINCIPAL"), token: need("WITNESS_ROUTER_OPERATOR_TOKEN") },
    });
  gateway = new WitnessGateway({
    config: {
      origin: need("WITNESS_ORIGIN"),
      routerRecipient: need("WITNESS_ROUTER_RECIPIENT"),
      runDir: need("WITNESS_TMP_DIR"),
      enabled: envValue(env, "WITNESS_ENABLED") === "1",
      capacity,
      catalogue,
      slotPrincipals,
    },
    store,
    facts,
    scheduler,
    runner,
    containment: seams.containment ?? cgroupContainment(),
    owner: { pid: process.pid, bootId: currentBootId() },
    pidAlive,
    log: (event, fields) => process.stdout.write(`${JSON.stringify({ witness: event, ...(fields ?? {}) })}\n`),
  });
  return { gateway, scheduler };
}

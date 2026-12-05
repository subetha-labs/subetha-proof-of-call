/**
 * Wiring of the witness gateway from the service's environment (D1-A: inside the live service process; D1-B:
 * standalone). Nothing here is started by importing it. No secret is configured here: the
 * Router facts read is authorized by each caller's own credentials (T3b).
 *
 *   WITNESS_ENABLED=1|0             global admission switch (default 0)
 *   WITNESS_ORIGIN                  e.g. https://witness.subethalabs.com
 *   WITNESS_ROUTER_RECIPIENT        EIP-55 address of the witness Router's inbound recipient
 *   WITNESS_DATA_DIR                execution store (in the unit's ReadWritePaths=)
 *   WITNESS_TMP_DIR                 per-execution directories (RuntimeDirectory=proof-of-call-witness, tmpfs)
 *   WITNESS_CAPACITY                tickets (default 2)
 *   WITNESS_ROUTER_FACTS_PORT       the witness Router's loopback facts listener (its ROUTER_PRIVATE_FACTS_PORT, T3b)
 *   WITNESS_SLOT_PRINCIPALS         JSON {principalId: sha256(token)} allowed to reserve slots (optional)
 *   WITNESS_CATALOGUE_FILE          the versioned catalogue of enabled zkTLS profiles (JSON)
 *   WITNESS_EXECUTOR_VERSION        reported executor version
 *   WITNESS_REQUESTER_EXECUTOR=1|0  whether new Verifier sessions are admitted (requester-executor mode; default 0)
 *   WITNESS_VERIFIER_SESSIONS       concurrent Verifier sessions in total (default 2 = the Router's session places)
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

/**
 * Startup for D1-A, where the scheduler is shared with the live service's lab steps: containment check, owner lock and
 * restart recovery (`gateway.start()`, design 5.3). Unless that succeeds, the shared scheduler is FENCED: nothing more
 * runs through it — no witness job, and no live lab step either — because a process of a previous instance (or
 * another owner of the store) may still be alive next to it. The caller then also mounts no listener and starts no
 * maintenance (which would write to a store this process does not own). An operator looks, fixes, and restarts.
 */
export async function startShared(built: BuiltWitness): Promise<{ readonly ok: true; readonly recovered: Readonly<Record<string, number>> } | { readonly ok: false; readonly reason: string }> {
  try {
    const started = await built.gateway.start();
    if (!started.ok) built.scheduler.fence();
    return started;
  } catch {
    built.scheduler.fence();
    return { ok: false, reason: "recovery_failed" };
  }
}

/** Builds the gateway from the environment. Throws with a fixed message (naming the variable, never its value). */
export function witnessFromEnv(env: Env, seams: { readonly facts?: WitnessRouterFacts; readonly containment?: ContainmentCheck; readonly scheduler?: FifoScheduler; readonly onFatal?: (reason: string) => void } = {}): BuiltWitness {
  const need = (name: string): string => {
    const value = envValue(env, name);
    if (value === undefined) throw new Error(`witness: set ${name}`);
    return value;
  };
  const capacity = Number(envValue(env, "WITNESS_CAPACITY") ?? "2");
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 8) throw new Error("witness: WITNESS_CAPACITY must be 1..8");
  const requesterExecutorText = envValue(env, "WITNESS_REQUESTER_EXECUTOR") ?? "0";
  if (requesterExecutorText !== "0" && requesterExecutorText !== "1") throw new Error("witness: WITNESS_REQUESTER_EXECUTOR must be 0 or 1");
  const verifierSessionsText = envValue(env, "WITNESS_VERIFIER_SESSIONS") ?? "2";
  const verifierSessions = Number(verifierSessionsText);
  if (!/^[0-9]{1,2}$/.test(verifierSessionsText) || !Number.isSafeInteger(verifierSessions) || verifierSessions < 1 || verifierSessions > 16) throw new Error("witness: WITNESS_VERIFIER_SESSIONS must be 1..16");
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
    httpRouterFacts({ factsPort: Number(need("WITNESS_ROUTER_FACTS_PORT")) });
  gateway = new WitnessGateway({
    config: {
      origin: need("WITNESS_ORIGIN"),
      routerRecipient: need("WITNESS_ROUTER_RECIPIENT"),
      runDir: need("WITNESS_TMP_DIR"),
      enabled: envValue(env, "WITNESS_ENABLED") === "1",
      capacity,
      catalogue,
      slotPrincipals,
      requesterExecutor: requesterExecutorText === "1",
      verifierSessions,
    },
    store,
    facts,
    scheduler,
    runner,
    containment: seams.containment ?? cgroupContainment(),
    owner: { pid: process.pid, bootId: currentBootId() },
    pidAlive,
    log: (event, fields) => process.stdout.write(`${JSON.stringify({ witness: event, ...(fields ?? {}) })}\n`),
    // Fatal: exit so systemd kills the whole control group and restarts the unit into recovery (4.6, 5.3).
    onFatal: seams.onFatal ?? (() => setImmediate(() => process.exit(70))),
  });
  return { gateway, scheduler };
}

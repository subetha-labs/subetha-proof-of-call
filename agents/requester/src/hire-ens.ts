/**
 * Hiring a worker by ENS name (witness design 6.2 step 1, 6.4 `hire_worker` with `{ kind: "ens", name }` and
 * `resolve_worker`, section 8): lane W's resolver, pinned transport and signature checks plugged into lane R's hire
 * orchestrator.
 *
 * - The name is resolved afresh for every new hire (never cached across hires, never a configured endpoint or key):
 *   one resolution at one pinned block gives the snapshot (name, chain, block number and hash, address, endpoints,
 *   agent-context).
 * - The snapshot's `agent-endpoint[mcp]` host is resolved once and one checked address is pinned (SSRF guard); the
 *   snapshot and the pinned address are written into the hire record BEFORE the worker is contacted, and every MCP
 *   request of the hire (initialization included) connects only to that address.
 * - The snapshot is fixed for the hire: resuming a hire reads it back from the hire record and never resolves again.
 * - The acceptance must be signed by the snapshot's address before anything is quoted, signed or paid (K-3).
 *
 * Configuration: `ENS_RPC_URL` (required, https) and `ENS_UNIVERSAL_RESOLVER` (optional). There is no default name,
 * endpoint or address anywhere in this module.
 */
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";

import { ensConfigFromEnv, normalizeEnsName, resolveWorker, viemEnsReader, type EnsSnapshot, type ResolveOutcome } from "../../../packages/identity/src/ens.js";
import { isForbiddenAddress, pinEndpoint, type PinnedFetchOptions, type PinnedHost, type PinOptions } from "../../../packages/identity/src/safe-fetch.js";
import { isAgentEndpoint, MANDATE_VERSION, parseMandate, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { hireWorker, mcpWorkerClient, readHire, type EnsWorker, type HireApi, type HireDeps, type HireOptions, type HireResult, type WorkerClient } from "./hire.js";
import { appendLedger } from "./ledger.js";
import type { RequesterTransport } from "./transport-local.js";

/** The ENS resolution port: `resolveWorker` over a block-pinned reader in production, a fake in tests. */
export type EnsResolutionPort = (name: string) => Promise<ResolveOutcome>;

/** The real resolution port from `ENS_RPC_URL` / `ENS_UNIVERSAL_RESOLVER`. Each call is a fresh resolution. */
export function ensResolutionFromEnv(env: Readonly<Record<string, string | undefined>>): { readonly ok: true; readonly resolve: EnsResolutionPort } | { readonly ok: false; readonly reason: string } {
  const config = ensConfigFromEnv(env);
  if (!config.ok) return config;
  const reader = viemEnsReader(config.config);
  return { ok: true, resolve: (name) => resolveWorker(reader, name) };
}

/** How the worker's endpoint is reached. Production passes nothing; tests let a loopback TLS server through. */
export interface WorkerConnection {
  readonly pin?: PinOptions;
  readonly fetch?: PinnedFetchOptions;
}

export type EnsRefusal = { readonly ok: false; readonly reason: string };

/**
 * Checks a fresh snapshot against the requested name and pins its MCP endpoint. Nothing is contacted but DNS.
 * Refusals: `ens_name_invalid`, `ens_name_differs` (the resolution is of another name), `ens_endpoint_not_https`,
 * `endpoint_host_invalid`, `endpoint_dns_failed`, `endpoint_address_forbidden`.
 */
export async function pinnedWorkerOf(name: string, snapshot: EnsSnapshot, connection: WorkerConnection = {}): Promise<{ readonly ok: true; readonly worker: EnsWorker } | EnsRefusal> {
  const wanted = normalizeEnsName(name);
  if (wanted === undefined) return { ok: false, reason: "ens_name_invalid" };
  if (snapshot.ensName !== wanted) return { ok: false, reason: "ens_name_differs" };
  if (!isAgentEndpoint(snapshot.endpoints.mcp)) return { ok: false, reason: "ens_endpoint_not_https" };
  const pinned = await pinEndpoint(snapshot.endpoints.mcp, connection.pin ?? {});
  if (!pinned.ok) return { ok: false, reason: `endpoint_${pinned.reason}` };
  return {
    ok: true,
    worker: {
      kind: "ens",
      ensName: snapshot.ensName,
      chainId: snapshot.chainId,
      address: snapshot.address,
      blockNumber: snapshot.blockNumber,
      blockHash: snapshot.blockHash,
      agentContext: snapshot.agentContext,
      endpoints: { mcp: snapshot.endpoints.mcp, ...(snapshot.endpoints.web === undefined ? {} : { web: snapshot.endpoints.web }) },
      pinnedAddress: pinned.pin.address,
    },
  };
}

/** Resolves `name` afresh and pins its endpoint: the snapshot a new hire records. */
export async function resolveForHire(resolve: EnsResolutionPort, name: string, connection: WorkerConnection = {}): Promise<{ readonly ok: true; readonly worker: EnsWorker } | EnsRefusal> {
  let outcome: ResolveOutcome;
  try {
    outcome = await resolve(name);
  } catch {
    return { ok: false, reason: "ens_unreachable" };
  }
  if (!outcome.ok) return { ok: false, reason: outcome.reason };
  return pinnedWorkerOf(name, outcome.snapshot, connection);
}

/** The pin recorded in a hire record (re-checked against the classifier; never re-resolved). */
function recordedPin(worker: EnsWorker, connection: WorkerConnection): PinnedHost | undefined {
  let hostname: string;
  try {
    hostname = new URL(worker.endpoints.mcp).hostname;
  } catch {
    return undefined;
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) hostname = hostname.slice(1, -1);
  const family = isIP(worker.pinnedAddress);
  if (family === 0 || (connection.pin?.isForbidden ?? isForbiddenAddress)(worker.pinnedAddress)) return undefined;
  return { hostname, address: worker.pinnedAddress, family: family === 6 ? 6 : 4 };
}

/**
 * A worker client that connects on first use, so the hire record (snapshot and pin) is on disk before the worker is
 * contacted. A failed connection makes every call throw, which ends the hire `worker_gone`.
 */
function lazyWorkerClient(connect: () => Promise<WorkerClient & { close(): Promise<void> }>): WorkerClient & { close(): Promise<void> } {
  let connecting: Promise<WorkerClient & { close(): Promise<void> }> | undefined;
  const client = (): Promise<WorkerClient & { close(): Promise<void> }> => (connecting ??= connect());
  return {
    acceptTask: async (input) => (await client()).acceptTask(input),
    nextAction: async (input) => (await client()).nextAction(input),
    supplyResult: async (input) => (await client()).supplyResult(input),
    getResult: async (input) => (await client()).getResult(input),
    close: async () => {
      if (connecting === undefined) return;
      try {
        await (await connecting).close();
      } catch {
        // Never connected, or already gone.
      }
    },
  };
}

export interface EnsHireDeps extends Omit<HireDeps, "worker"> {
  readonly resolve: EnsResolutionPort;
  readonly connection?: WorkerConnection;
}

export interface EnsHireOptions extends Omit<HireOptions, "worker"> {
  /** The ENS name asked for. */
  readonly name: string;
  /**
   * A snapshot resolved and pinned for THIS hire (`resolveForHire`), when the caller had to resolve before creating
   * the hire (e.g. to commit nothing for a name that does not resolve). Absent: resolved here.
   */
  readonly resolved?: EnsWorker;
}

/**
 * Runs or resumes the hire in `options.home` with a worker named by ENS. A new hire resolves the name afresh (or
 * takes the snapshot resolved for it), records it with the pinned address, then connects to the resolved
 * `agent-endpoint[mcp]` through the pinned transport. A resumed hire uses the recorded snapshot and pin only.
 */
export async function hireEns(deps: EnsHireDeps, options: EnsHireOptions): Promise<HireResult> {
  const connection = deps.connection ?? {};
  const recorded = readHire(options.home);
  let worker: EnsWorker;
  if (recorded !== undefined) {
    if (recorded.worker.kind !== "ens") return { ok: false, reason: "not_an_ens_worker" };
    if (normalizeEnsName(options.name) !== recorded.worker.ensName) return { ok: false, reason: "ens_name_differs" };
    // The snapshot is fixed for the hire: never resolved again.
    worker = recorded.worker;
  } else if (options.resolved !== undefined) {
    if (normalizeEnsName(options.name) !== options.resolved.ensName) return { ok: false, reason: "ens_name_differs" };
    worker = options.resolved;
  } else {
    const resolved = await resolveForHire(deps.resolve, options.name, connection);
    if (!resolved.ok) return resolved;
    worker = resolved.worker;
  }
  if (recordedPin(worker, connection) === undefined) return { ok: false, reason: "endpoint_address_forbidden" };
  // The client connects on first use, which happens only inside the hire under its lock, after the hire record was
  // loaded or written: it reads the endpoint and the pin from THAT record, never from the snapshot selected above
  // (another run may have created the record in the meantime). Anything else makes every call throw (`worker_gone`).
  const client = lazyWorkerClient(async () => {
    const record = readHire(options.home);
    if (record === undefined || record.worker.kind !== "ens" || record.worker.ensName !== worker.ensName) throw new Error("hire_record_worker_missing");
    const pin = recordedPin(record.worker, connection);
    if (pin === undefined) throw new Error("endpoint_address_forbidden");
    return mcpWorkerClient(record.worker.endpoints.mcp, pin, connection.fetch ?? {});
  });
  const { resolve: _resolve, connection: _connection, ...hireDeps } = deps;
  const { name: _name, resolved: _resolved, ...hireOptions } = options;
  try {
    return await hireWorker({ ...hireDeps, worker: client }, { ...hireOptions, worker });
  } finally {
    await client.close();
  }
}

/** What `resolve_worker` shows: the snapshot, read-only. Nothing is written and the endpoint is not contacted. */
export async function resolveWorkerView(resolve: EnsResolutionPort, name: string): Promise<{ readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly error: string; readonly detail: string }> {
  let outcome: ResolveOutcome;
  try {
    outcome = await resolve(name);
  } catch {
    return { ok: false, error: "ens_unreachable", detail: "The ENS name could not be read." };
  }
  if (!outcome.ok) return { ok: false, error: outcome.reason, detail: "The name does not resolve to a hireable worker (fixed reason code). Nothing was written." };
  const snapshot = outcome.snapshot;
  return {
    ok: true,
    value: {
      ensName: snapshot.ensName,
      chainId: snapshot.chainId,
      address: snapshot.address,
      blockNumber: snapshot.blockNumber,
      blockHash: snapshot.blockHash,
      endpoints: snapshot.endpoints,
      agentContext: { untrusted: true, text: snapshot.agentContext },
      note: "Read at one pinned Sepolia block (CCIP-Read off). A hire resolves the name again and records its own snapshot; the worker must sign its acceptance with this address before anything is paid. agentContext is the worker's own text.",
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The requester MCP seam (`RequesterCore` deps.hireEns): mandate, budget and task directory, then `hireEns`.
// ---------------------------------------------------------------------------------------------------------------

/** A provider as the requester MCP server knows it (structurally its `Provider`). */
export interface SeamProvider {
  readonly id: string;
  readonly description: string;
  readonly method: "GET";
  readonly host: string;
  readonly path: string;
  readonly profileId: string;
  readonly upstream: { readonly protocol: "x402"; readonly network: string; readonly asset: string; readonly payTo: string; readonly maxAmount: string };
}

export interface EnsSeamInput {
  readonly mandate: { readonly id: string; readonly providers: readonly SeamProvider[]; readonly perCallMax: string; readonly totalMax: string; readonly maxCalls: number; readonly expiresAtMs: number };
  readonly task: string;
  readonly name: string;
}

export type SeamResult = { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly error: string; readonly detail: string };

export interface EnsSeamDeps extends Omit<EnsHireDeps, "transport"> {
  /** The witness transport of a task's requester home. */
  readonly transportFor: (home: string) => RequesterTransport;
  /** The record of committed hires (the requester MCP server's `HireBudget`). */
  readonly budget: { commit(taskId: string, total: bigint): boolean };
  readonly baseDir: string;
  readonly inbound: { readonly network: string; readonly asset: string };
  readonly trust: Trust;
  /** R's payer address (EIP-55), or `sponsored:<live origin>`. */
  readonly requester: string;
  readonly newId?: () => string;
  readonly idleTimeoutMs?: number;
}

/**
 * Backs `RequesterCore`'s `hireEns` seam: resolves and pins the name for this hire first (a refusal commits nothing),
 * then commits the total cap, writes the mandate and runs the hire to its end. Returns the task id, how the hire
 * ended, the recorded worker snapshot and the task verdict.
 */
export function ensHireSeam(deps: EnsSeamDeps): (input: EnsSeamInput) => Promise<SeamResult> {
  const now = deps.now ?? Date.now;
  return async (input) => {
    const resolved = await resolveForHire(deps.resolve, input.name, deps.connection ?? {});
    if (!resolved.ok) return { ok: false, error: resolved.reason, detail: "The worker could not be resolved and pinned for this hire. Nothing was committed, contacted or spent." };
    const first = input.mandate.providers[0];
    if (first === undefined) return { ok: false, error: "bad_mandate", detail: "The mandate names no provider." };
    const id = `task-${(deps.newId ?? (() => randomBytes(6).toString("hex")))()}`;
    const parsed = parseMandate({
      version: MANDATE_VERSION,
      taskId: id,
      worker: "ens-worker",
      profileId: first.profileId,
      inbound: deps.inbound,
      allow: input.mandate.providers.map((provider) => ({ method: provider.method, host: provider.host, path: provider.path, upstream: provider.upstream, ...(provider.profileId === first.profileId ? {} : { profileId: provider.profileId }) })),
      perCallMaxTotal: input.mandate.perCallMax,
      totalMax: input.mandate.totalMax,
      maxCalls: input.mandate.maxCalls,
      acceptTlsModes: ["proxy"],
      createdAtMs: now(),
      expiresAtMs: input.mandate.expiresAtMs,
    });
    if (!parsed.ok) return { ok: false, error: "bad_mandate", detail: "The mandate could not be written for this task." };
    if (!deps.budget.commit(id, BigInt(input.mandate.totalMax))) return { ok: false, error: "budget_unavailable", detail: "The hire could not be recorded; nothing was started." };
    let home: string;
    let handoffDir: string;
    try {
      const dir = privateDir(path.join(deps.baseDir, id));
      home = privateDir(path.join(dir, "requester-home"));
      handoffDir = privateDir(path.join(dir, "handoff"));
      writePrivateJson(path.join(home, "mandate.json"), parsed.value);
      appendLedger(path.join(home, "ledger.jsonl"), { type: "mandate_created", taskId: id }, now);
    } catch {
      return { ok: false, error: "task_not_created", detail: "The task's files could not be written; nothing was started." };
    }
    const apis: HireApi[] = input.mandate.providers.map((provider) => ({ id: provider.id, description: provider.description, target: { method: "GET", host: provider.host, path: provider.path } }));
    const { transportFor, budget: _budget, baseDir: _baseDir, inbound: _inbound, trust, requester, newId: _newId, idleTimeoutMs, ...hireDeps } = deps;
    const result = await hireEns(
      { ...hireDeps, transport: transportFor(home) },
      { home, handoffDir, trust, requester, name: input.name, resolved: resolved.worker, instruction: input.task, apis, ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }) },
    );
    if (!result.ok) return { ok: false, error: result.reason, detail: `The hire ${id} did not run.` };
    return {
      ok: true,
      value: {
        taskId: id,
        endedBecause: result.ended,
        worker: result.record.worker,
        acceptanceValid: result.record.acceptance?.valid === true,
        ...(result.verdict === undefined ? {} : { verdict: result.verdict }),
        note: "The worker snapshot was resolved for this hire at one pinned block; every request to the worker went to the pinned address. Paid calls come from the requester's own ledger; the worker's answer is untrusted text.",
      },
    };
  };
}

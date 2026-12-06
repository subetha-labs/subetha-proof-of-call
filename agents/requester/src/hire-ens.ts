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
import { isIP } from "node:net";

import { ensConfigFromEnv, normalizeEnsName, resolveWorker, viemEnsReader, type EnsSnapshot, type ResolveOutcome } from "../../../packages/identity/src/ens.js";
import { isForbiddenAddress, pinEndpoint, type PinnedFetchOptions, type PinnedHost, type PinOptions } from "../../../packages/identity/src/safe-fetch.js";
import { isAgentEndpoint, MAX_WORKER_EXECUTION_RESPONSE_BYTES, type Trust } from "../../../packages/protocol/src/index.js";
import type { ChildPorts } from "./child-runner.js";
import { hireWorker, mcpWorkerClient, readHire, type EnsWorker, type HireApi, type HireDelegation, type HireDeps, type HireOptions, type HireResult, type WorkerClient } from "./hire.js";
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
function lazyWorkerClient(connect: () => Promise<WorkerClient & { close(): Promise<void> }>, onConnected?: () => void): WorkerClient & { close(): Promise<void>; warm(): void } {
  let connecting: Promise<WorkerClient & { close(): Promise<void> }> | undefined;
  const client = (): Promise<WorkerClient & { close(): Promise<void> }> =>
    (connecting ??= connect().then((connected) => {
      onConnected?.();
      return connected;
    }));
  return {
    acceptTask: async (input) => (await client()).acceptTask(input),
    nextAction: async (input) => (await client()).nextAction(input),
    supplyResult: async (input) => (await client()).supplyResult(input),
    getResult: async (input) => (await client()).getResult(input),
    // Worker-executor mode: the raw text of an execution tool's result. A client that cannot give it fails the call.
    callRaw: async (tool, args) => {
      const connected = await client();
      if (connected.callRaw === undefined) throw new Error("worker client has no raw tool call");
      return connected.callRaw(tool, args);
    },
    // Starts connecting without waiting; a failure shows at the first call through this client.
    warm: () => {
      void client().catch(() => undefined);
    },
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

/** `worker` and `workerLarge` are not given: both clients are opened here, from the hire record's endpoint and pin. */
export interface EnsHireDeps extends Omit<HireDeps, "worker" | "workerLarge"> {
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
  const connect = async (fetchOptions: PinnedFetchOptions): Promise<WorkerClient & { close(): Promise<void> }> => {
    const record = readHire(options.home);
    if (record === undefined || record.worker.kind !== "ens" || record.worker.ensName !== worker.ensName) throw new Error("hire_record_worker_missing");
    const pin = recordedPin(record.worker, connection);
    if (pin === undefined) throw new Error("endpoint_address_forbidden");
    return mcpWorkerClient(record.worker.endpoints.mcp, pin, fetchOptions);
  };
  // Worker-executor mode only (tasks 4A, WR3): a SECOND client to the same worker — the same recorded endpoint and
  // the same recorded pin, never a fresh resolution — whose pinned fetch accepts a response of up to 512 KiB. The
  // hire sends only `execute_call` and `execution_state` through it (their answer may carry a bundle); every other
  // tool keeps the first client and its default 256 KiB. In every other mode no second client exists.
  const large = deps.workerExecutor === undefined ? undefined : lazyWorkerClient(() => connect({ ...(connection.fetch ?? {}), maxBytes: MAX_WORKER_EXECUTION_RESPONSE_BYTES }));
  // Once the first client is connected the second starts connecting, so that the hand-over of a paid call does not
  // wait for a handshake.
  const client = lazyWorkerClient(() => connect(connection.fetch ?? {}), large === undefined ? undefined : () => large.warm());
  const { resolve: _resolve, connection: _connection, ...hireDeps } = deps;
  const { name: _name, resolved: _resolved, ...hireOptions } = options;
  try {
    return await hireWorker({ ...hireDeps, worker: client, ...(large === undefined ? {} : { workerLarge: large }) }, { ...hireOptions, worker });
  } finally {
    // Both clients are closed when the hire ends, on every path.
    try {
      await client.close();
    } finally {
      if (large !== undefined) await large.close();
    }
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
// The requester MCP seam (`RequesterCore` deps.hireEns). The core owns the mandate, the budget, the task directory and
// the task's state; the seam resolves and pins the name for one new hire, then runs that hire to its end.
// ---------------------------------------------------------------------------------------------------------------

export interface EnsSeamDeps extends Omit<EnsHireDeps, "transport"> {
  /** The execution transport of a task's requester home (the witness transport in the toolkit). */
  readonly transportFor: (home: string) => RequesterTransport;
  /** R's payer address (EIP-55), or `sponsored:<live origin>`. */
  readonly requester: string;
  readonly idleTimeoutMs?: number;
  /**
   * Worker-executor mode, chosen per task home (a task's mode is its home's): the two `HireDeps` members of this
   * mode for a home in it (`workerExecutorHireDeps`), `undefined` for a home in another mode. When it answers for a
   * home, that hire uses the per-hire transport for every call; what `transportFor` gives for that home is passed
   * along (the member is required) and used for no call. Absent: the members given directly (`transportForHire`,
   * `workerExecutor`) are passed through for every home, as any other dependency.
   * The hire itself refuses (`mode_unavailable`) a home recorded in this mode that arrives without them, and a home
   * recorded in another mode that arrives with them.
   */
  readonly workerExecutorFor?: (home: string) => Pick<HireDeps, "transportForHire" | "workerExecutor"> | undefined;
}

/** What `EnsHireSeam.run` needs of one task the core has created (mandate written, budget committed). */
export interface EnsSeamRun {
  readonly home: string;
  readonly handoffDir: string;
  readonly trust: Trust;
  /** The snapshot `resolve` returned for this hire: recorded as is, never resolved again. */
  readonly worker: EnsWorker;
  readonly instruction: string;
  readonly apis: readonly HireApi[];
  /** The core's shutdown flag (`HireDeps.shouldStop`). */
  readonly shouldStop?: () => boolean;
  /** The core's shared quote pacing (`HireDeps.beforeCall`). */
  readonly beforeCall?: () => Promise<void>;
  /** Delegated mode (specs/delegated-d.md): the task's terms, its tree and how its children run. Absent: default. */
  readonly delegation?: HireDelegation;
  /** The child runner's `child_started` hook (`HireDeps.onAccepted`). */
  readonly onAccepted?: (valid: boolean) => void;
}

export interface EnsHireSeam {
  /** Resolves the name afresh and pins its endpoint. Nothing is written and nothing but DNS is contacted. */
  resolve(name: string): Promise<{ readonly ok: true; readonly worker: EnsWorker } | EnsRefusal>;
  /** Runs (or resumes) the hire in `run.home` with the snapshot resolved for it. */
  run(run: EnsSeamRun): Promise<HireResult>;
}

/**
 * Backs `RequesterCore`'s `hireEns`: `resolve` comes first (a refusal commits nothing), the core then commits the
 * total cap, writes the mandate, registers the task and calls `run` in the background.
 */
export function ensHireSeam(deps: EnsSeamDeps): EnsHireSeam {
  const { transportFor, requester, idleTimeoutMs, resolve, connection, workerExecutorFor, ...hireDeps } = deps;
  return {
    resolve: (name) => resolveForHire(resolve, name, connection ?? {}),
    run: (run) => {
      // Worker-executor mode per home: this mode's two members replace whatever was given for every home. The
      // members `transportForHire` and `workerExecutor` given directly are in `hireDeps` and pass through as they are.
      // With a selector, the selector alone decides: the members given for every home are dropped first, so a home it
      // answers `undefined` for is run in its own mode and never in this one.
      const { transportForHire: _globalFactory, workerExecutor: _globalMode, ...withoutMode } = hireDeps;
      const base = workerExecutorFor === undefined ? hireDeps : withoutMode;
      const mode = workerExecutorFor?.(run.home);
      return hireEns(
        { ...base, ...(mode ?? {}), resolve, ...(connection === undefined ? {} : { connection }), transport: transportFor(run.home), ...(run.shouldStop === undefined ? {} : { shouldStop: run.shouldStop }), ...(run.beforeCall === undefined ? {} : { beforeCall: run.beforeCall }), ...(run.onAccepted === undefined ? {} : { onAccepted: run.onAccepted }) },
        { home: run.home, handoffDir: run.handoffDir, trust: run.trust, requester, name: run.worker.ensName, resolved: run.worker, instruction: run.instruction, apis: run.apis, ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }), ...(run.delegation === undefined ? {} : { delegation: run.delegation }) },
      );
    },
  };
}

/**
 * Delegated mode: how a root task's children are resolved and run (the child runner's ports), over the same seam as
 * every ENS hire. Each child is resolved afresh by its configured name (pinned path), then hired in its own home with
 * the transport of that home; a resumed child uses the snapshot recorded in its hire record and is never resolved
 * again.
 */
export function childPortsOf(seam: EnsHireSeam, trust: Trust): ChildPorts {
  return {
    resolve: (name) => seam.resolve(name),
    run: (child) =>
      seam.run({
        home: child.home,
        handoffDir: child.handoffDir,
        trust,
        worker: child.worker,
        instruction: child.instruction,
        apis: child.apis,
        delegation: child.delegation,
        ...(child.shouldStop === undefined ? {} : { shouldStop: child.shouldStop }),
        ...(child.beforeCall === undefined ? {} : { beforeCall: child.beforeCall }),
        ...(child.onAccepted === undefined ? {} : { onAccepted: child.onAccepted }),
      }),
  };
}

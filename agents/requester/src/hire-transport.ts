/**
 * Worker-executor mode, the per-hire transport hand-off (specs/worker-executor-tasks.md section 4A, task WR3;
 * specs/worker-executor-design.md 9).
 *
 * In the three other modes a transport is made from the task's home before any worker is known. This mode's transport
 * needs what only a hire has: the worker's pinned signing address and the worker's three execution tools over the
 * hire's own MCP connection. So the hire builds it — once, after its record was written or loaded — through a
 * `HireTransportFactory`, and uses it for every call of that hire (`planCall`, `resumeCall`, `verifyCall`).
 *
 *  - `workerExecutorTransportFactory`: the factory of this mode, from what exists before any worker is known.
 *  - `workerExecutionPortOf`: the production adapter — the three tools over the hire's two worker clients.
 *  - `workerExecutorHireDeps`: the two `HireDeps` members of this mode from one set of dependencies, so the witness
 *    origin the acceptance is checked for and the one the transport registers at cannot differ.
 *
 * Nothing here attaches a Verifier session or asks the witness to execute, and nothing here falls back to another
 * mode. This file reads no key and writes no log line.
 */
import path from "node:path";

import { acceptanceExecutorOf, HIRE_RECORD_VERSION, type WORKER_EXECUTOR_THRESHOLDS } from "../../../packages/protocol/src/index.js";
import { readJson } from "../../../packages/runtime/src/fsutil.js";
import type { WorkerClient } from "./hire.js";
import type { RequesterTransport } from "./transport-local.js";
import { WorkerExecutorTransport } from "./transport-worker-executor.js";
import { hireEvidenceOf } from "./verify.js";
import { workerExecutionPortFrom, type GrantWitnessAccess, type WorkerExecutionPort, type WorkerToolCall } from "./worker-execution-port.js";

/** What the mode needs that exists before any worker is known. Assembled by the toolkit; injectable in tests. */
export interface WorkerExecutorModeDeps {
  /** The witness's description and the two owner routes of the grant path family, for ONE witness origin. */
  readonly witness: GrantWitnessAccess;
  /** EIP-191 signature with the funding key that signs the purchases (the grants' signer). */
  readonly signText: (text: string) => Promise<string>;
  /** The address of that key: the `requester` of the hire binding in this mode. */
  readonly payerAddress: string;
  /** The published sha256 digests of the `delivery` binaries a worker may commit to in its v2 acceptance. */
  readonly deliveryPins: readonly string[];
  readonly now?: () => number;
  readonly thresholds?: typeof WORKER_EXECUTOR_THRESHOLDS;
  /**
   * An addition to section 4A, optional: the pause between two polls of `execution_state` while a bundle is awaited.
   * Default: the transport's own real timer. Tests pass their clock's.
   */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** What only the hire knows, once the hire record exists. */
export interface HireTransportContext {
  /** R's private home of the hire (`hire.json`, `calls/`). */
  readonly home: string;
  readonly taskId: string;
  /** The worker's signing address pinned in the hire record, and its three execution tools for this task. */
  readonly worker: { readonly address: string; readonly port: WorkerExecutionPort };
}

/** Builds the transport of one hire. Called once per run of a hire, after the hire record was written or loaded. */
export type HireTransportFactory = (ctx: HireTransportContext) => RequesterTransport;

/** The hire record's file in R's home (`hire.ts` writes it and imports this module, so the name is repeated here). */
const HIRE_RECORD_FILE = "hire.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The digest of the hire's v2 acceptance, as the transport checks the worker's execution statement against it — read
 * from the hire record when a bundle arrives, and REVALIDATED there rather than taken from a flag (`hireEvidenceOf`:
 * the hire judged the acceptance valid, the saved text is a canonical v2 acceptance for THIS witness origin, and its
 * signature recovers the pinned address). Two more conditions are this factory's own: the pinned address is the one
 * the transport was built for, and the binary the acceptance commits to is still one of the published pins.
 * `undefined` otherwise: the bundle is still collected and verified, no statement is kept, and the call cannot be
 * attributed.
 */
function acceptanceDigestOf(home: string, witnessOrigin: string, workerAddress: string, deliveryPins: readonly string[]): string | undefined {
  const evidence = hireEvidenceOf(home, witnessOrigin);
  if (evidence.acceptanceSha256 === undefined || evidence.workerAddress !== workerAddress) return undefined;
  const raw = readJson(path.join(home, HIRE_RECORD_FILE), 4 * 1024 * 1024);
  const acceptance = isRecord(raw) && raw["version"] === HIRE_RECORD_VERSION ? raw["acceptance"] : undefined;
  if (!isRecord(acceptance) || typeof acceptance["text"] !== "string") return undefined;
  const commitment = acceptanceExecutorOf(acceptance["text"]);
  if (!commitment.ok || !deliveryPins.includes(commitment.value.deliverySha256)) return undefined;
  return evidence.acceptanceSha256;
}

/**
 * The factory of worker-executor mode: one `WorkerExecutorTransport` per hire, bound to that hire's home, to the
 * worker's pinned address (the grantee of every grant of the hire) and to the worker's tools for that task. A resumed
 * hire calls it again with the recorded snapshot and gets the same transport.
 */
export function workerExecutorTransportFactory(deps: WorkerExecutorModeDeps): HireTransportFactory {
  const pins = Object.freeze([...deps.deliveryPins]);
  return (ctx) =>
    new WorkerExecutorTransport({
      port: ctx.worker.port,
      witness: deps.witness,
      workerAddress: ctx.worker.address,
      payerAddress: deps.payerAddress,
      signText: deps.signText,
      home: ctx.home,
      now: deps.now ?? Date.now,
      ...(deps.thresholds === undefined ? {} : { thresholds: deps.thresholds }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      acceptanceSha256: () => acceptanceDigestOf(ctx.home, deps.witness.origin, ctx.worker.address, pins),
    });
}

/**
 * The two members a hire in this mode is given (`HireDeps.transportForHire`, `HireDeps.workerExecutor`), from one set
 * of dependencies: the acceptance is required for the witness origin the transport registers at, and for the same
 * pins the transport accepts a statement under.
 */
export function workerExecutorHireDeps(deps: WorkerExecutorModeDeps): { readonly transportForHire: HireTransportFactory; readonly workerExecutor: { readonly deliveryPins: readonly string[]; readonly witnessOrigin: string } } {
  return { transportForHire: workerExecutorTransportFactory(deps), workerExecutor: { deliveryPins: Object.freeze([...deps.deliveryPins]), witnessOrigin: deps.witness.origin } };
}

/**
 * The production MCP adapter: the worker's three execution tools of one task over the hire's two worker clients.
 *
 * Which client carries which tool is decided here and nowhere else:
 *  - `reserve_execution` goes through `standard` — the client of every other tool of the hire, whose pinned fetch
 *    keeps the default 256 KiB — and its answer is read with the 256 KiB reader;
 *  - `execute_call` and `execution_state`, the two tools whose answer may carry a bundle, go through `large` — a
 *    client whose pinned fetch has `maxBytes = MAX_WORKER_EXECUTION_RESPONSE_BYTES` (512 KiB) — and are read with
 *    the 512 KiB reader. No other tool is ever sent through `large`.
 * An answer over a limit is a failed read (`{ ok: false, reason: "transport" }`), never a truncated one: the fetch
 * rejects a body over its limit and the readers refuse a text over theirs. A client without `callRaw`, a call that
 * throws and an answer that is not exactly a known answer are the same failure. Nothing is retried here.
 *
 * The task id and the task secret are added to the arguments by `workerExecutionPortFrom` and appear nowhere else.
 * Each exchange of the pinned fetch is one request on its own connection (`agent: false`), which is what the
 * contract of `WorkerExecutionPort.reserve` asks for.
 */
export function workerExecutionPortOf(clients: { readonly standard: WorkerClient; readonly large: WorkerClient }, task: { readonly taskId: string; readonly taskSecret: string }): WorkerExecutionPort {
  const over =
    (client: WorkerClient): WorkerToolCall =>
    async (tool, args) => {
      if (client.callRaw === undefined) throw new Error("worker client has no raw tool call");
      return client.callRaw(tool, args);
    };
  const standard = workerExecutionPortFrom(over(clients.standard), task);
  const large = workerExecutionPortFrom(over(clients.large), task);
  return { reserve: (seq) => standard.reserve(seq), execute: (input) => large.execute(input), state: (seq) => large.state(seq) };
}

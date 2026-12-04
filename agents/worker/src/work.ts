import { existsSync, rmSync } from "node:fs";
import path from "node:path";

import { parseHandoff, parseTask, sameApi, WORK_RESULT_VERSION, type ApiTarget, type WorkResult } from "../../../packages/protocol/src/index.js";
import { inside, privateDir, readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";
import { signWorkerResult, type WorkerSigner } from "../../../packages/identity/src/sign.js";

export interface WorkDeps {
  readonly lab: Lab;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /**
   * The worker's identity key (specs/ens-identity.md): when present, every result is signed with it, so a requester
   * that hired this worker by ENS name can check that the name's address stands behind the result.
   */
  readonly identity?: WorkerSigner;
}

export interface WorkOptions {
  /** The task envelope the worker accepted. */
  readonly taskFile: string;
  /** The per-call hand-off directory written by the requester (`call-<n>/`). */
  readonly handoffCallDir: string;
  /** The worker's own private working directory. */
  readonly workDir: string;
  /**
   * Demonstration only: produce a deliverable WITHOUT calling the API and without a bundle. Shows that the requester
   * does not accept a report that has no proof behind it.
   */
  readonly skipApi?: boolean;
}

export type WorkResultOutcome = { readonly ok: true; readonly result: WorkResult; readonly resultFile: string } | { readonly ok: false; readonly stage: "input" | "session" | "prove"; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A one-line report from the response the worker saw. Generic; uses a price field when the response has one. */
export function reportOf(instruction: string, host: string, apiPath: string, response: Uint8Array): string {
  const text = Buffer.from(response).toString("utf8");
  let detail = `${response.length} bytes`;
  try {
    const parsed = JSON.parse(text) as unknown;
    const data = isRecord(parsed) && isRecord(parsed["data"]) ? parsed["data"] : parsed;
    if (isRecord(data)) {
      const priceKey = Object.keys(data).find((key) => /price/i.test(key) && (typeof data[key] === "string" || typeof data[key] === "number"));
      detail = priceKey === undefined ? `JSON object with keys ${Object.keys(data).slice(0, 6).join(", ")}` : `${priceKey} = ${String(data[priceKey])}`;
    }
  } catch {
    detail = `${response.length} bytes (not JSON)`;
  }
  return `Task "${instruction.slice(0, 120)}": https://${host}${apiPath} answered ${detail}.`;
}

const MAX_ORDER_BYTES = 64 * 1024;
/** The form of a task-bound order id (design section 4): upper 16 bytes zero, 64 lowercase hex characters. */
const ORDER_ID = /^0{32}[0-9a-f]{32}$/;

/**
 * Checks the final order ITSELF against the task the worker accepted: the order is what the executor runs, so it is
 * not enough that the envelope around it names the right API. Returns the first field that differs, or undefined.
 * The task envelope carries no order id (it is written before any call exists), so the order id is checked for its
 * task-bound form only. The payment header's value is never read here.
 */
export function finalOrderMismatch(order: unknown, api: ApiTarget): "unreadable" | "target_host" | "target_port" | "target_path" | "method" | "order_id" | "payment_header" | undefined {
  if (!isRecord(order)) return "unreadable";
  const target = order["target"];
  const request = order["request"];
  if (!isRecord(target) || !isRecord(request)) return "unreadable";
  if (target["host"] !== api.host) return "target_host";
  if (target["port"] !== api.port) return "target_port";
  if (target["path"] !== api.path) return "target_path";
  if (request["method"] !== api.method) return "method";
  if (typeof order["order_id"] !== "string" || !ORDER_ID.test(order["order_id"])) return "order_id";
  const header = request["payment_header"];
  if (!isRecord(header) || typeof header["name"] !== "string" || typeof header["value"] !== "string") return "payment_header";
  return undefined;
}

/**
 * Steps 6–7 of one call (design section 6): run the TLS session against the Router's loopback Verifier, produce the
 * proof bundle, and return it with a deliverable. The worker holds none of the requester's keys and never calls the
 * Router API. The final order carries a bearer payment header: it is never logged, and when the worker is done with
 * a call - success or failure - neither its private copy nor the copy in the shared hand-off directory remains.
 */
export async function work(deps: WorkDeps, options: WorkOptions): Promise<WorkResultOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const task = parseTask(readJson(options.taskFile));
  if (!task.ok) return { ok: false, stage: "input", reason: `task_invalid:${task.reason}` };
  const handoff = parseHandoff(readJson(path.join(options.handoffCallDir, "handoff.json")));
  if (!handoff.ok) return { ok: false, stage: "input", reason: `handoff_invalid:${handoff.reason}` };
  const pkg = handoff.value;
  const sharedOrder = inside(options.handoffCallDir, pkg.finalOrderFile);
  const orderFinal = path.join(options.workDir, `call-${pkg.callNumber}`, "order_final.json");

  try {
    // The worker executes only the API named in the task it accepted.
    if (pkg.taskId !== task.value.taskId || !sameApi(pkg.api, task.value.api)) return { ok: false, stage: "input", reason: "handoff_target_differs_from_task" };

    const resultFile = path.join(options.handoffCallDir, "result.json");
    const finish = async (unsigned: WorkResult): Promise<WorkResultOutcome> => {
      let result = unsigned;
      if (deps.identity !== undefined) {
        // Signed over the task, the call and the digests of what is returned: the bundle bytes, the report text and
        // the response the worker saw.
        const bundleBytes = unsigned.bundleFile === undefined ? undefined : readBounded(path.join(options.handoffCallDir, unsigned.bundleFile), 256 * 1024);
        const identity = await signWorkerResult(deps.identity, {
          taskId: unsigned.taskId,
          callNumber: unsigned.callNumber,
          ...(bundleBytes === undefined ? {} : { bundleSha256: sha256Hex(bundleBytes) }),
          deliverableSha256: sha256Hex(unsigned.deliverable.text),
          ...(unsigned.deliverable.responseSha256 === undefined ? {} : { responseSha256: unsigned.deliverable.responseSha256 }),
        });
        if (identity !== undefined) result = { ...unsigned, identity };
      }
      writePrivateJson(resultFile, result);
      return { ok: true, result, resultFile };
    };

    if (options.skipApi === true) {
      log("worker: --skip-api: returning a report without calling the API (no bundle)");
      return await finish({ version: WORK_RESULT_VERSION, taskId: pkg.taskId, callNumber: pkg.callNumber, deliverable: { text: `Task "${task.value.instruction.slice(0, 120)}": done (the API was not called).` } });
    }
    // Three deadlines, all before anything runs: the session window, the window for returning the bundle, and the
    // validity of the payment credential itself.
    const startedAt = now();
    if (startedAt >= pkg.deadlines.sessionBy) return { ok: false, stage: "input", reason: "session_deadline_passed" };
    if (startedAt >= pkg.deadlines.returnBundleBy) return { ok: false, stage: "input", reason: "return_deadline_passed" };
    if (startedAt >= pkg.deadlines.credentialExpiresAt) return { ok: false, stage: "input", reason: "credential_expired" };

    // The final order is read once, checked against the task, and the checked bytes are what the executor gets.
    if (!existsSync(sharedOrder)) return { ok: false, stage: "input", reason: "final_order_missing" };
    const orderBytes = readBounded(sharedOrder, MAX_ORDER_BYTES);
    let order: unknown;
    try {
      order = orderBytes === undefined ? undefined : (JSON.parse(orderBytes.toString("utf8")) as unknown);
    } catch {
      order = undefined;
    }
    const mismatch = orderBytes === undefined ? "unreadable" : finalOrderMismatch(order, task.value.api);
    if (orderBytes === undefined || mismatch !== undefined) return { ok: false, stage: "input", reason: mismatch === "unreadable" ? "final_order_unreadable" : `final_order_differs_from_task:${String(mismatch)}` };

    const callDir = privateDir(path.join(options.workDir, `call-${pkg.callNumber}`));
    const exec = privateDir(path.join(callDir, "executor"));
    privateDir(path.join(exec, "private_inbox"));
    writePrivate(orderFinal, orderBytes);

    const timeoutSecs = Math.max(30, Math.floor((pkg.deadlines.sessionBy - now()) / 1000));
    const sessionArgs = ["executor-session", "--executor-dir", exec, "--order", orderFinal, "--verifier-addr", pkg.verifier.address, "--host", pkg.api.host, "--port", "443", "--path", pkg.api.path, "--trust", pkg.tls.trust, "--timeout-secs", String(timeoutSecs)];
    if (pkg.tls.mode === "proxy") sessionArgs.push("--tls-mode", "proxy");
    const session = await deps.lab.run(sessionArgs, (timeoutSecs + 60) * 1000, path.join(callDir, "lab-session.log"));
    if (session.code !== 0) return { ok: false, stage: "session", reason: "executor_session_failed" };

    const prove = await deps.lab.run(["executor-prove", "--executor-dir", exec, "--order", orderFinal], 900_000, path.join(callDir, "lab-prove.log"));
    const bundle = prove.code === 0 ? readBounded(path.join(exec, "bundle.json"), 256 * 1024) : undefined;
    if (bundle === undefined) return { ok: false, stage: "prove", reason: "executor_prove_failed" };
    writePrivate(path.join(options.handoffCallDir, "bundle.json"), bundle);

    // The response the worker saw (its own session secret). The digest lets the requester match the report to the
    // response it decrypts itself.
    const secret = readJson(path.join(exec, "private", "secret.json"));
    const payloadHex = isRecord(secret) && typeof secret["payload_hex"] === "string" && /^([0-9a-f]{2})*$/.test(secret["payload_hex"]) ? secret["payload_hex"] : undefined;
    const response = payloadHex === undefined ? undefined : Buffer.from(payloadHex, "hex");
    const text = response === undefined ? `Task "${task.value.instruction.slice(0, 120)}": the API was called; the response could not be read back.` : reportOf(task.value.instruction, pkg.api.host, pkg.api.path, response);
    return await finish({ version: WORK_RESULT_VERSION, taskId: pkg.taskId, callNumber: pkg.callNumber, bundleFile: "bundle.json", deliverable: { text, ...(response === undefined ? {} : { responseSha256: sha256Hex(response) }) } });
  } finally {
    // The bearer payment header does not outlive the worker's handling of this call, whatever the outcome: neither
    // the worker's private copy nor the copy in the shared hand-off directory. The requester keeps its own final
    // order in its private call directory and needs neither. (Unlinked, not securely erased.)
    rmSync(orderFinal, { force: true });
    rmSync(sharedOrder, { force: true });
  }
}

import { chmodSync, copyFileSync, existsSync, rmSync } from "node:fs";
import path from "node:path";

import { parseHandoff, parseTask, sameApi, WORK_RESULT_VERSION, type WorkResult } from "../../../packages/protocol/src/index.js";
import { inside, privateDir, readBounded, readJson, sha256Hex, writePrivate, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import type { Lab } from "../../../packages/runtime/src/lab.js";

export interface WorkDeps {
  readonly lab: Lab;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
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

/**
 * Steps 6–7 of one call (design section 6): run the TLS session against the Router's loopback Verifier, produce the
 * proof bundle, and return it with a deliverable. The worker holds none of the requester's keys and never calls the
 * Router API. The final order carries a bearer payment header: it is never logged and the worker's copy is deleted.
 */
export async function work(deps: WorkDeps, options: WorkOptions): Promise<WorkResultOutcome> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => undefined);
  const task = parseTask(readJson(options.taskFile));
  if (!task.ok) return { ok: false, stage: "input", reason: `task_invalid:${task.reason}` };
  const handoff = parseHandoff(readJson(path.join(options.handoffCallDir, "handoff.json")));
  if (!handoff.ok) return { ok: false, stage: "input", reason: `handoff_invalid:${handoff.reason}` };
  const pkg = handoff.value;
  // The worker executes only the API named in the task it accepted.
  if (pkg.taskId !== task.value.taskId || !sameApi(pkg.api, task.value.api)) return { ok: false, stage: "input", reason: "handoff_target_differs_from_task" };

  const resultFile = path.join(options.handoffCallDir, "result.json");
  const finish = (result: WorkResult): WorkResultOutcome => {
    writePrivateJson(resultFile, result);
    return { ok: true, result, resultFile };
  };

  if (options.skipApi === true) {
    log("worker: --skip-api: returning a report without calling the API (no bundle)");
    return finish({ version: WORK_RESULT_VERSION, taskId: pkg.taskId, callNumber: pkg.callNumber, deliverable: { text: `Task "${task.value.instruction.slice(0, 120)}": done (the API was not called).` } });
  }
  if (now() >= pkg.deadlines.sessionBy) return { ok: false, stage: "input", reason: "session_deadline_passed" };

  const callDir = privateDir(path.join(options.workDir, `call-${pkg.callNumber}`));
  const exec = privateDir(path.join(callDir, "executor"));
  privateDir(path.join(exec, "private_inbox"));
  const orderFinal = path.join(callDir, "order_final.json");
  const source = inside(options.handoffCallDir, pkg.finalOrderFile);
  if (!existsSync(source)) return { ok: false, stage: "input", reason: "final_order_missing" };
  copyFileSync(source, orderFinal);
  chmodSync(orderFinal, 0o600);

  try {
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
    return finish({ version: WORK_RESULT_VERSION, taskId: pkg.taskId, callNumber: pkg.callNumber, bundleFile: "bundle.json", deliverable: { text, ...(response === undefined ? {} : { responseSha256: sha256Hex(response) }) } });
  } finally {
    // The worker's copy of the bearer payment header does not outlive the session.
    rmSync(orderFinal, { force: true });
  }
}

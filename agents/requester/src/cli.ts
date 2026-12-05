/**
 * Requester agent (A) command line.
 *
 *   mandate    create the terms of the hire (allowed API, caps, expiry) in A's private home
 *   task       write the task envelope for the worker into the hand-off directory
 *   plan-call  quote, check the mandate, pay the Router and hand one API call to the worker
 *   verify     attest, read the Router's verdict, decrypt locally and decide
 *   ledger     print the budget summary
 *   report     write a human-readable HTML report (from this home, or from an evidence file with --evidence)
 *
 * Agent mode (specs/agent-mode.md): `mandate --apis-file` for several APIs, then
 *   agent-task   write the task and the set of APIs the worker may ask for
 *   serve-task   answer the worker's requests for paid calls, verify each call, decide the task verdict
 *   verify-task  decide the task verdict again from this home
 *   task-report  write the HTML page of the task
 *
 * `plan-call`, `verify` and `serve-task` take `--witness` to run each paid call's session on SubEtha's witness gateway
 * (SUBETHA_WITNESS_ORIGIN, see transport-witness.ts) instead of handing it to a worker on this machine.
 *
 * Secrets come from the environment only and are never printed (see router.ts for the variable names).
 */
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { MANDATE_VERSION, parseAgentTask, parseMandate, TASK_VERSION, type TaskVerdict, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { labFromEnv } from "../../../packages/runtime/src/lab.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { loadMandate, planCall } from "./plan-call.js";
import { partiesFromEnv, renderReport, reportInputFromEvidence, reportInputFromHome } from "./report.js";
import { routerFromEnv, signPersonalWithKey } from "./router.js";
import type { RequesterTransport } from "./transport-local.js";
import { witnessTransportFromEnv } from "./transport-witness.js";
import { agentTaskOf, serveTask, type AgentApiSpec } from "./serve-task.js";
import { readTrace, renderTaskReport } from "./task-report.js";
import { verifyTask } from "./task-verdict.js";
import { verifyCall } from "./verify.js";

function argOf(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}
function need(args: readonly string[], name: string): string {
  const value = argOf(args, name);
  if (value === undefined || value.startsWith("--")) {
    process.stderr.write(`requester: missing --${name}\n`);
    process.exit(2);
  }
  return value;
}
function out(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
const log = (line: string): void => void process.stderr.write(`${line}\n`);

/** `GET:host/path` -> target. */
function targetOf(text: string): { method: string; host: string; path: string } {
  const match = /^([A-Z]+):([^/]+)(\/.*)$/.exec(text);
  if (match === null) {
    process.stderr.write("requester: --api must look like GET:api.example.com/v1/price\n");
    process.exit(2);
  }
  return { method: match[1]!, host: match[2]!, path: match[3]! };
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const env = process.env;
  const home = path.resolve(argOf(args, "home") ?? env["AGENT_REQUESTER_HOME"] ?? "requester-home");
  const handoffDir = path.resolve(argOf(args, "handoff") ?? env["AGENT_HANDOFF_DIR"] ?? "handoff");

  if (command === "mandate") {
    if (existsSync(path.join(home, "mandate.json"))) {
      process.stderr.write("requester: this home already has a mandate; use a new --home for a new task\n");
      process.exit(1);
    }
    // Agent mode: `--apis-file` names a JSON file with the allowed APIs (each with its own upstream terms and, if it
    // differs from --profile, its Router profile). Otherwise one API is given by the flags, as before.
    const apisFile = argOf(args, "apis-file");
    const target = apisFile === undefined ? targetOf(need(args, "api")) : undefined;
    const fromFile = apisFile === undefined ? undefined : readJson(path.resolve(apisFile), 256 * 1024);
    if (apisFile !== undefined && !Array.isArray(fromFile)) {
      process.stderr.write("requester: --apis-file must be a JSON array of allowed APIs\n");
      process.exit(1);
    }
    const now = Date.now();
    const doc = {
      version: MANDATE_VERSION,
      taskId: need(args, "task"),
      worker: need(args, "worker"),
      profileId: need(args, "profile"),
      inbound: { network: need(args, "inbound-network"), asset: need(args, "inbound-asset") },
      allow:
        target === undefined
          ? (fromFile as unknown[]).map((entry) => {
              // Only the fields of an allowed API are taken; `id` and `description` are for the task envelope.
              const api = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
              return { method: api["method"], host: api["host"], path: api["path"], upstream: api["upstream"], ...(api["profileId"] === undefined ? {} : { profileId: api["profileId"] }) };
            })
          : [{ method: target.method, host: target.host, path: target.path, upstream: { protocol: "x402", network: need(args, "upstream-network"), asset: need(args, "upstream-asset"), payTo: need(args, "upstream-pay-to"), maxAmount: need(args, "upstream-max") } }],
      perCallMaxTotal: need(args, "per-call-max"),
      totalMax: need(args, "total-max"),
      maxCalls: Number(need(args, "max-calls")),
      acceptTlsModes: (argOf(args, "tls-modes") ?? "proxy").split(","),
      createdAtMs: now,
      expiresAtMs: now + Number(need(args, "ttl-seconds")) * 1000,
    };
    const parsed = parseMandate(doc);
    if (!parsed.ok) {
      process.stderr.write(`requester: invalid mandate: ${parsed.reason}\n`);
      process.exit(1);
    }
    privateDir(home);
    writePrivateJson(path.join(home, "mandate.json"), parsed.value);
    appendLedger(path.join(home, "ledger.jsonl"), { type: "mandate_created", taskId: parsed.value.taskId });
    out({ created: true, taskId: parsed.value.taskId, allow: parsed.value.allow.map((entry) => `${entry.method} https://${entry.host}${entry.path}`), perCallMaxTotal: parsed.value.perCallMaxTotal, totalMax: parsed.value.totalMax, maxCalls: parsed.value.maxCalls, expiresAt: new Date(parsed.value.expiresAtMs).toISOString() });
    return;
  }

  if (command === "task") {
    const mandate = loadMandate(home);
    if (mandate === undefined) {
      process.stderr.write("requester: no valid mandate in this home\n");
      process.exit(1);
    }
    const api = mandate.allow[0]!;
    privateDir(handoffDir);
    const task = { version: TASK_VERSION, taskId: mandate.taskId, instruction: need(args, "instruction"), api: { method: api.method, host: api.host, port: 443, path: api.path } };
    writePrivateJson(path.join(handoffDir, "task.json"), task);
    out({ written: path.join(handoffDir, "task.json"), task });
    return;
  }

  if (command === "agent-task") {
    // Agent mode: the task in words and the set of APIs the worker may ask for. No budget and no payment term.
    const mandate = loadMandate(home);
    if (mandate === undefined) {
      process.stderr.write("requester: no valid mandate in this home\n");
      process.exit(1);
    }
    const apisFile = argOf(args, "apis-file");
    const raw = apisFile === undefined ? [] : readJson(path.resolve(apisFile), 256 * 1024);
    const describe: AgentApiSpec[] = [];
    for (const entry of Array.isArray(raw) ? raw : []) {
      if (typeof entry === "object" && entry !== null) {
        const api = entry as Record<string, unknown>;
        if (typeof api["id"] === "string" && typeof api["description"] === "string" && typeof api["host"] === "string" && typeof api["path"] === "string") describe.push({ id: api["id"], description: api["description"], host: api["host"], path: api["path"] });
      }
    }
    const task = parseAgentTask(agentTaskOf(mandate, need(args, "instruction"), describe));
    if (!task.ok) {
      process.stderr.write(`requester: invalid task: ${task.reason}\n`);
      process.exit(1);
    }
    privateDir(handoffDir);
    writePrivateJson(path.join(handoffDir, "agent-task.json"), task.value);
    out({ written: path.join(handoffDir, "agent-task.json"), task: task.value });
    return;
  }

  if (command === "verify-task") {
    // Decides the task verdict again from this home and the worker's answer. Asks nobody.
    const result = verifyTask({ home, handoffDir });
    out(result.ok ? { verdict: result.verdict, file: result.file } : result);
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === "task-report") {
    const mandate = loadMandate(home);
    const verdict = readJson(path.join(home, "task-verdict.json"), 1024 * 1024);
    const task = parseAgentTask(readJson(path.join(handoffDir, "agent-task.json")));
    if (mandate === undefined || verdict === undefined) {
      process.stderr.write("requester: no mandate or no task verdict in this home (run serve-task or verify-task first)\n");
      process.exit(1);
    }
    writeFileSync(path.resolve(need(args, "out")), renderTaskReport({ mandate, verdict: verdict as TaskVerdict, instruction: task.ok ? task.value.instruction : "", trace: readTrace(handoffDir), parties: partiesFromEnv(env) }), { mode: 0o644 });
    out({ written: argOf(args, "out") });
    return;
  }

  if (command === "ledger") {
    const mandate = loadMandate(home);
    const lines = readLedger(path.join(home, "ledger.jsonl"));
    const summary = summarize(lines);
    out({ taskId: mandate?.taskId, consumed: summary.consumed.toString(), totalMax: mandate?.totalMax, calls: summary.calls, maxCalls: mandate?.maxCalls, verifiedCalls: summary.verifiedOrderIds.size, events: lines.map((line) => ({ at: line.at, type: line.type, ...("callNumber" in line ? { callNumber: line.callNumber } : {}), ...("reason" in line && line.reason !== undefined ? { reason: line.reason } : {}), ...("outcome" in line ? { outcome: line.outcome } : {}), ...("verified" in line ? { verified: line.verified } : {}) })) });
    return;
  }

  if (command === "report") {
    // Reads the mandate, the ledger and the saved verdicts (or one evidence file) and writes one static HTML page.
    // No Router call, no key, no lab binary: it can be run by anyone who has the evidence file.
    const evidenceFile = argOf(args, "evidence");
    let input;
    if (evidenceFile !== undefined) {
      input = reportInputFromEvidence(readJson(path.resolve(evidenceFile), 4 * 1024 * 1024));
      if (input === undefined) {
        process.stderr.write("requester: --evidence is not an evidence file written by the demo launcher\n");
        process.exit(1);
      }
    } else {
      const mandate = loadMandate(home);
      if (mandate === undefined) {
        process.stderr.write("requester: no valid mandate in this home\n");
        process.exit(1);
      }
      const lines = readLedger(path.join(home, "ledger.jsonl"));
      const summary = summarize(lines);
      // The parties' public addresses, when the operator of this run states them in the environment. A report made
      // from an evidence file takes nothing from the environment: it is the same bytes wherever it is made.
      input = { ...reportInputFromHome(home, mandate, lines, { consumed: summary.consumed, calls: summary.calls, verifiedCalls: summary.verifiedOrderIds.size }), parties: partiesFromEnv(env) };
    }
    const target = path.resolve(need(args, "out"));
    writeFileSync(target, renderReport(input), { mode: 0o644 });
    out({ written: argOf(args, "out") });
    return;
  }

  if (command === "plan-call" || command === "verify" || command === "serve-task") {
    const lab = labFromEnv(env);
    if (!lab.ok) {
      process.stderr.write(`requester: ${lab.reason}\n`);
      process.exit(1);
    }
    const router = await routerFromEnv(env);
    if (!router.ok) {
      process.stderr.write(`requester: ${router.reason}\n`);
      process.exit(1);
    }
    // `--witness`: the session runs on SubEtha's witness gateway (witness design 6.1) instead of the local hand-off.
    // The execution request is signed with the same funding key as the purchase, read at signing time only.
    let transportDep: { transport?: RequesterTransport } = {};
    if (args.includes("--witness")) {
      const signText = router.router.signPersonal?.bind(router.router) ?? ((text: string) => signPersonalWithKey(env["SUBETHA_PAYER_PRIVATE_KEY"], text));
      const witness = witnessTransportFromEnv(env, home, signText);
      if (!witness.ok) {
        process.stderr.write(`requester: ${witness.reason}\n`);
        process.exit(1);
      }
      transportDep = { transport: witness.transport };
    }
    if (command === "serve-task") {
      // Agent mode: answer the worker's requests for paid calls until it returns its answer, then decide the task.
      const trust = (argOf(args, "trust") ?? "mozilla") as Trust;
      if (trust !== "mozilla" && trust !== "lab-fixture-ca") {
        process.stderr.write("requester: --trust must be mozilla or lab-fixture-ca\n");
        process.exit(2);
      }
      const idle = Number(argOf(args, "idle-seconds") ?? "180");
      const result = await serveTask(
        { router: router.router, lab: lab.lab, ...transportDep, log, onEvent: (event) => log(`requester: event ${JSON.stringify(event)}`) },
        { home, handoffDir, trust, idleTimeoutMs: (Number.isFinite(idle) && idle > 0 ? idle : 180) * 1000 },
      );
      out(result.ok ? { ended: result.ended, verdict: result.verdict, file: result.verdictFile } : result);
      if (!result.ok) process.exit(1);
      return;
    }
    if (command === "plan-call") {
      const mandate = loadMandate(home);
      const target = argOf(args, "api") === undefined ? (mandate === undefined ? undefined : { method: mandate.allow[0]!.method, host: mandate.allow[0]!.host, path: mandate.allow[0]!.path }) : targetOf(need(args, "api"));
      if (target === undefined) {
        process.stderr.write("requester: no valid mandate in this home\n");
        process.exit(1);
      }
      const trust = (argOf(args, "trust") ?? "mozilla") as Trust;
      if (trust !== "mozilla" && trust !== "lab-fixture-ca") {
        process.stderr.write("requester: --trust must be mozilla or lab-fixture-ca\n");
        process.exit(2);
      }
      const result = await planCall({ router: router.router, lab: lab.lab, ...transportDep, log }, { home, handoffDir, target, trust });
      // The console shows no bearer, no ownerKey and no key: only identifiers, amounts and deadlines.
      out(result.ok ? { handedOver: true, callNumber: result.callNumber, paymentId: result.paymentId, handoff: result.handoffCallDir, amounts: result.call.amounts, tls: result.call.tls, deadlines: result.call.deadlines } : result);
      if (!result.ok) process.exit(1);
      return;
    }
    const callNumber = Number(need(args, "call"));
    const result = await verifyCall({ router: router.router, lab: lab.lab, ...transportDep, log }, { home, handoffDir, callNumber });
    out(result.ok ? { verdict: result.verdict, file: result.verdictFile, ...(result.recorded === "earlier" ? { alreadyRecorded: true } : {}) } : result);
    if (!result.ok || !result.verdict.verified) process.exit(1);
    return;
  }

  process.stderr.write("usage: requester <mandate|task|plan-call|verify|ledger|report|agent-task|serve-task|verify-task|task-report> [--home DIR] [--handoff DIR] …\n");
  process.exit(2);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Error text can carry URLs or key material from dependencies: print a fixed line only.
    process.stderr.write(`requester: failed (${error instanceof Error ? error.name : "error"})\n`);
    process.exit(1);
  });
}

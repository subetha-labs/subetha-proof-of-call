/**
 * Requester agent (A) command line.
 *
 *   mandate    create the terms of the hire (allowed API, caps, expiry) in A's private home
 *   task       write the task envelope for the worker into the hand-off directory
 *   plan-call  quote, check the mandate, pay the Router and hand one API call to the worker
 *   verify     attest, read the Router's verdict, decrypt locally and decide
 *   ledger     print the budget summary
 *   report     write a human-readable HTML report (from this home, or from an evidence file with --evidence)
 *   publish    write the public record of one call (the worker's signed claim and the public part of the verdict)
 *
 * `mandate --worker-ens <name>` hires the worker by ENS name: the name is resolved (address, agent records) before the
 * mandate is written, and the hire is refused when it does not resolve (specs/ens-identity.md).
 *
 * Secrets come from the environment only and are never printed (see router.ts for the variable names).
 */
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { MANDATE_VERSION, parseMandate, TASK_VERSION, type Trust } from "../../../packages/protocol/src/index.js";
import { privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { labFromEnv } from "../../../packages/runtime/src/lab.js";
import { ENS_CHAINS, resolveWorker, viemEnsClient, type EnsChainId } from "../../../packages/identity/src/ens.js";
import { appendLedger, readLedger, summarize } from "./ledger.js";
import { loadMandate, planCall } from "./plan-call.js";
import { publishRecord } from "./public-record.js";
import { renderReport, reportInputFromEvidence, reportInputFromHome } from "./report.js";
import { routerFromEnv } from "./router.js";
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
    const target = targetOf(need(args, "api"));
    // Hiring by ENS name: resolve first. A name that does not resolve, or has no agent records, is refused here,
    // before the mandate exists and so before anything can be paid.
    const workerEns = argOf(args, "worker-ens");
    let workerIdentity;
    if (workerEns !== undefined) {
      const chainName = argOf(args, "ens-chain") ?? "sepolia";
      if (chainName !== "sepolia" && chainName !== "mainnet") {
        process.stderr.write("requester: --ens-chain must be sepolia or mainnet\n");
        process.exit(2);
      }
      const chainId: EnsChainId = ENS_CHAINS[chainName];
      const resolved = await resolveWorker(viemEnsClient(chainId, { ...(env["ENS_RPC_URL"] === undefined ? {} : { rpcUrl: env["ENS_RPC_URL"] }), ...(env["ENS_UNIVERSAL_RESOLVER"] === undefined ? {} : { universalResolverAddress: env["ENS_UNIVERSAL_RESOLVER"] }) }), workerEns, chainId);
      if (!resolved.ok) {
        out({ created: false, refused: resolved.reason, ...(resolved.ensName === undefined ? {} : { ensName: resolved.ensName }) });
        process.exit(1);
      }
      workerIdentity = { ...resolved.worker, resolvedAtMs: Date.now() };
    }
    const now = Date.now();
    const workerLabel = argOf(args, "worker") ?? (workerIdentity !== undefined && /^[A-Za-z0-9._-]{1,64}$/.test(workerIdentity.ensName) ? workerIdentity.ensName : workerIdentity !== undefined ? "ens-worker" : need(args, "worker"));
    const doc = {
      version: MANDATE_VERSION,
      taskId: need(args, "task"),
      worker: workerLabel,
      ...(workerIdentity === undefined ? {} : { workerIdentity }),
      profileId: need(args, "profile"),
      inbound: { network: need(args, "inbound-network"), asset: need(args, "inbound-asset") },
      allow: [{ method: target.method, host: target.host, path: target.path, upstream: { protocol: "x402", network: need(args, "upstream-network"), asset: need(args, "upstream-asset"), payTo: need(args, "upstream-pay-to"), maxAmount: need(args, "upstream-max") } }],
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
    out({ created: true, taskId: parsed.value.taskId, ...(parsed.value.workerIdentity === undefined ? {} : { worker: { ensName: parsed.value.workerIdentity.ensName, address: parsed.value.workerIdentity.address, agentContext: parsed.value.workerIdentity.agentContext, endpoints: parsed.value.workerIdentity.endpoints, resolvedAtBlock: parsed.value.workerIdentity.resolvedAtBlock } }), allow: parsed.value.allow.map((entry) => `${entry.method} https://${entry.host}${entry.path}`), perCallMaxTotal: parsed.value.perCallMaxTotal, totalMax: parsed.value.totalMax, maxCalls: parsed.value.maxCalls, expiresAt: new Date(parsed.value.expiresAtMs).toISOString() });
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
      input = reportInputFromHome(home, mandate, lines, { consumed: summary.consumed, calls: summary.calls, verifiedCalls: summary.verifiedOrderIds.size });
    }
    const target = path.resolve(need(args, "out"));
    writeFileSync(target, renderReport(input), { mode: 0o644 });
    out({ written: argOf(args, "out") });
    return;
  }

  if (command === "publish") {
    // Writes `<out>/<taskId>/call-<n>.json` and updates `<out>/index.json`. No Router call, no key, no lab binary.
    const result = publishRecord({ home, handoffDir, callNumber: Number(need(args, "call")), outDir: path.resolve(need(args, "out")) });
    out(result.ok ? { published: result.recordPath, index: "index.json", records: result.records } : result);
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === "plan-call" || command === "verify") {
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
      const result = await planCall({ router: router.router, lab: lab.lab, log }, { home, handoffDir, target, trust });
      // The console shows no bearer, no ownerKey and no key: only identifiers, amounts and deadlines.
      out(result.ok ? { handedOver: true, callNumber: result.callNumber, paymentId: result.paymentId, handoff: result.handoffCallDir, amounts: result.call.amounts, tls: result.call.tls, deadlines: result.call.deadlines } : result);
      if (!result.ok) process.exit(1);
      return;
    }
    const callNumber = Number(need(args, "call"));
    const result = await verifyCall({ router: router.router, lab: lab.lab, log }, { home, handoffDir, callNumber });
    out(result.ok ? { verdict: result.verdict, file: result.verdictFile, ...(result.recorded === "earlier" ? { alreadyRecorded: true } : {}) } : result);
    if (!result.ok || !result.verdict.verified) process.exit(1);
    return;
  }

  process.stderr.write("usage: requester <mandate|task|plan-call|verify|ledger|report|publish> [--home DIR] [--handoff DIR] …\n");
  process.exit(2);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Error text can carry URLs or key material from dependencies: print a fixed line only.
    process.stderr.write(`requester: failed (${error instanceof Error ? error.name : "error"})\n`);
    process.exit(1);
  });
}

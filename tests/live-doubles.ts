/**
 * The live service's steps with the repository's test doubles behind them: the real `planCall`, `work`,
 * `verifyCall`, ledger and report code, in process, against the fake Router and the fake lab binary of `fakes.ts`.
 * The outputs have the shapes the command-line tools print (including the local paths they print, so the tests can
 * check that the service never forwards them).
 */
import { writeFileSync } from "node:fs";
import path from "node:path";

import { appendLedger, readLedger, summarize } from "../agents/requester/src/ledger.js";
import { loadMandate, planCall } from "../agents/requester/src/plan-call.js";
import { renderReport, reportInputFromHome } from "../agents/requester/src/report.js";
import type { RouterPort } from "../agents/requester/src/router.js";
import { verifyCall } from "../agents/requester/src/verify.js";
import { work } from "../agents/worker/src/work.js";
import { MANDATE_VERSION, parseMandate, TASK_VERSION } from "../packages/protocol/src/index.js";
import { privateDir, writePrivateJson } from "../packages/runtime/src/fsutil.js";
import { ROUTER_DEFAULT_PACING } from "../demo/preflight-live.js";
import type { LiveConfig } from "../live/src/config.js";
import type { Steps } from "../live/src/steps.js";
import { fakeLab, fakeRouter, sessionRecorded, type FakeLab, type FakeRouter } from "./fakes.js";

export interface Clock {
  ms: number;
}

export interface Doubles {
  readonly steps: Steps;
  readonly router: FakeRouter;
  readonly lab: FakeLab;
  /** How many times the Router port given to an `offline` plan-call was used (must stay 0). */
  readonly offline: { calls: number };
  /** Calls in order (`mandate`, `plan`, …) and the highest number of steps that ran at the same time. */
  readonly trace: { names: string[]; active: number; maxActive: number };
}

/** A Router port that counts any use and fails: what a requester with no credentials and no reachable Router has. */
function deadRouter(counter: { calls: number }): RouterPort {
  const hit = (): never => {
    counter.calls += 1;
    throw new Error("offline");
  };
  return { privateQuote: async () => hit(), privatePurchase: async () => hit(), privateAttest: async () => hit(), privateRecord: async () => hit(), status: async () => hit(), signInbound: async () => hit(), envelopeBytes: () => hit() };
}

export function doubles(clock: Clock): Doubles {
  const now = (): number => clock.ms;
  const router = fakeRouter(now);
  const lab = fakeLab();
  const offline = { calls: 0 };
  const trace = { names: [] as string[], active: 0, maxActive: 0 };
  const paymentIds = new Map<string, string>();
  const traced = async <T>(name: string, action: () => Promise<T>): Promise<T> => {
    trace.names.push(name);
    trace.active += 1;
    trace.maxActive = Math.max(trace.maxActive, trace.active);
    try {
      // Yield once so overlapping runs would be seen.
      await new Promise((resolve) => setImmediate(resolve));
      return await action();
    } finally {
      trace.active -= 1;
    }
  };

  const steps: Steps = {
    mandate: (dirs, input) =>
      traced("mandate", async () => {
        const parsed = parseMandate({
          version: MANDATE_VERSION,
          taskId: input.taskId,
          worker: "agent-b",
          profileId: input.profileId,
          inbound: { network: input.network, asset: input.asset },
          allow: [{ method: input.api.method, host: input.api.host, path: input.api.path, upstream: { protocol: "x402", network: input.network, asset: input.asset, payTo: input.upstreamPayTo, maxAmount: input.upstreamMax } }],
          perCallMaxTotal: input.perCallMax,
          totalMax: input.totalMax,
          maxCalls: input.maxCalls,
          acceptTlsModes: ["proxy"],
          createdAtMs: now(),
          expiresAtMs: now() + input.ttlSeconds * 1000,
        });
        if (!parsed.ok) return { ok: false };
        privateDir(dirs.requesterHome);
        writePrivateJson(path.join(dirs.requesterHome, "mandate.json"), parsed.value);
        appendLedger(path.join(dirs.requesterHome, "ledger.jsonl"), { type: "mandate_created", taskId: parsed.value.taskId }, now);
        return { ok: true, json: { created: true, taskId: parsed.value.taskId } };
      }),
    task: (dirs, instruction) =>
      traced("task", async () => {
        const mandate = loadMandate(dirs.requesterHome)!;
        const api = mandate.allow[0]!;
        privateDir(dirs.handoffDir);
        const file = path.join(dirs.handoffDir, "task.json");
        writePrivateJson(file, { version: TASK_VERSION, taskId: mandate.taskId, instruction, api: { method: api.method, host: api.host, port: 443, path: api.path } });
        return { ok: true, json: { written: file } };
      }),
    planCall: (dirs, _trust, target, options) =>
      traced(options?.offline === true ? "plan-offline" : "plan", async () => {
        const mandate = loadMandate(dirs.requesterHome)!;
        const api = mandate.allow[0]!;
        const result = await planCall(
          { router: options?.offline === true ? deadRouter(offline) : router, lab, now },
          { home: dirs.requesterHome, handoffDir: dirs.handoffDir, target: target ?? { method: api.method, host: api.host, path: api.path }, trust: "lab-fixture-ca" },
        );
        if (!result.ok) return { ok: false, json: result };
        paymentIds.set(dirs.root, result.paymentId);
        return { ok: true, json: { handedOver: true, callNumber: result.callNumber, paymentId: result.paymentId, handoff: result.handoffCallDir, amounts: result.call.amounts, tls: result.call.tls, deadlines: result.call.deadlines } };
      }),
    work: (dirs, call, skipApi) =>
      traced(skipApi ? "work-skip" : "work", async () => {
        const result = await work({ lab, now }, { taskFile: path.join(dirs.handoffDir, "task.json"), handoffCallDir: path.join(dirs.handoffDir, `call-${call}`), workDir: dirs.workerHome, skipApi });
        // What the real Router's Verifier does when the executor's session completes.
        if (result.ok && !skipApi) sessionRecorded(router, paymentIds.get(dirs.root)!);
        return result.ok ? { ok: true, json: { returned: result.resultFile, bundle: result.result.bundleFile ?? null, deliverable: result.result.deliverable } } : { ok: false, json: result };
      }),
    verify: (dirs, call) =>
      traced("verify", async () => {
        const result = await verifyCall({ router, lab, now, sleep: async (ms) => void (clock.ms += ms) }, { home: dirs.requesterHome, handoffDir: dirs.handoffDir, callNumber: call });
        return result.ok ? { ok: result.verdict.verified, json: { verdict: result.verdict, file: result.verdictFile } } : { ok: false, json: result };
      }),
    ledger: (dirs) =>
      traced("ledger", async () => {
        const mandate = loadMandate(dirs.requesterHome);
        const summary = summarize(readLedger(path.join(dirs.requesterHome, "ledger.jsonl")));
        return { ok: true, json: { taskId: mandate?.taskId, consumed: summary.consumed.toString(), totalMax: mandate?.totalMax, calls: summary.calls, maxCalls: mandate?.maxCalls, verifiedCalls: summary.verifiedOrderIds.size } };
      }),
    report: (dirs, outFile) =>
      traced("report", async () => {
        const mandate = loadMandate(dirs.requesterHome)!;
        const lines = readLedger(path.join(dirs.requesterHome, "ledger.jsonl"));
        const summary = summarize(lines);
        writeFileSync(outFile, renderReport(reportInputFromHome(dirs.requesterHome, mandate, lines, { consumed: summary.consumed, calls: summary.calls, verifiedCalls: summary.verifiedOrderIds.size })), { mode: 0o644 });
        return { ok: true, json: { written: outFile } };
      }),
  };
  return { steps, router, lab, offline, trace };
}

export function testConfig(dataDir: string, overrides: Partial<LiveConfig> = {}): LiveConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    publicOrigin: "",
    disabled: false,
    dailyBudget: 600_000n,
    lifetimeBudget: 3_000_000n,
    perIpPerHour: 100,
    perIpPerDay: 1000,
    globalPerHour: 1000,
    maxQueue: 8,
    trustProxy: false,
    retainRuns: 200,
    apis: [
      { key: "eth-snapshot", label: "ETH market snapshot", host: "api.example.com", path: "/v1/price", payTo: "0x9014000000000000000000000000000000006fE1", upstreamMax: "10000", perCallMax: "12000", profileId: "priv-a-x402-get" },
      { key: "hello", label: "Hello", host: "hello.example.net", path: "/hello", payTo: "0x9014000000000000000000000000000000006fE1", upstreamMax: "10000", perCallMax: "12000", profileId: "priv-3p-x402-get" },
    ],
    trust: "lab-fixture-ca",
    pacing: ROUTER_DEFAULT_PACING,
    usageFile: path.join(dataDir, "router-usage.log"),
    ambiguousLimit: 3,
    stepTimeoutMs: 10_000,
    ...overrides,
  };
}

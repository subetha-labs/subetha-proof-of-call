/**
 * Runs one scenario with the repository's own tools and turns what they print into the public record.
 * Only named fields with checked shapes are copied; the tools' raw output (which names local paths) never is.
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { EXPLORER_TX, NETWORK, USDC, type ApiChoice } from "./config.js";
import type { Outcome, PaymentStatus, PublicCheck, PublicResult, PublicStep, RunRecord, Scenario } from "./model.js";
import type { ApiTargetText, RunDirs, StepResult, Steps } from "./steps.js";

export const DEFAULT_ASKED_API: ApiTargetText = { method: "GET", host: "not-allowed.example.com", path: "/v1/anything" };

const TITLES = {
  mandate: "Requester writes the mandate: the one API the worker may be paid for, and the spending caps",
  task: "Requester hands the task to the worker",
  ask: "Worker asks to be paid for a different API; the requester checks the mandate before doing anything else",
  plan: "Requester gets a quote from the Router, checks it against the mandate, pays, and hands one payment credential to the worker",
  work: "Worker calls the API through the Router's zkTLS Verifier and returns the proof bundle with its report",
  skip: "Worker returns a report WITHOUT calling the API (so there is no proof bundle)",
  verify: "Requester asks the Router for its verdict and decrypts the proven response with its own key",
  summary: "Requester closes the books: budget summary and the report page",
} as const;

export function stepsOf(scenario: Scenario): PublicStep[] {
  const keys: readonly (keyof typeof TITLES)[] = scenario === "refused" ? ["mandate", "task", "ask", "summary"] : scenario === "verified" ? ["mandate", "task", "plan", "work", "verify", "summary"] : ["mandate", "task", "plan", "skip", "verify", "summary"];
  return keys.map((key) => ({ key, title: TITLES[key], state: "pending" }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function match(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}
const REASON = /^[a-z0-9_:.-]{1,80}$/i;
const DIGITS = /^[0-9]{1,30}$/;
const TX = /^0x[0-9a-fA-F]{64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PAYMENT_ID = /^[A-Za-z0-9-]{1,64}$/;

/** The worker's report is untrusted text: one line of printable ASCII, capped. */
export function reportLineOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim();
  return line === "" ? undefined : line.slice(0, 400);
}

const ROUTER_CHECKS: readonly (readonly [string, string])[] = [
  ["intentMatches", "The request is the one the requester approved and paid for"],
  ["targetMatches", "Host, port and path are the API named in the mandate"],
  ["requestLineMatches", "The request line is the expected GET of that path"],
  ["status200", "The API answered 200 OK"],
  ["receiptRecorded", "The Router recorded the Provider's payment receipt"],
  ["deliveryProof", "The delivery proof was accepted"],
  ["tlsModeMatches", "The TLS mode is one the mandate accepts"],
];
const REQUESTER_CHECKS: readonly (readonly [string, string])[] = [
  ["verifiedBundleBeforeDecrypt", "The proof bundle was verified before decryption"],
  ["decryptOk", "The requester decrypted the response with its own key"],
];

/** Reasons that mean no session with a proof exists: the session's checks were never made. */
const NO_SESSION = new Set(["no_bundle", "no_result"]);
export const NOT_EVALUATED_NOTE = "not evaluated: no proof bundle";

function checksOf(source: unknown, names: readonly (readonly [string, string])[], evaluated = true): PublicCheck[] {
  const record = isRecord(source) ? source : {};
  // Without a proof bundle these checks were not made: saying "pass" or "fail" would describe a session nobody ran.
  if (!evaluated) return names.map(([, name]) => ({ name, pass: false, evaluated: false, note: NOT_EVALUATED_NOTE }));
  return names.map(([key, name]) => ({ name, pass: record[key] === true }));
}

export interface RunOutcome {
  /**
   * What counts against the service's budget: the requester's ledger figure when it can be read; the whole mandate
   * cap when a payment may have been signed and the ledger cannot be read; 0 only when nothing was reserved.
   */
  readonly spent: bigint;
  /** What is known about the requester's payment (never "none" unless that is established). */
  readonly payment: PaymentStatus;
  /** What happened to the Router's zkTLS session of this run. */
  readonly session: "none" | "closed" | "held";
}

export interface RunnerDeps {
  readonly steps: Steps;
  readonly trust: string;
  readonly now: () => number;
  /** Called after every change of the record. */
  readonly onChange: (record: RunRecord) => void;
  /** Called right before the Router is asked for a quote (the pacing note). */
  readonly onQuote?: () => void;
  /** Called with values of the tools' output that must never be emitted (credentials, keys, order values). */
  readonly sensitive?: (value: string) => void;
  /**
   * Called immediately before the step that may pay. It records (durably) that the paid step begins. An answer
   * other than undefined is a reason code: the run is cancelled there, with nothing signed.
   */
  readonly beforePaidStep?: () => string | undefined;
  /**
   * Given the report page the requester's tool wrote into the run's PRIVATE working directory, checks it and, if it
   * may be shown, publishes it; answers the public path, or undefined when it was withheld.
   */
  readonly publishReport?: (privateFile: string) => string | undefined;
  /**
   * Given the file of the response the requester decrypted (in the run's PRIVATE working directory) and the digest
   * the verdict states for it, publishes the exact bytes if they have that digest, are small and pass the output
   * guard; answers the public path, or undefined.
   */
  readonly publishResponse?: (privateFile: string, sha256: string) => string | undefined;
  /** How often a running step notes that it is still going (default 10 s). */
  readonly progressMs?: number;
}

/** What a long step is doing, for the note that appears while it runs. */
const WORKING: Readonly<Record<string, string>> = {
  plan: "asking the Router for a quote, checking it and paying",
  work: "the worker is calling the API under the Verifier and proving the session",
  skip: "the worker is writing its report",
  verify: "asking the Router for its verdict and decrypting the response",
  summary: "closing the books and writing the report",
};

/** Field names of the tools' JSON whose values are never public. The values are registered with the output guard. */
const SENSITIVE_FIELD = /(token|secret|bearer|owner_?key|private_?key|signature|payment_?header|authorization|order_?(final|value|key))/i;

/**
 * Walks a tool's JSON and reports the strings stored directly under a sensitive-looking field name (or in an array
 * under one). Bounded in depth and count. Objects under such a name are walked but not flagged as a whole, so a
 * public value nested in them is not registered by accident.
 */
export function sensitiveValuesOf(value: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown, depth: number, flagged: boolean): void => {
    if (out.length >= 64 || depth > 6) return;
    if (typeof node === "string") {
      if (flagged && node.length >= 16) out.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node.slice(0, 32)) walk(item, depth + 1, flagged && typeof item === "string");
    } else if (isRecord(node)) {
      for (const [key, child] of Object.entries(node).slice(0, 64)) walk(child, depth + 1, SENSITIVE_FIELD.test(key));
    }
  };
  walk(value, 0, false);
  return out;
}

const HEADLINES: Record<Outcome, string> = {
  refused_before_payment: "Refused before any payment: the API is not the one named in the mandate",
  // What the proof shows, and no more: it does not show who ran the session.
  verified: "Verified: the API named in the mandate was called in a session the Router's Verifier witnessed",
  not_verified: "Not verified: nothing shows that the API was called",
  failed: "The run did not finish",
};

/**
 * Executes the scenario. `record.steps` and `record.result` are filled in place; `onChange` is called on each change.
 * Never throws: an unexpected error ends the run as `failed`.
 */
export async function runScenario(deps: RunnerDeps, record: RunRecord, api: ApiChoice, dirs: RunDirs, reportFile: string): Promise<RunOutcome> {
  const iso = (): string => new Date(deps.now()).toISOString();
  const stepOf = (key: string): PublicStep => record.steps.find((step) => step.key === key)!;
  const begin = (key: string): void => {
    const step = stepOf(key);
    step.state = "running";
    step.startedAt = iso();
    deps.onChange(record);
  };
  const end = (key: string, ok: boolean, note?: string): void => {
    const step = stepOf(key);
    step.state = ok ? "done" : "failed";
    step.endedAt = iso();
    if (note !== undefined) step.note = note;
    deps.onChange(record);
  };
  const skipRest = (): void => {
    for (const step of record.steps) if (step.state === "pending") step.state = "skipped";
  };

  let spent = 0n;
  let session: RunOutcome["session"] = "none";
  let outcome: Outcome = "failed";
  let reason: string | undefined;
  let payment: PaymentStatus = "none";
  /** True once the paid plan-call was started: from then on only the ledger can say that nothing was paid. */
  let planAttempted = false;
  const cap = BigInt(api.perCallMax);
  const extra: { -readonly [K in keyof PublicResult]?: PublicResult[K] } = {};

  const attempt = async (key: string, action: () => Promise<StepResult>): Promise<StepResult> => {
    begin(key);
    // A long step is never silent: while it runs, its note says what it is doing and for how long (wall clock).
    const startedMs = Date.now();
    const working = WORKING[key];
    const ticker =
      working === undefined
        ? undefined
        : setInterval(() => {
            const step = stepOf(key);
            if (step.state !== "running") return;
            step.note = `Still working (${Math.round((Date.now() - startedMs) / 1000)} s): ${working}`;
            deps.onChange(record);
          }, deps.progressMs ?? 10_000);
    ticker?.unref();
    try {
      const result = await action();
      for (const value of sensitiveValuesOf(result.json)) deps.sensitive?.(value);
      return result;
    } catch {
      return { ok: false };
    } finally {
      if (ticker !== undefined) clearInterval(ticker);
      // The progress note is not the step's result: `end` writes that (or leaves none).
      const step = stepOf(key);
      if (step.note?.startsWith("Still working") === true) delete step.note;
    }
  };

  try {
    const target: ApiTargetText = { method: "GET", host: api.host, path: api.path };
    const paidScenario = record.scenario !== "refused";
    const mandate = await attempt("mandate", () =>
      deps.steps.mandate(dirs, { taskId: `live-${record.id}`, profileId: api.profileId, api: target, network: NETWORK, asset: USDC, upstreamPayTo: api.payTo, upstreamMax: api.upstreamMax, perCallMax: api.perCallMax, totalMax: api.perCallMax, maxCalls: 1, ttlSeconds: 600 }),
    );
    end("mandate", mandate.ok, mandate.ok ? `Allowed: GET https://${api.host}${api.path}; at most ${api.perCallMax} (smallest unit) for one call` : "mandate_not_written");
    if (!mandate.ok) throw new Halt("mandate_not_written");

    const task = await attempt("task", () => deps.steps.task(dirs, "Get the reference value from the specified API and report it in one line."));
    end("task", task.ok, task.ok ? undefined : "task_not_written");
    if (!task.ok) throw new Halt("task_not_written");

    if (!paidScenario) {
      const asked = record.askedApi ?? DEFAULT_ASKED_API;
      const plan = await attempt("ask", () => deps.steps.planCall(dirs, deps.trust, asked, { offline: true }));
      const json = isRecord(plan.json) ? plan.json : {};
      const refusal = match(json["reason"], REASON);
      if (!plan.ok && json["signed"] === false && json["stage"] === "policy" && refusal !== undefined) {
        outcome = "refused_before_payment";
        reason = refusal;
        end("ask", true, `Refused: ${refusal}. Nothing was signed and no funds moved.`);
      } else {
        // The refusal step runs without a funding key and without a reachable Router, so it cannot have paid.
        end("ask", false, "the_refusal_did_not_happen_as_expected");
        throw new Halt("refusal_step_failed");
      }
    } else {
      // The last moment a run can be cancelled: after this gate comes the step that may pay. A reason here means
      // the service is stopping (or cannot write down that the step begins); nothing was signed, and nothing will be.
      const halt = deps.beforePaidStep?.();
      if (halt !== undefined) {
        stepOf("plan").state = "skipped";
        throw new Halt(halt);
      }
      deps.onQuote?.();
      planAttempted = true;
      // Until the tool or the ledger says otherwise, a started plan-call may have paid: keep the whole cap counted.
      payment = "unknown";
      spent = cap;
      session = "held";
      const plan = await attempt("plan", () => deps.steps.planCall(dirs, deps.trust));
      const json = isRecord(plan.json) ? plan.json : {};
      if (!plan.ok || json["handedOver"] !== true) {
        const why = match(json["reason"], REASON) ?? "plan_call_failed";
        if (json["signed"] === true) {
          // The payment credential left the requester: the amount counts as spent, as its ledger does.
          payment = "signed";
          end("plan", false, `${why} (after signing: the amount counts as spent)`);
        } else if (json["signed"] === false && typeof json["stage"] === "string") {
          // The tool states that it stopped before signing. The ledger below still decides what stays counted.
          payment = "none";
          session = "none";
          spent = 0n;
          end("plan", false, `${why} (before signing: nothing was paid)`);
        } else {
          // No answer, a cut-off answer, a timeout or a crash: this is NOT evidence that nothing was paid.
          end("plan", false, `${why} (the tool gave no usable answer: whether a payment was signed is decided from the requester's ledger)`);
        }
        throw new Halt(why);
      }
      payment = "signed";
      session = "held";
      const amounts = isRecord(json["amounts"]) ? json["amounts"] : {};
      const total = match(amounts["total"], DIGITS);
      const upstream = match(amounts["upstream"], DIGITS);
      const routerFee = match(amounts["routerFee"], DIGITS);
      spent = BigInt(total ?? api.perCallMax);
      const paymentId = match(json["paymentId"], PAYMENT_ID);
      if (paymentId !== undefined) extra.paymentId = paymentId;
      if (total !== undefined && upstream !== undefined && routerFee !== undefined) extra.amounts = { total, upstream, routerFee, asset: USDC, network: NETWORK };
      const tls = isRecord(json["tls"]) ? match(json["tls"]["mode"], /^(proxy|mpc)$/) : undefined;
      if (tls !== undefined) extra.tlsMode = tls;
      end("plan", true, total === undefined ? undefined : `The Router accepted the requester's payment of ${total} (smallest unit); one credential handed to the worker`);

      const skip = record.scenario === "skipped-api";
      const workKey = skip ? "skip" : "work";
      const worked = await attempt(workKey, () => deps.steps.work(dirs, 1, skip));
      const workJson = isRecord(worked.json) ? worked.json : {};
      const deliverable = isRecord(workJson["deliverable"]) ? workJson["deliverable"] : {};
      const line = reportLineOf(deliverable["text"]);
      if (line !== undefined) extra.workerReport = line;
      end(workKey, worked.ok, worked.ok ? (skip ? "The worker returned a report and no proof bundle" : "The worker returned a proof bundle and its report") : match(workJson["reason"], REASON) ?? "worker_failed");
      // A failed worker is not the end: the requester still decides, and decides "not verified".

      const verified = await attempt("verify", () => deps.steps.verify(dirs, 1));
      const verdict = isRecord(verified.json) && isRecord(verified.json["verdict"]) ? verified.json["verdict"] : undefined;
      if (verdict === undefined) {
        end("verify", false, isRecord(verified.json) ? match(verified.json["reason"], REASON) ?? "verify_failed" : "verify_failed");
        throw new Halt("verify_failed");
      }
      const router = isRecord(verdict["router"]) ? verdict["router"] : {};
      const local = isRecord(verdict["local"]) ? verdict["local"] : {};
      const isVerified = verdict["verified"] === true;
      outcome = isVerified ? "verified" : "not_verified";
      if (!isVerified) reason = match(verdict["unverifiedReason"], REASON) ?? "not_verified";
      if (isVerified) session = "closed";
      const sessionEvaluated = isVerified || !NO_SESSION.has(reason ?? "");
      extra.routerChecks = checksOf(router, ROUTER_CHECKS, sessionEvaluated);
      extra.requesterChecks = checksOf(local, REQUESTER_CHECKS, sessionEvaluated);
      const status = match(router["status"], REASON);
      if (status !== undefined) extra.routerStatus = status;
      const mode = match(router["tlsMode"], /^(proxy|mpc)$/);
      if (mode !== undefined) extra.tlsMode = mode;
      const inbound = match(router["inboundTxRef"], TX);
      const outbound = match(router["outboundTxRef"], TX);
      if (inbound !== undefined) {
        extra.inboundTx = inbound;
        extra.inboundTxUrl = `${EXPLORER_TX}${inbound}`;
        payment = "settlement_confirmed";
      }
      if (outbound !== undefined) {
        extra.outboundTx = outbound;
        extra.outboundTxUrl = `${EXPLORER_TX}${outbound}`;
      }
      const sha = match(local["responseSha256"], HEX64);
      if (sha !== undefined) extra.responseSha256 = sha;
      if (typeof local["responseBytes"] === "number" && Number.isSafeInteger(local["responseBytes"])) extra.responseBytes = local["responseBytes"];
      // The proven response body, when this API's content may be shown: the exact bytes the requester decrypted,
      // so that anyone can recompute `responseSha256`.
      if (isVerified && sha !== undefined && api.publishResponse !== false) {
        const published = deps.publishResponse?.(path.join(dirs.requesterHome, "calls", "1", "response.bin"), sha);
        if (published !== undefined) extra.responsePath = published;
      }
      end("verify", true, isVerified ? "verified: true" : `verified: false (${reason ?? "not_verified"})`);
    }
  } catch (error) {
    outcome = "failed";
    reason = error instanceof Halt ? error.reason : "unexpected_error";
    skipRest();
  }

  // The books are closed on every path where a mandate exists, so a paid-but-unfinished run still shows its cost.
  const summary = stepOf("summary");
  if (existsSync(path.join(dirs.requesterHome, "mandate.json"))) {
    summary.state = "pending";
    begin("summary");
    let ok = false;
    let ledgerRead = false;
    try {
      const ledger = await deps.steps.ledger(dirs);
      const json = isRecord(ledger.json) ? ledger.json : {};
      const consumed = match(json["consumed"], DIGITS);
      const totalMax = match(json["totalMax"], DIGITS);
      if (ledger.ok && consumed !== undefined && totalMax !== undefined && typeof json["calls"] === "number" && typeof json["verifiedCalls"] === "number") {
        ledgerRead = true;
        extra.budget = { consumed, totalMax, paidCalls: json["calls"], verifiedCalls: json["verifiedCalls"] };
        // The requester's ledger is the authority on what was spent, whatever the tools printed or did not print.
        // It reserves before signing, so "nothing reserved" proves "nothing signed"; a reservation whose plan-call
        // gave no answer may have been signed.
        const reservedInLedger = BigInt(consumed);
        if (planAttempted) {
          const toolSaysSigned = payment === "signed" || payment === "settlement_confirmed";
          if (reservedInLedger > 0n || !toolSaysSigned) spent = reservedInLedger;
          if (reservedInLedger === 0n && !toolSaysSigned) {
            payment = "none";
            session = "none";
          }
          // Reserved while the tool said "not signed": nothing was paid, and the reservation still counts (payment stays "none").
          // Reserved while the tool gave no answer: payment stays "unknown".
        }
      }
      const report = await deps.steps.report(dirs, reportFile);
      // The tool wrote the page into private storage; only a checked copy becomes public.
      const published = report.ok && existsSync(reportFile) ? deps.publishReport?.(reportFile) : undefined;
      if (published !== undefined) extra.reportPath = published;
      ok = ledger.ok && report.ok;
    } catch {
      ok = false;
    }
    // A paid plan-call was started and the ledger cannot be read: the payment status cannot be established.
    if (planAttempted && !ledgerRead) {
      if (payment === "none") payment = "unknown";
      if (spent < cap) spent = cap;
      if (session === "none") session = "held";
    }
    end("summary", ok, ok ? undefined : "summary_incomplete");
  } else if (planAttempted) {
    payment = payment === "none" ? "unknown" : payment;
    spent = cap;
  }

  record.result = { outcome, headline: HEADLINES[outcome], ...(reason === undefined ? {} : { reason }), paid: payment !== "none", payment, ...extra };
  record.state = "done";
  record.finishedAt = iso();
  deps.onChange(record);
  return { spent, session, payment };
}

class Halt extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** The public record of one live run: everything in it may be shown to anyone. */

export type Scenario = "refused" | "verified" | "skipped-api";
export const SCENARIOS: readonly Scenario[] = ["refused", "verified", "skipped-api"];

export type StepState = "pending" | "running" | "done" | "failed" | "skipped";

export interface PublicStep {
  readonly key: string;
  /** Who acts and what happens, in plain words. */
  readonly title: string;
  state: StepState;
  startedAt?: string;
  endedAt?: string;
  /** One fixed sentence or a reason code; never raw tool output. */
  note?: string;
}

export interface PublicCheck {
  readonly name: string;
  readonly pass: boolean;
  /**
   * `false`: the check could not be made at all, because no session with a proof took place (the worker returned
   * no proof bundle). It is then neither a pass nor a fail, and `pass` (false) must not be read as a failed check.
   */
  readonly evaluated?: boolean;
  /** Why it was not evaluated, in fixed words. */
  readonly note?: string;
}

export type PaymentStatus = "none" | "signed" | "settlement_confirmed" | "unknown";

export type Outcome ="refused_before_payment" | "verified" | "not_verified" | "failed";

export interface PublicResult {
  readonly outcome: Outcome;
  readonly headline: string;
  /** A reason code of the tools (`api_not_allowed`, `no_bundle`, …) or of the service. */
  readonly reason?: string;
  /** False only when it is established that the requester signed no payment in this run (true also when that is unknown). */
  readonly paid: boolean;
  /**
   * What is known about the requester's payment to the Router:
   * `none` = nothing was signed; `signed` = the payment credential left the requester, no settlement transaction is
   * recorded here; `settlement_confirmed` = the Router reported the settlement transaction (`inboundTx`);
   * `unknown` = the run broke at a point where the service cannot tell (the amount stays counted against the budget).
   */
  readonly payment: PaymentStatus;
  readonly paymentId?: string;
  readonly amounts?: { readonly total: string; readonly upstream: string; readonly routerFee: string; readonly asset: string; readonly network: string };
  readonly inboundTx?: string;
  readonly outboundTx?: string;
  readonly inboundTxUrl?: string;
  readonly outboundTxUrl?: string;
  readonly tlsMode?: string;
  readonly routerStatus?: string;
  readonly routerChecks?: readonly PublicCheck[];
  readonly requesterChecks?: readonly PublicCheck[];
  /** The worker's one-line report (untrusted text; shown escaped). */
  readonly workerReport?: string;
  readonly responseSha256?: string;
  readonly responseBytes?: number;
  /** Path of the proven response body as the requester decrypted it (the exact bytes `responseSha256` is of). */
  readonly responsePath?: string;
  readonly budget?: { readonly consumed: string; readonly totalMax: string; readonly paidCalls: number; readonly verifiedCalls: number };
  /** Path of this run's HTML report on this service. */
  readonly reportPath?: string;
}

export interface RunRecord {
  readonly id: string;
  readonly scenario: Scenario;
  readonly api: { readonly key: string; readonly method: "GET"; readonly host: string; readonly path: string };
  /** Scenario `refused` only: the API the worker asks for, which the mandate does not name. */
  readonly askedApi?: { readonly method: "GET"; readonly host: string; readonly path: string };
  /** `true` when the visitor named no API and the service's built-in example was asked for. */
  readonly askedApiIsExample?: boolean;
  readonly createdAt: string;
  state: "queued" | "waiting" | "running" | "done";
  /** While `waiting`: why, and until about when (the Router's own limits). */
  wait?: { reason: string; untilAt: string };
  startedAt?: string;
  finishedAt?: string;
  steps: PublicStep[];
  result?: PublicResult;
  /**
   * True when the output guard withheld this run's details: what is shown is a bare projection (fixed texts, step
   * states, the payment status), not the run's own record.
   */
  withheld?: true;
}

/** What every status answer adds about the queue. */
/**
 * What a paid run (or one paid call of an agent task) takes on this host, in words: the figure the service measured
 * itself, or a range when it has measured nothing yet. Never a fixed figure nobody measured here.
 */
export function paidRunTakes(typicalSeconds: number | undefined): string {
  return typicalSeconds === undefined ? "typically 20–90 seconds depending on the host" : `about ${typicalSeconds} seconds on this host (the median of its last few verified runs)`;
}

export interface QueueView {
  readonly position: number;
  readonly etaSeconds: number;
  /** Median duration of the recent verified paid runs this service measured on its host. Absent until one finished. */
  readonly typicalPaidRunSeconds?: number;
}

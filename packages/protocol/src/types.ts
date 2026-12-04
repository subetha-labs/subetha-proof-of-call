/**
 * File formats exchanged between the requester agent (A) and the worker agent (B), and A's own records.
 * See specs/proof-of-call-design.md section 3. Amounts are decimal strings in the asset's smallest unit.
 */

export const MANDATE_VERSION = "subetha-mandate-v1";
export const TASK_VERSION = "subetha-task-v1";
export const HANDOFF_VERSION = "subetha-handoff-v1";
export const WORK_RESULT_VERSION = "subetha-work-result-v1";
export const VERDICT_VERSION = "subetha-verdict-v1";

export type TlsMode = "proxy" | "mpc";
export type Trust = "mozilla" | "lab-fixture-ca";

/** The API a call may target. Port is always 443; method is GET in this slice. */
export interface ApiTarget {
  readonly method: "GET";
  readonly host: string;
  readonly port: 443;
  readonly path: string;
}

/** What A accepts the Router paying upstream for one allowed API (becomes the intent's `outbound`). */
export interface UpstreamTerms {
  readonly protocol: "x402";
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  readonly maxAmount: string;
}

export interface AllowedApi {
  readonly method: "GET";
  readonly host: string;
  readonly path: string;
  readonly upstream: UpstreamTerms;
}

/**
 * Who the worker is, as resolved from its ENS name when the mandate was written (specs/ens-identity.md). Later steps
 * use these stored values and do not resolve again. The records are the name owner's statements (untrusted text).
 */
export interface WorkerIdentity {
  /** Normalized ENS name (ENSIP-15). */
  readonly ensName: string;
  /** The chain the name was resolved on: Sepolia or Ethereum Mainnet. */
  readonly chainId: 11155111 | 1;
  /** The name's address record. The worker signs its results with this address's key. */
  readonly address: string;
  /** ENSIP-26 `agent-context`. */
  readonly agentContext: string;
  /** ENSIP-26 `agent-endpoint[<protocol>]`. `web` is required: the worker publishes its records under it. */
  readonly endpoints: { readonly web: string; readonly a2a?: string; readonly mcp?: string };
  /** Block number of the read (decimal string). */
  readonly resolvedAtBlock: string;
  readonly resolvedAtMs: number;
}

/** A's private terms of the hire. Never given to B. */
export interface Mandate {
  readonly version: typeof MANDATE_VERSION;
  readonly taskId: string;
  readonly worker: string;
  /** Present when the worker was hired by ENS name. */
  readonly workerIdentity?: WorkerIdentity;
  readonly profileId: string;
  readonly inbound: { readonly network: string; readonly asset: string };
  readonly allow: readonly AllowedApi[];
  readonly perCallMaxTotal: string;
  readonly totalMax: string;
  readonly maxCalls: number;
  readonly acceptTlsModes: readonly TlsMode[];
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

/** A -> B: what the task is and which API it must use. */
export interface TaskEnvelope {
  readonly version: typeof TASK_VERSION;
  readonly taskId: string;
  readonly instruction: string;
  readonly api: ApiTarget;
}

/** A -> B, per call. `finalOrderFile` names a 0600 file in the same directory that carries the bearer payment header. */
export interface HandoffPackage {
  readonly version: typeof HANDOFF_VERSION;
  readonly taskId: string;
  readonly callNumber: number;
  readonly api: ApiTarget;
  readonly tls: { readonly mode: TlsMode; readonly trust: Trust };
  readonly verifier: { readonly address: string };
  readonly finalOrderFile: string;
  readonly deadlines: { readonly credentialExpiresAt: number; readonly sessionBy: number; readonly returnBundleBy: number };
}

/** B -> A. There is deliberately no status field: A's verdict takes no statement from B. */
export interface WorkResult {
  readonly version: typeof WORK_RESULT_VERSION;
  readonly taskId: string;
  readonly callNumber: number;
  readonly bundleFile?: string;
  readonly deliverable: { readonly text: string; readonly responseSha256?: string };
  /**
   * The worker's signature over this result (specs/ens-identity.md section 3.2). `signer` is the worker's own claim;
   * the requester recovers the signer from the signature and never trusts this field.
   */
  readonly identity?: { readonly scheme: "eip191-v1"; readonly signer: string; readonly signature: string };
}

/** The signature check of a worker hired by ENS name. */
export interface WorkerCheck {
  readonly ensName: string;
  readonly address: string;
  /** True only when a signature was present and its recovered signer equals `address`. */
  readonly signatureValid: boolean;
  /** The recovered signer, when a signature was present and well-formed. */
  readonly signer?: string;
}

export interface RouterChecks {
  readonly status: string;
  readonly terminalReason?: string;
  readonly intentMatches: boolean;
  readonly targetMatches: boolean;
  readonly requestLineMatches: boolean;
  readonly status200: boolean;
  /**
   * The Router recorded the digest of the Provider's receipt header for this purchase (`private.outbound.receiptSha256`,
   * 64 hex). The Router's status exposes that digest, not the header's name or value.
   */
  readonly receiptRecorded: boolean;
  readonly deliveryProof: boolean;
  readonly tlsMode: TlsMode | "unknown";
  readonly tlsModeMatches: boolean;
  /** Informational: the settlement references the Router reports for the two legs (not checked for finality). */
  readonly inboundTxRef?: string;
  readonly outboundTxRef?: string;
}

export interface LocalChecks {
  readonly decryptOk: boolean;
  readonly verifiedBundleBeforeDecrypt: boolean;
  readonly responseSha256?: string;
  readonly responseBytes?: number;
}

export interface Amounts {
  readonly upstream: string;
  readonly routerFee: string;
  readonly workerReward: "0";
  readonly asset: string;
  readonly network: string;
}

export interface Verdict {
  readonly version: typeof VERDICT_VERSION;
  readonly taskId: string;
  readonly callNumber: number;
  readonly orderId: string;
  readonly paymentId: string;
  readonly verified: boolean;
  /** Present when the mandate names the worker by ENS. */
  readonly worker?: WorkerCheck;
  readonly router?: RouterChecks;
  readonly local?: LocalChecks;
  readonly deliverable: { readonly present: boolean; readonly referencesResponse: boolean };
  readonly amounts: Amounts;
  readonly unverifiedReason: string | null;
  readonly nonClaims: readonly string[];
}

/** What a "verified" verdict does not say (requirements section 7). Printed with every verdict. */
export const NON_CLAIMS: readonly string[] = Object.freeze([
  "the quality or correctness of the deliverable, or of the API's response",
  "that the worker used no other API",
  "who ran the executor",
  "that the deliverable's text was derived from the proven response",
  "that the worker does not collude with an attacker on the Router-to-Provider path (proxy mode)",
  "isolation of the requester's keys from a malicious process of the same user on the same host",
  "that the upstream executed exactly once",
  "that the worker showed the response to no one",
  "the name or content of the Provider's receipt header: the requester checks only that the Router recorded a receipt digest",
  "chain finality",
  "anything to a third party who does not trust the Router",
]);

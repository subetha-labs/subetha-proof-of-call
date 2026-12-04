/**
 * Worker identity: the text a worker signs, and the public record of a call (specs/ens-identity.md).
 * Pure functions with no dependency, so the requester, the worker and the browser page share them.
 */

export const WORKER_SIGNATURE_SCHEME = "eip191-v1";
export const PUBLIC_RECORD_VERSION = "subetha-proof-of-call-record-v1";
export const PUBLIC_INDEX_VERSION = "subetha-proof-of-call-index-v1";

const SHA256 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

export interface WorkerResultClaim {
  readonly taskId: string;
  readonly callNumber: number;
  /** sha256 of the proof bundle bytes, absent when the worker returned no bundle. */
  readonly bundleSha256?: string;
  /** sha256 of the deliverable text (UTF-8). */
  readonly deliverableSha256: string;
  /** sha256 of the API response the worker saw, absent when it has none. */
  readonly responseSha256?: string;
}

/**
 * The exact text a worker signs (EIP-191 `personal_sign`). Returns undefined when a field is not in its form: such a
 * claim is never signed and never verified. The task id and the call number are inside the text, so a signature made
 * for one call says nothing about another.
 */
export function workerResultMessage(claim: WorkerResultClaim): string | undefined {
  if (!ID.test(claim.taskId)) return undefined;
  if (!Number.isSafeInteger(claim.callNumber) || claim.callNumber < 1) return undefined;
  if (!SHA256.test(claim.deliverableSha256)) return undefined;
  if (claim.bundleSha256 !== undefined && !SHA256.test(claim.bundleSha256)) return undefined;
  if (claim.responseSha256 !== undefined && !SHA256.test(claim.responseSha256)) return undefined;
  return [
    "SubEtha Proof of Call - worker result v1",
    `task: ${claim.taskId}`,
    `call: ${claim.callNumber}`,
    `bundle sha256: ${claim.bundleSha256 ?? "none"}`,
    `deliverable sha256: ${claim.deliverableSha256}`,
    `response sha256: ${claim.responseSha256 ?? "none"}`,
  ].join("\n");
}

export function isWorkerSignature(value: unknown): value is { scheme: typeof WORKER_SIGNATURE_SCHEME; signer: string; signature: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === 3 && record["scheme"] === WORKER_SIGNATURE_SCHEME && typeof record["signer"] === "string" && ADDRESS.test(record["signer"]) && typeof record["signature"] === "string" && SIGNATURE.test(record["signature"]);
}

/**
 * The public record of one call: the worker's signed claim and the public part of the requester's verdict. It holds
 * no key, no payment header, no owner key, no intent and no response body. Only `claim` + `workerSignature` are
 * signed (by the worker); `verdict` is the requester's statement as the requester reported it.
 */
export interface PublicRecord {
  readonly version: typeof PUBLIC_RECORD_VERSION;
  readonly worker: { readonly ensName: string; readonly chainId: number };
  readonly api: string;
  readonly claim: WorkerResultClaim;
  readonly deliverableText: string;
  readonly workerSignature: { readonly scheme: typeof WORKER_SIGNATURE_SCHEME; readonly signer: string; readonly signature: string };
  readonly verdict: {
    readonly verified: boolean;
    readonly unverifiedReason: string | null;
    readonly paymentId: string;
    readonly network: string;
    readonly asset: string;
    readonly upstream: string;
    readonly routerFee: string;
    readonly inboundTxRef?: string;
    readonly outboundTxRef?: string;
    readonly responseSha256?: string;
    readonly responseBytes?: number;
    readonly checks: Readonly<Record<string, boolean>>;
  };
}

export interface PublicIndex {
  readonly version: typeof PUBLIC_INDEX_VERSION;
  readonly ensName: string;
  /** Paths of the records, relative to the index. */
  readonly records: readonly string[];
}

/** A record path inside an index: `<taskId>/call-<n>.json`, nothing else (no scheme, no `..`, no query). */
export const RECORD_PATH = /^[A-Za-z0-9._-]{1,64}\/call-[1-9][0-9]{0,5}\.json$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads an index fetched from an endpoint (untrusted). */
export function parsePublicIndex(value: unknown): PublicIndex | undefined {
  if (!isRecord(value) || value["version"] !== PUBLIC_INDEX_VERSION || typeof value["ensName"] !== "string") return undefined;
  const records = value["records"];
  if (!Array.isArray(records) || records.length > 200) return undefined;
  const paths: string[] = [];
  for (const item of records) {
    if (typeof item !== "string" || !RECORD_PATH.test(item) || item.includes("..")) return undefined;
    if (!paths.includes(item)) paths.push(item);
  }
  return { version: PUBLIC_INDEX_VERSION, ensName: value["ensName"], records: paths };
}

/** Reads a record fetched from an endpoint (untrusted). Text fields are length-bounded; unknown keys are dropped. */
export function parsePublicRecord(value: unknown): PublicRecord | undefined {
  if (!isRecord(value) || value["version"] !== PUBLIC_RECORD_VERSION) return undefined;
  const worker = value["worker"];
  const claim = value["claim"];
  const verdict = value["verdict"];
  if (!isRecord(worker) || typeof worker["ensName"] !== "string" || worker["ensName"].length > 255 || typeof worker["chainId"] !== "number") return undefined;
  if (typeof value["api"] !== "string" || value["api"].length > 600) return undefined;
  if (!isRecord(claim) || typeof claim["taskId"] !== "string" || typeof claim["callNumber"] !== "number" || typeof claim["deliverableSha256"] !== "string") return undefined;
  if (claim["bundleSha256"] !== undefined && typeof claim["bundleSha256"] !== "string") return undefined;
  if (claim["responseSha256"] !== undefined && typeof claim["responseSha256"] !== "string") return undefined;
  if (typeof value["deliverableText"] !== "string" || value["deliverableText"].length > 8000) return undefined;
  if (!isWorkerSignature(value["workerSignature"])) return undefined;
  if (!isRecord(verdict) || typeof verdict["verified"] !== "boolean") return undefined;
  const reason = verdict["unverifiedReason"];
  if (reason !== null && (typeof reason !== "string" || reason.length > 200)) return undefined;
  const checksRaw = isRecord(verdict["checks"]) ? verdict["checks"] : {};
  const checks: Record<string, boolean> = {};
  for (const [key, flag] of Object.entries(checksRaw)) {
    if (/^[A-Za-z0-9]{1,40}$/.test(key) && typeof flag === "boolean" && Object.keys(checks).length < 24) checks[key] = flag;
  }
  const str = (key: string, max: number): string => (typeof verdict[key] === "string" && (verdict[key] as string).length <= max ? (verdict[key] as string) : "");
  const tx = (key: string): string | undefined => (typeof verdict[key] === "string" && /^0x[0-9a-f]{64}$/.test(verdict[key] as string) ? (verdict[key] as string) : undefined);
  const inboundTxRef = tx("inboundTxRef");
  const outboundTxRef = tx("outboundTxRef");
  const responseSha256 = typeof verdict["responseSha256"] === "string" && SHA256.test(verdict["responseSha256"]) ? verdict["responseSha256"] : undefined;
  const responseBytes = typeof verdict["responseBytes"] === "number" && Number.isSafeInteger(verdict["responseBytes"]) && verdict["responseBytes"] >= 0 ? verdict["responseBytes"] : undefined;
  return {
    version: PUBLIC_RECORD_VERSION,
    worker: { ensName: worker["ensName"], chainId: worker["chainId"] },
    api: value["api"],
    claim: {
      taskId: claim["taskId"],
      callNumber: claim["callNumber"],
      ...(claim["bundleSha256"] === undefined ? {} : { bundleSha256: claim["bundleSha256"] as string }),
      deliverableSha256: claim["deliverableSha256"],
      ...(claim["responseSha256"] === undefined ? {} : { responseSha256: claim["responseSha256"] as string }),
    },
    deliverableText: value["deliverableText"],
    workerSignature: value["workerSignature"],
    verdict: {
      verified: verdict["verified"],
      unverifiedReason: reason,
      paymentId: str("paymentId", 80),
      network: str("network", 40),
      asset: str("asset", 60),
      upstream: str("upstream", 40),
      routerFee: str("routerFee", 40),
      ...(inboundTxRef === undefined ? {} : { inboundTxRef }),
      ...(outboundTxRef === undefined ? {} : { outboundTxRef }),
      ...(responseSha256 === undefined ? {} : { responseSha256 }),
      ...(responseBytes === undefined ? {} : { responseBytes }),
      checks,
    },
  };
}

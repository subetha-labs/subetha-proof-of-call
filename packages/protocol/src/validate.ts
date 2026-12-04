import {
  HANDOFF_VERSION,
  MANDATE_VERSION,
  TASK_VERSION,
  WORK_RESULT_VERSION,
  type AllowedApi,
  type ApiTarget,
  type HandoffPackage,
  type Mandate,
  type TaskEnvelope,
  type TlsMode,
  type WorkerIdentity,
  type WorkResult,
} from "./types.js";
import { isWorkerSignature } from "./identity.js";

export type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const PATH = /^\/[\x21-\x7e]*$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const DECIMAL = /^(0|[1-9][0-9]{0,29})$/;
const CAIP2 = /^[a-z0-9-]{3,8}:[A-Za-z0-9-]{1,32}$/;
const ID = /^[A-Za-z0-9._-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const LOOPBACK = /^127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}
function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Host is lowercase DNS (no IP literal); path starts with `/`, is visible ASCII without `?` or `#`, at most 256 bytes. */
export function validTarget(host: unknown, path: unknown): boolean {
  // The last label must not be all digits: that excludes IPv4 literals such as 127.0.0.1.
  return typeof host === "string" && HOST.test(host) && !/^[0-9]+$/.test(host.slice(host.lastIndexOf(".") + 1)) && typeof path === "string" && PATH.test(path) && path.length <= 256 && !path.includes("?") && !path.includes("#");
}

function parseApi(value: unknown): Parsed<ApiTarget> {
  if (!isRecord(value) || !exactKeys(value, ["method", "host", "port", "path"])) return fail("api_shape");
  if (value["method"] !== "GET") return fail("api_method");
  if (value["port"] !== 443) return fail("api_port");
  if (!validTarget(value["host"], value["path"])) return fail("api_target");
  return { ok: true, value: { method: "GET", host: value["host"] as string, port: 443, path: value["path"] as string } };
}

function parseAllowed(value: unknown): Parsed<AllowedApi> {
  if (!isRecord(value) || !exactKeys(value, ["method", "host", "path", "upstream"])) return fail("allow_shape");
  if (value["method"] !== "GET") return fail("allow_method");
  if (!validTarget(value["host"], value["path"])) return fail("allow_target");
  const upstream = value["upstream"];
  if (!isRecord(upstream) || !exactKeys(upstream, ["protocol", "network", "asset", "payTo", "maxAmount"])) return fail("upstream_shape");
  if (upstream["protocol"] !== "x402") return fail("upstream_protocol");
  if (typeof upstream["network"] !== "string" || !CAIP2.test(upstream["network"])) return fail("upstream_network");
  if (typeof upstream["asset"] !== "string" || !ADDRESS.test(upstream["asset"])) return fail("upstream_asset");
  if (typeof upstream["payTo"] !== "string" || !ADDRESS.test(upstream["payTo"])) return fail("upstream_pay_to");
  if (typeof upstream["maxAmount"] !== "string" || !DECIMAL.test(upstream["maxAmount"]) || upstream["maxAmount"] === "0") return fail("upstream_max_amount");
  return {
    ok: true,
    value: {
      method: "GET",
      host: value["host"] as string,
      path: value["path"] as string,
      upstream: { protocol: "x402", network: upstream["network"], asset: upstream["asset"], payTo: upstream["payTo"], maxAmount: upstream["maxAmount"] },
    },
  };
}

/** An ENS name as stored: lowercase labels separated by dots, at least two labels, at most 255 bytes. Normalization (ENSIP-15) is done by the resolver code before the name is stored; this only bounds the stored form. */
const ENS_NAME = /^(?=.{3,255}$)[^\s.\u0000-\u001f\u007f]{1,63}(\.[^\s.\u0000-\u001f\u007f]{1,63})+$/u;
const HTTPS_URL_MAX = 300;

/** An `https` URL without credentials, at most 300 characters. */
export function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > HTTPS_URL_MAX) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.hostname.length > 0;
  } catch {
    return false;
  }
}

export function parseWorkerIdentity(value: unknown): Parsed<WorkerIdentity> {
  if (!isRecord(value) || !exactKeys(value, ["ensName", "chainId", "address", "agentContext", "endpoints", "resolvedAtBlock", "resolvedAtMs"])) return fail("worker_identity_shape");
  if (typeof value["ensName"] !== "string" || !ENS_NAME.test(value["ensName"]) || value["ensName"] !== value["ensName"].toLowerCase()) return fail("worker_identity_name");
  if (value["chainId"] !== 11155111 && value["chainId"] !== 1) return fail("worker_identity_chain");
  if (typeof value["address"] !== "string" || !ADDRESS.test(value["address"]) || /^0x0{40}$/.test(value["address"])) return fail("worker_identity_address");
  if (typeof value["agentContext"] !== "string" || value["agentContext"].length === 0 || value["agentContext"].length > 4000) return fail("worker_identity_context");
  const endpoints = value["endpoints"];
  if (!isRecord(endpoints) || !exactKeys(endpoints, ["web"], ["a2a", "mcp"])) return fail("worker_identity_endpoints");
  for (const key of ["web", "a2a", "mcp"] as const) {
    if (endpoints[key] !== undefined && !validEndpoint(endpoints[key])) return fail("worker_identity_endpoint");
  }
  if (typeof value["resolvedAtBlock"] !== "string" || !DECIMAL.test(value["resolvedAtBlock"])) return fail("worker_identity_block");
  if (!isTime(value["resolvedAtMs"])) return fail("worker_identity_time");
  return {
    ok: true,
    value: {
      ensName: value["ensName"],
      chainId: value["chainId"],
      address: value["address"],
      agentContext: value["agentContext"],
      endpoints: { web: endpoints["web"] as string, ...(endpoints["a2a"] === undefined ? {} : { a2a: endpoints["a2a"] as string }), ...(endpoints["mcp"] === undefined ? {} : { mcp: endpoints["mcp"] as string }) },
      resolvedAtBlock: value["resolvedAtBlock"],
      resolvedAtMs: value["resolvedAtMs"],
    },
  };
}

export function parseMandate(value: unknown): Parsed<Mandate> {
  const keys = ["version", "taskId", "worker", "profileId", "inbound", "allow", "perCallMaxTotal", "totalMax", "maxCalls", "acceptTlsModes", "createdAtMs", "expiresAtMs"];
  if (!isRecord(value) || !exactKeys(value, keys, ["workerIdentity"])) return fail("mandate_shape");
  let workerIdentity: WorkerIdentity | undefined;
  if (value["workerIdentity"] !== undefined) {
    const identity = parseWorkerIdentity(value["workerIdentity"]);
    if (!identity.ok) return identity;
    workerIdentity = identity.value;
  }
  if (value["version"] !== MANDATE_VERSION) return fail("mandate_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (typeof value["worker"] !== "string" || !ID.test(value["worker"])) return fail("worker");
  if (typeof value["profileId"] !== "string" || !ID.test(value["profileId"])) return fail("profile_id");
  const inbound = value["inbound"];
  if (!isRecord(inbound) || !exactKeys(inbound, ["network", "asset"])) return fail("inbound_shape");
  if (typeof inbound["network"] !== "string" || !CAIP2.test(inbound["network"])) return fail("inbound_network");
  if (typeof inbound["asset"] !== "string" || !ADDRESS.test(inbound["asset"])) return fail("inbound_asset");
  const allowRaw = value["allow"];
  if (!Array.isArray(allowRaw) || allowRaw.length === 0 || allowRaw.length > 16) return fail("allow_empty_or_too_many");
  const allow: AllowedApi[] = [];
  for (const entry of allowRaw) {
    const parsed = parseAllowed(entry);
    if (!parsed.ok) return parsed;
    if (allow.some((other) => other.host === parsed.value.host && other.path === parsed.value.path)) return fail("allow_duplicate");
    allow.push(parsed.value);
  }
  for (const key of ["perCallMaxTotal", "totalMax"] as const) {
    if (typeof value[key] !== "string" || !DECIMAL.test(value[key]) || value[key] === "0") return fail(key);
  }
  if (BigInt(value["perCallMaxTotal"] as string) > BigInt(value["totalMax"] as string)) return fail("per_call_exceeds_total");
  if (typeof value["maxCalls"] !== "number" || !Number.isSafeInteger(value["maxCalls"]) || value["maxCalls"] < 1 || value["maxCalls"] > 1000) return fail("max_calls");
  const modes = value["acceptTlsModes"];
  if (!Array.isArray(modes) || modes.length === 0 || modes.some((mode) => mode !== "proxy" && mode !== "mpc") || new Set(modes).size !== modes.length) return fail("accept_tls_modes");
  if (!isTime(value["createdAtMs"]) || !isTime(value["expiresAtMs"]) || value["expiresAtMs"] <= value["createdAtMs"]) return fail("mandate_times");
  return {
    ok: true,
    value: {
      version: MANDATE_VERSION,
      taskId: value["taskId"],
      worker: value["worker"],
      ...(workerIdentity === undefined ? {} : { workerIdentity }),
      profileId: value["profileId"],
      inbound: { network: inbound["network"], asset: inbound["asset"] },
      allow,
      perCallMaxTotal: value["perCallMaxTotal"] as string,
      totalMax: value["totalMax"] as string,
      maxCalls: value["maxCalls"],
      acceptTlsModes: modes as TlsMode[],
      createdAtMs: value["createdAtMs"],
      expiresAtMs: value["expiresAtMs"],
    },
  };
}

export function parseTask(value: unknown): Parsed<TaskEnvelope> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "instruction", "api"])) return fail("task_shape");
  if (value["version"] !== TASK_VERSION) return fail("task_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (typeof value["instruction"] !== "string" || value["instruction"].length === 0 || value["instruction"].length > 2000) return fail("instruction");
  const api = parseApi(value["api"]);
  if (!api.ok) return api;
  return { ok: true, value: { version: TASK_VERSION, taskId: value["taskId"], instruction: value["instruction"], api: api.value } };
}

export function parseHandoff(value: unknown): Parsed<HandoffPackage> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "callNumber", "api", "tls", "verifier", "finalOrderFile", "deadlines"])) return fail("handoff_shape");
  if (value["version"] !== HANDOFF_VERSION) return fail("handoff_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (typeof value["callNumber"] !== "number" || !Number.isSafeInteger(value["callNumber"]) || value["callNumber"] < 1) return fail("call_number");
  const api = parseApi(value["api"]);
  if (!api.ok) return api;
  const tls = value["tls"];
  if (!isRecord(tls) || !exactKeys(tls, ["mode", "trust"])) return fail("tls_shape");
  if (tls["mode"] !== "proxy" && tls["mode"] !== "mpc") return fail("tls_mode");
  if (tls["trust"] !== "mozilla" && tls["trust"] !== "lab-fixture-ca") return fail("tls_trust");
  const verifier = value["verifier"];
  if (!isRecord(verifier) || !exactKeys(verifier, ["address"])) return fail("verifier_shape");
  const address = verifier["address"];
  const port = typeof address === "string" ? LOOPBACK.exec(address) : null;
  if (typeof address !== "string" || port === null || Number(port[1]) > 65535) return fail("verifier_not_loopback");
  if (typeof value["finalOrderFile"] !== "string" || !FILE_NAME.test(value["finalOrderFile"])) return fail("final_order_file");
  const deadlines = value["deadlines"];
  if (!isRecord(deadlines) || !exactKeys(deadlines, ["credentialExpiresAt", "sessionBy", "returnBundleBy"])) return fail("deadlines_shape");
  if (!isTime(deadlines["credentialExpiresAt"]) || !isTime(deadlines["sessionBy"]) || !isTime(deadlines["returnBundleBy"])) return fail("deadlines");
  return {
    ok: true,
    value: {
      version: HANDOFF_VERSION,
      taskId: value["taskId"],
      callNumber: value["callNumber"],
      api: api.value,
      tls: { mode: tls["mode"], trust: tls["trust"] },
      verifier: { address },
      finalOrderFile: value["finalOrderFile"],
      deadlines: { credentialExpiresAt: deadlines["credentialExpiresAt"], sessionBy: deadlines["sessionBy"], returnBundleBy: deadlines["returnBundleBy"] },
    },
  };
}

/** B's output is untrusted. Any key outside the format (for example a self-reported status) makes it invalid. */
export function parseWorkResult(value: unknown): Parsed<WorkResult> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "callNumber", "deliverable"], ["bundleFile", "identity"])) return fail("result_shape");
  if (value["identity"] !== undefined && !isWorkerSignature(value["identity"])) return fail("result_identity");
  if (value["version"] !== WORK_RESULT_VERSION) return fail("result_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (typeof value["callNumber"] !== "number" || !Number.isSafeInteger(value["callNumber"]) || value["callNumber"] < 1) return fail("call_number");
  if (value["bundleFile"] !== undefined && (typeof value["bundleFile"] !== "string" || !FILE_NAME.test(value["bundleFile"]))) return fail("bundle_file");
  const deliverable = value["deliverable"];
  if (!isRecord(deliverable) || !exactKeys(deliverable, ["text"], ["responseSha256"])) return fail("deliverable_shape");
  if (typeof deliverable["text"] !== "string" || deliverable["text"].length > 8000) return fail("deliverable_text");
  if (deliverable["responseSha256"] !== undefined && (typeof deliverable["responseSha256"] !== "string" || !SHA256.test(deliverable["responseSha256"]))) return fail("deliverable_sha256");
  return {
    ok: true,
    value: {
      version: WORK_RESULT_VERSION,
      taskId: value["taskId"],
      callNumber: value["callNumber"],
      ...(value["bundleFile"] === undefined ? {} : { bundleFile: value["bundleFile"] as string }),
      deliverable: { text: deliverable["text"], ...(deliverable["responseSha256"] === undefined ? {} : { responseSha256: deliverable["responseSha256"] as string }) },
      ...(value["identity"] === undefined ? {} : { identity: value["identity"] as NonNullable<WorkResult["identity"]> }),
    },
  };
}

export function sameApi(a: ApiTarget, b: ApiTarget): boolean {
  return a.method === b.method && a.host === b.host && a.port === b.port && a.path === b.path;
}

import {
  AGENT_ANSWER_VERSION,
  AGENT_TASK_VERSION,
  CALL_REPLY_VERSION,
  CALL_REQUEST_VERSION,
  type AgentAnswer,
  type AgentApi,
  type AgentTaskEnvelope,
  type AnswerClaim,
  type CallReply,
  type CallRequest,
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
  type WorkResult,
} from "./types.js";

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
  if (!isRecord(value) || !exactKeys(value, ["method", "host", "path", "upstream"], ["profileId"])) return fail("allow_shape");
  if (value["profileId"] !== undefined && (typeof value["profileId"] !== "string" || !ID.test(value["profileId"]))) return fail("allow_profile_id");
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
      ...(value["profileId"] === undefined ? {} : { profileId: value["profileId"] as string }),
    },
  };
}

export function parseMandate(value: unknown): Parsed<Mandate> {
  const keys = ["version", "taskId", "worker", "profileId", "inbound", "allow", "perCallMaxTotal", "totalMax", "maxCalls", "acceptTlsModes", "createdAtMs", "expiresAtMs"];
  if (!isRecord(value) || !exactKeys(value, keys)) return fail("mandate_shape");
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
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "callNumber", "deliverable"], ["bundleFile"])) return fail("result_shape");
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
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Agent mode (specs/agent-mode.md). Everything the worker writes is untrusted and parsed strictly.
// ---------------------------------------------------------------------------------------------------------------

const API_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** Printable text on one or more lines: no control characters other than newline, so no terminal escape sequences. */
function plainText(value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.length > max) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    // Newline is the only control character allowed; U+2028 and U+2029 are line separators too.
    if ((code < 0x20 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

export function parseAgentTask(value: unknown): Parsed<AgentTaskEnvelope> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "instruction", "apis", "maxCalls"])) return fail("agent_task_shape");
  if (value["version"] !== AGENT_TASK_VERSION) return fail("agent_task_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (!plainText(value["instruction"], 2000) || value["instruction"].length === 0) return fail("instruction");
  if (typeof value["maxCalls"] !== "number" || !Number.isSafeInteger(value["maxCalls"]) || value["maxCalls"] < 1 || value["maxCalls"] > 16) return fail("max_calls");
  const raw = value["apis"];
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 16) return fail("apis_empty_or_too_many");
  const apis: AgentApi[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !exactKeys(entry, ["id", "description", "method", "host", "port", "path"])) return fail("agent_api_shape");
    if (typeof entry["id"] !== "string" || !API_ID.test(entry["id"])) return fail("agent_api_id");
    if (!plainText(entry["description"], 300)) return fail("agent_api_description");
    const api = parseApi({ method: entry["method"], host: entry["host"], port: entry["port"], path: entry["path"] });
    if (!api.ok) return api;
    if (apis.some((other) => other.id === entry["id"] || (other.host === api.value.host && other.path === api.value.path))) return fail("agent_api_duplicate");
    apis.push({ id: entry["id"], description: entry["description"], ...api.value });
  }
  return { ok: true, value: { version: AGENT_TASK_VERSION, taskId: value["taskId"], instruction: value["instruction"], apis, maxCalls: value["maxCalls"] } };
}

/** A worker's request to be paid for one call. The target is parsed as a target and nothing more is read from it. */
export function parseCallRequest(value: unknown): Parsed<CallRequest> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "seq", "api"])) return fail("call_request_shape");
  if (value["version"] !== CALL_REQUEST_VERSION) return fail("call_request_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (typeof value["seq"] !== "number" || !Number.isSafeInteger(value["seq"]) || value["seq"] < 1 || value["seq"] > 64) return fail("seq");
  const api = parseApi(value["api"]);
  if (!api.ok) return api;
  return { ok: true, value: { version: CALL_REQUEST_VERSION, taskId: value["taskId"], seq: value["seq"], api: api.value } };
}

export function parseCallReply(value: unknown): Parsed<CallReply> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "seq", "outcome"], ["callNumber", "reason"])) return fail("call_reply_shape");
  if (value["version"] !== CALL_REPLY_VERSION) return fail("call_reply_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (typeof value["seq"] !== "number" || !Number.isSafeInteger(value["seq"]) || value["seq"] < 1) return fail("seq");
  if (value["outcome"] !== "handed_over" && value["outcome"] !== "refused" && value["outcome"] !== "failed") return fail("outcome");
  if (value["callNumber"] !== undefined && (typeof value["callNumber"] !== "number" || !Number.isSafeInteger(value["callNumber"]) || value["callNumber"] < 1)) return fail("call_number");
  if (value["outcome"] === "handed_over" && value["callNumber"] === undefined) return fail("call_number");
  if (value["reason"] !== undefined && (typeof value["reason"] !== "string" || !/^[A-Za-z0-9_:.-]{1,120}$/.test(value["reason"]))) return fail("reason");
  return {
    ok: true,
    value: {
      version: CALL_REPLY_VERSION,
      taskId: value["taskId"],
      seq: value["seq"],
      outcome: value["outcome"],
      ...(value["callNumber"] === undefined ? {} : { callNumber: value["callNumber"] as number }),
      ...(value["reason"] === undefined ? {} : { reason: value["reason"] as string }),
    },
  };
}

/** The worker's answer. Untrusted: bounded sizes, plain text only, at most 12 claims. */
export function parseAgentAnswer(value: unknown): Parsed<AgentAnswer> {
  if (!isRecord(value) || !exactKeys(value, ["version", "taskId", "answer", "claims"])) return fail("answer_shape");
  if (value["version"] !== AGENT_ANSWER_VERSION) return fail("answer_version");
  if (typeof value["taskId"] !== "string" || !ID.test(value["taskId"])) return fail("task_id");
  if (!plainText(value["answer"], 2000)) return fail("answer_text");
  const raw = value["claims"];
  if (!Array.isArray(raw) || raw.length > 12) return fail("claims_too_many");
  const claims: AnswerClaim[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || !exactKeys(entry, ["text", "callNumber", "quote"])) return fail("claim_shape");
    if (!plainText(entry["text"], 400) || entry["text"].length === 0) return fail("claim_text");
    if (typeof entry["callNumber"] !== "number" || !Number.isSafeInteger(entry["callNumber"]) || entry["callNumber"] < 1 || entry["callNumber"] > 1000) return fail("claim_call_number");
    if (!plainText(entry["quote"], 200) || entry["quote"].trim().length === 0 || entry["quote"].includes("\n")) return fail("claim_quote");
    claims.push({ text: entry["text"], callNumber: entry["callNumber"], quote: entry["quote"] });
  }
  return { ok: true, value: { version: AGENT_ANSWER_VERSION, taskId: value["taskId"], answer: value["answer"], claims } };
}

export function sameApi(a: ApiTarget, b: ApiTarget): boolean {
  return a.method === b.method && a.host === b.host && a.port === b.port && a.path === b.path;
}

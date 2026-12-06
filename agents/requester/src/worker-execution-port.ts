import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { randomBytes } from "node:crypto";
import { linkSync, rmSync } from "node:fs";
import path from "node:path";

import {
  EXECUTION_STATEMENT_TEXT_HEADER,
  executionStatementText,
  MAX_EXECUTION_STATEMENT_CHARS,
  grantBody,
  grantViewPath,
  GRANT_PATH,
  HEADER_AUTHORIZATION,
  HEADER_OWNER_KEY,
  HEADER_PRINCIPAL,
  HEX32_PATTERN,
  isChecksumAddress,
  isSignatureHex,
  isWitnessOrigin,
  MAX_BUNDLE_BYTES,
  MAX_SEQ,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_RESPONSE_BYTES,
  parseExecutionStateAnswer,
  parseGrantView,
  parseReserveExecutionOutput,
  parseWorkerExecutionJson,
  parseWorkerToolJson,
  SHA256_HEX_PATTERN,
  WORKER_EXECUTION_STATES,
  WORKER_EXECUTOR_TOOLS,
  WORKER_FAILURE_STAGES,
  type ExecuteCallInput,
  type ExecutionGrant,
  type ExecutionStateOutput,
  type GrantView,
  type ReserveExecutionOutput,
  type WorkerExecutionState,
  type WorkerFailureStage,
} from "../../../packages/protocol/src/index.js";
import { recoverTextSignerSync } from "../../../packages/identity/src/sign.js";
import { fsHooks, privateDir, readJson, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";
import { EXECUTION_RECORD_VERSION, executionFile } from "./transport-local.js";

/**
 * Worker-executor mode, the requester's two outside parties as ports (specs/worker-executor-design.md 3.3, 3.5, 6;
 * specs/worker-executor-tasks.md section 4A, task WR1), and R's own durable record of one call in this mode.
 *
 *  - `WorkerExecutionPort`: the worker's three MCP tools for ONE task. The production adapter over the hire's MCP
 *    clients is task WR3's (`workerExecutionPortOf`); `workerExecutionPortFrom` here is the part that does not depend
 *    on the MCP client: it adds the task id and secret, and reads every answer with the bounded reader first.
 *  - `GrantWitnessAccess`: the witness's description and the two owner routes of the grant path family.
 *    `httpGrantWitnessAccess` is the HTTP client.
 *  - `WorkerExecutionRecord`: the members this mode adds to `calls/<n>/execution.json`, with their own reader and
 *    writer (the committed `readExecution` does not know this transport kind until task WR2 widens it).
 *
 * Nothing here attaches a Verifier session or asks the witness to execute: this file knows the paths
 * `GET /v1/witness`, `POST /v1/verifier-grants` and `GET /v1/verifier-grants/{paymentId}` and no other.
 *
 * Secrets. The task secret is held by the port and appears in tool arguments only. The Router token and the owner key
 * appear in request headers only. No function here logs, and no error or return value carries any of them.
 */

// ---------------------------------------------------------------------------------------------------------------
// The worker's three tools
// ---------------------------------------------------------------------------------------------------------------

/** No usable answer: a transport error, a timeout, an answer over the limit or one that is not exactly a known answer. */
export type WorkerPortFailure = { readonly ok: false; readonly reason: "transport" };

/**
 * The three tools of one task. Contract for every implementation (the MCP adapter of WR3, the doubles):
 *  - never throws: whatever is not exactly a known answer is `{ ok: false, reason: "transport" }` — including the
 *    worker's answer for an unknown task or a wrong secret, which is not one of the three tools' own answers;
 *  - `reserve` uses a NEW connection for its exchange (design 2, the network pre-check times it);
 *  - nothing is retried inside the port: the transport alone decides what may be sent again.
 */
export interface WorkerExecutionPort {
  reserve(seq: number): Promise<ReserveExecutionOutput | WorkerPortFailure>;
  execute(input: Omit<ExecuteCallInput, "taskId" | "taskSecret">): Promise<ExecutionStateOutput | WorkerPortFailure>;
  state(seq: number): Promise<ExecutionStateOutput | WorkerPortFailure>;
}

const PORT_FAILURE: WorkerPortFailure = Object.freeze({ ok: false, reason: "transport" });

/**
 * The answer of `reserve_execution` from its raw JSON text (or bytes). Rule (tasks section 10, "From WP1"): the
 * bounded reader first — `parseWorkerToolJson`, 256 KiB, duplicate keys refused — then the object parser. Anything
 * else is a port failure. Never throws.
 */
export function readReserveAnswer(raw: unknown): ReserveExecutionOutput | WorkerPortFailure {
  const json = parseWorkerToolJson(raw);
  if (!json.ok) return PORT_FAILURE;
  const parsed = parseReserveExecutionOutput(json.value);
  return parsed.ok ? parsed.value : PORT_FAILURE;
}

/**
 * What a port hands on in place of a statement that was PRESENT in a `bundle_ready` answer and is not a statement by
 * shape. Nothing of it is the worker's: three empty strings, which no reader takes for a statement
 * (`parseExecutionStateAnswer` and `statementEvidenceOf` both refuse it). The transport reads every port answer
 * again, and this is how it still finds "present and malformed" rather than "absent".
 */
export const UNREADABLE_STATEMENT: { readonly text: string; readonly signer: string; readonly signature: string } = Object.freeze({ text: "", signer: "", signature: "" });

/**
 * The answer of `execute_call` or `execution_state` from its raw JSON text (or bytes): `parseWorkerExecutionJson`
 * (512 KiB, duplicate keys refused), then `parseExecutionStateAnswer` — the requester's reading, under which a
 * `bundle_ready` answer with a valid bundle is an answer whether or not its statement is one (design 10: such a call
 * is verified and not attributed). A missing statement stays missing; a malformed one becomes
 * `UNREADABLE_STATEMENT`. Anything else is a port failure: a body over the limit, not UTF-8, not JSON, beyond the
 * JSON bounds or with a duplicated key ANYWHERE (inside the statement too — the body as a whole is then not one
 * unambiguous document), and every answer the reader refuses. Never throws.
 *
 * AN EXCEPTION TO "the bundle does not wait for the statement", accepted in review and deliberate. The rules on the
 * document as a whole — its size (512 KiB), a key twice at any depth, the nesting depth, a forbidden key
 * (`__proto__`, `constructor`, `prototype`) — refuse the whole answer even when the defect sits INSIDE the statement
 * and the bundle beside it is valid: these readers do not know the answer's structure, and a body that is not one
 * bounded, unambiguous document has no member that can be trusted to be the bundle. Verification is independent of
 * the statement from the point where a bounded, unambiguous answer has yielded an accepted bundle, not before. Such
 * a call ends without a bundle (paid, not verified), exactly as an answer that is not JSON does.
 */
export function readExecutionAnswer(raw: unknown): ExecutionStateOutput | WorkerPortFailure {
  const json = parseWorkerExecutionJson(raw);
  if (!json.ok) return PORT_FAILURE;
  const parsed = parseExecutionStateAnswer(json.value);
  if (!parsed.ok) return PORT_FAILURE;
  return parsed.statementDefect === "statement_malformed" && parsed.value.ok ? { ...parsed.value, statement: UNREADABLE_STATEMENT } : parsed.value;
}

/** One tool call of the worker's MCP server, answered with the RAW text of its result (never a parsed value). */
export type WorkerToolCall = (tool: (typeof WORKER_EXECUTOR_TOOLS)[keyof typeof WORKER_EXECUTOR_TOOLS], args: Readonly<Record<string, unknown>>) => Promise<string | Uint8Array>;

/**
 * The port of one task over a raw tool caller. The task id and the task secret are added here and nowhere else; a
 * caller that throws, or an answer the readers refuse, is a port failure. Which client carries which tool (the 512 KiB
 * limit of the two bundle-returning tools, the new connection of `reserve_execution`) is the caller's — WR3's adapter.
 */
export function workerExecutionPortFrom(call: WorkerToolCall, task: { readonly taskId: string; readonly taskSecret: string }): WorkerExecutionPort {
  const ask = async <T>(tool: Parameters<WorkerToolCall>[0], args: Readonly<Record<string, unknown>>, read: (raw: unknown) => T | WorkerPortFailure): Promise<T | WorkerPortFailure> => {
    let raw: unknown;
    try {
      raw = await call(tool, { taskId: task.taskId, taskSecret: task.taskSecret, ...args });
    } catch {
      return PORT_FAILURE;
    }
    return read(raw);
  };
  return {
    reserve: (seq) => ask(WORKER_EXECUTOR_TOOLS.reserve, { seq }, readReserveAnswer),
    execute: (input) => ask(WORKER_EXECUTOR_TOOLS.execute, { seq: input.seq, reservationId: input.reservationId, grant: input.grant, finalOrderB64: input.finalOrderB64, target: input.target, deadlines: input.deadlines }, readExecutionAnswer),
    state: (seq) => ask(WORKER_EXECUTOR_TOOLS.state, { seq }, readExecutionAnswer),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The witness: description, registration, grant view
// ---------------------------------------------------------------------------------------------------------------

/**
 * What the transport needs of the witness. Contract:
 *  - `describe()` resolves with the parsed JSON of a `200` answer of `GET /v1/witness`, read on a NEW connection, and
 *    rejects for anything else;
 *  - `register` and `view` resolve with the HTTP status and the RAW body (a string or bytes, at most 16 KiB — never a
 *    parsed value: the transport reads it with `parseGrantJson`, which is what refuses a duplicated key), and reject
 *    when no complete answer arrived. A body that is not a string or bytes is treated as no answer;
 *  - `register` sends exactly `grantBody(grant)` with `content-type: application/json`; nothing is retried inside.
 */
export interface GrantWitnessAccess {
  readonly origin: string;
  describe(): Promise<unknown>;
  register(grant: ExecutionGrant, ownerKey: string): Promise<{ status: number; body: unknown }>;
  view(paymentId: string, ownerKey: string): Promise<{ status: number; body: unknown }>;
}

export interface HttpGrantWitnessOptions {
  /** The witness origin: the only host anything is sent to. */
  readonly origin: string;
  /** The Router principal and token, the owner's credentials of design 3.3. */
  readonly access: { readonly principalId: string; readonly token: string };
  /** Default: `https.request`, or `http.request` for an `http://` loopback origin. */
  readonly request?: typeof httpsRequest;
  /** One bounded wait per exchange; default 10 s. */
  readonly timeoutMs?: number;
}

/** The description is public and larger than a grant answer (catalogue, limits, disclosures). */
const MAX_DESCRIPTION_BYTES = 256 * 1024;
const DEFAULT_WITNESS_TIMEOUT_MS = 10_000;

/**
 * The HTTP client of the three routes. Each call is one request on a new connection (`agent: false`), HTTP/1.1, no
 * redirect followed (a `3xx` is an answer with that status, which no caller accepts), one bounded wait, the response
 * head at most 8 KiB and the body at most its limit — more, an interim response or a transport error rejects with a
 * fixed word. No error carries a header value.
 */
export function httpGrantWitnessAccess(options: HttpGrantWitnessOptions): GrantWitnessAccess {
  if (!isWitnessOrigin(options.origin)) throw new Error("witness origin must be a serialized https origin (or http on loopback)");
  const send = options.request ?? (options.origin.startsWith("http://") ? (httpRequest as unknown as typeof httpsRequest) : httpsRequest);
  const exchange = (method: "GET" | "POST", target: string, headers: Record<string, string>, body: string | undefined, maxBytes: number): Promise<{ status: number; body: Buffer }> =>
    new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (error: Error | undefined, value?: { status: number; body: Buffer }): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (error !== undefined || value === undefined) reject(error ?? new Error("witness_unreachable"));
        else resolve(value);
      };
      let req: ReturnType<typeof httpsRequest>;
      try {
        const payload = body === undefined ? undefined : Buffer.from(body, "utf8");
        const requestOptions = { method, headers: { ...headers, ...(payload === undefined ? {} : { "content-length": String(payload.length) }) }, agent: false, maxHeaderSize: MAX_SESSION_HEADER_BYTES, ALPNProtocols: ["http/1.1"] } as RequestOptions;
        req = send(new URL(target, options.origin), requestOptions);
        const giveUp = (): void => {
          req.destroy();
          finish(new Error("witness_unreachable"));
        };
        timer = setTimeout(giveUp, options.timeoutMs ?? DEFAULT_WITNESS_TIMEOUT_MS);
        req.on("information", giveUp);
        req.on("upgrade", (_response, socket) => {
          socket.destroy();
          giveUp();
        });
        req.on("error", () => finish(new Error("witness_unreachable")));
        req.on("response", (response) => {
          const declared = response.headers["content-length"];
          if (typeof declared === "string" && (!/^[0-9]{1,7}$/.test(declared) || Number(declared) > maxBytes)) return giveUp();
          const chunks: Buffer[] = [];
          let total = 0;
          response.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) return giveUp();
            chunks.push(chunk);
          });
          response.on("end", () => finish(undefined, { status: response.statusCode ?? 0, body: Buffer.concat(chunks) }));
          response.on("error", giveUp);
          response.on("close", () => finish(new Error("witness_unreachable")));
        });
        req.end(payload);
      } catch {
        finish(new Error("witness_unreachable"));
      }
    });
  const credentials = (ownerKey: string): Record<string, string> => ({ [HEADER_PRINCIPAL]: options.access.principalId, [HEADER_AUTHORIZATION]: `Bearer ${options.access.token}`, [HEADER_OWNER_KEY]: ownerKey });
  return {
    origin: options.origin,
    describe: async () => {
      const answer = await exchange("GET", "/v1/witness", { accept: "application/json" }, undefined, MAX_DESCRIPTION_BYTES);
      if (answer.status !== 200) throw new Error("witness_description_unavailable");
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(answer.body)) as unknown;
      } catch {
        throw new Error("witness_description_unavailable");
      }
    },
    // `grantBody` validates the grant and gives the one byte form the witness accepts; it throws for a malformed grant.
    register: async (grant, ownerKey) => exchange("POST", GRANT_PATH, { ...credentials(ownerKey), "content-type": "application/json" }, grantBody(grant), MAX_SESSION_RESPONSE_BYTES),
    view: async (paymentId, ownerKey) => exchange("GET", grantViewPath(paymentId), credentials(ownerKey), undefined, MAX_SESSION_RESPONSE_BYTES),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// R's record of one call in this mode (`calls/<n>/execution.json`, 0600; design 4, 8.4)
// ---------------------------------------------------------------------------------------------------------------

/** The transport kind this mode's call records carry. */
export const WORKER_EXECUTOR_KIND = "worker-executor";
/** In the call directory: the last grant view of this purchase that parsed strictly (canonical JSON; design 8.3 (b)). */
export const GRANT_VIEW_FILE = "grant-view.json";
/** In the call directory: the bundle bytes the worker returned, exactly (design 8.1). */
export const WORKER_BUNDLE_FILE = "bundle.json";

/**
 * `execution.json` of a worker-executor call: the members `plan-call` writes for every transport, and this mode's.
 * Each of this mode's members is written durably (temp, fsync, rename, fsync of the directory) BEFORE the step it
 * records leaves R. `lastState` of a step:
 *  - `grantRegistration`: `sent` (durable before the request), `registered`, `lapsed`, `claimed`, `unknown` (no usable
 *    answer: only the identical registration is ever sent again), and the two terminal forms `refused:<code>` (the
 *    witness refused) and `not_sent:<reason>` (R stopped before anything was sent; `sentAtMs` is then absent);
 *  - `handover`: `sent` (the latch, durable before the credential leaves R), a worker state once W answered,
 *    `unknown`, and the terminal forms `refused:<code>` (W refused the hand-over: nothing launched), `not_sent:<reason>`
 *    (the credential never left R; `sentAtMs` and `handoverSha256` are then absent) and `failed:<reason>`.
 * The record never holds the final order, the payment credential or the task secret.
 */
export interface WorkerExecutionRecord {
  readonly version: typeof EXECUTION_RECORD_VERSION;
  readonly transport: typeof WORKER_EXECUTOR_KIND;
  readonly witnessOrigin?: string;
  /** Chosen once by `plan-call`; the grant's nonce. */
  readonly idempotencyKey: string;
  readonly slotId?: string;
  readonly recovered?: boolean;
  readonly lastState: string;
  readonly updatedAt: string;
  /** W's reservation for this call's seq, as `reserve_execution` answered it. Never renewed. */
  readonly reservation?: { readonly reservationId: string; readonly expiresAtMs: number; readonly seq: number };
  /** The one grant of this purchase: text 7.5 built from R's own records, the funding key's signature, its digest. */
  readonly grant?: { readonly text: string; readonly signature: string; readonly grantee: string; readonly expiresAtMs: number; readonly sha256: string };
  readonly grantRegistration?: { readonly sentAtMs?: number; readonly lastView?: GrantView; readonly lastState: string };
  readonly handover?: { readonly sentAtMs?: number; readonly handoverSha256?: string; readonly lastState: string };
  /** The last state W answered for the hand-over R sent (never the bundle bytes). */
  readonly workerState?: {
    readonly state: WorkerExecutionState;
    readonly atMs: number;
    /** The stage only, from the frozen set: W's own reason is free text W controls and is never kept. */
    readonly failure?: { readonly stage: WorkerFailureStage };
    /** The digest and size of the bundle bytes R received (R's own hash of them). */
    readonly bundle?: { readonly sha256: string; readonly bytes: number };
  };
  /**
   * W's 7.7 statement for a returned bundle, as evidence R has ALREADY VERIFIED — never W's text, and no value merely
   * because W sent it. It is kept only when the text W sent is, byte for byte, the 7.7 text R builds from its own
   * values (the hire's acceptance digest, task id, seq, payment id, grant digest, outcome `bundle`, the sha256 of the
   * bundle bytes R received), the signer W names is the worker address pinned for the hire, and the signature
   * verifies under that address over R's text. What is stored is then R's own values and that one signature.
   */
  readonly statement?: WorkerStatementEvidence;
  /**
   * No statement is kept for the bundle R received, and why: a fixed code, nothing of what W sent.
   * `statement_missing`: the answer that carried the bundle carried no statement. Every other code: one came and was
   * not kept. Never beside `statement`: the answer whose bundle the transport stores settles both members together
   * (one written, the other removed), and nothing after that answer changes either.
   */
  readonly statementRejected?: StatementRejection;
}

export interface WorkerStatementEvidence {
  /** The pinned worker address (R's value). */
  readonly signer: string;
  /** Verified at intake: recovers the pinned address over R's reconstructed 7.7 text. */
  readonly signature: string;
  /** The hire's acceptance digest (R's value). */
  readonly acceptanceSha256: string;
  /** sha256 of the bundle bytes R received (R's value). */
  readonly bundleSha256: string;
}
export const STATEMENT_REJECTIONS = ["statement_missing", "statement_malformed", "statement_other_call", "statement_acceptance", "statement_digest", "statement_signer", "statement_signature", "statement_unchecked"] as const;
export type StatementRejection = (typeof STATEMENT_REJECTIONS)[number];

/**
 * Turns the statement of a `bundle_ready` answer into verified evidence, or a fixed rejection code. W controls every
 * byte of the statement and W knows the payment credential, so nothing of it is kept on its shape alone: a digest
 * field or the bytes of a signature could carry the credential (hex-encoded, or verbatim when it is 64 hex). Checks,
 * in this order, each against a value that is R's own:
 *   - the nine lines of text 7.7 with their keys in order, a well-formed signer and signature   -> `statement_malformed`
 *   - `acceptance sha256` equal to the hire's acceptance digest                                 -> `statement_acceptance`
 *   - `bundle sha256` equal to the sha256 of the bundle bytes R received                        -> `statement_digest`
 *     (`-`, the form of a failed outcome, is `statement_other_call`)
 *   - the whole text equal to the text R builds (task, seq, payment, grant, outcome `bundle`)   -> `statement_other_call`
 *   - the signer equal to the pinned worker address                                             -> `statement_signer`
 *   - the signature recovering that address over R's text                                       -> `statement_signature`
 * Without R's acceptance digest nothing can be checked: `statement_unchecked`. The evidence returned holds R's values
 * and the verified signature.
 *
 * What remains W's choice and is kept all the same: the bytes of a VALID signature (W picks its nonce) and the bundle
 * bytes themselves, which design 8.1 has R store. A malicious worker can use either as a covert channel; no check here
 * can exclude that, and this function does not claim to.
 */
export function statementEvidenceOf(
  statement: { readonly text: string; readonly signer: string; readonly signature: string },
  own: { readonly taskId: string; readonly seq: number; readonly paymentId: string; readonly grantSha256: string; readonly acceptanceSha256: string | undefined; readonly bundleSha256: string; readonly workerAddress: string },
): { readonly ok: true; readonly evidence: WorkerStatementEvidence } | { readonly ok: false; readonly code: StatementRejection } {
  const malformed = { ok: false as const, code: "statement_malformed" as const };
  if (own.acceptanceSha256 === undefined || !SHA256_HEX_PATTERN.test(own.acceptanceSha256) || !SHA256_HEX_PATTERN.test(own.bundleSha256) || !isChecksumAddress(own.workerAddress)) return { ok: false, code: "statement_unchecked" };
  if (typeof statement.text !== "string" || statement.text.length > MAX_EXECUTION_STATEMENT_CHARS || !isChecksumAddress(statement.signer) || !isSignatureHex(statement.signature)) return malformed;
  const lines = statement.text.split("\n");
  const keys = ["acceptance sha256", "task", "seq", "payment", "grant sha256", "outcome", "bundle sha256", "reason"];
  if (lines.length !== keys.length + 1 || lines[0] !== EXECUTION_STATEMENT_TEXT_HEADER) return malformed;
  const values: string[] = [];
  for (const [index, key] of keys.entries()) {
    const line = lines[index + 1]!;
    if (!line.startsWith(`${key}: `)) return malformed;
    values.push(line.slice(key.length + 2));
  }
  const acceptanceSha256 = values[0]!;
  const bundleSha256 = values[6]!;
  if (!SHA256_HEX_PATTERN.test(acceptanceSha256)) return malformed;
  if (!SHA256_HEX_PATTERN.test(bundleSha256) && bundleSha256 !== "-") return malformed;
  if (acceptanceSha256 !== own.acceptanceSha256) return { ok: false, code: "statement_acceptance" };
  if (bundleSha256 === "-") return { ok: false, code: "statement_other_call" };
  if (bundleSha256 !== own.bundleSha256) return { ok: false, code: "statement_digest" };
  let expected: string;
  try {
    // R's own values only: nothing of W's text enters the text R checks the signature against.
    expected = executionStatementText({ acceptanceSha256: own.acceptanceSha256, taskId: own.taskId, seq: own.seq, paymentId: own.paymentId, grantSha256: own.grantSha256, outcome: "bundle", bundleSha256: own.bundleSha256 });
  } catch {
    return { ok: false, code: "statement_unchecked" };
  }
  if (expected !== statement.text) return { ok: false, code: "statement_other_call" };
  if (statement.signer !== own.workerAddress) return { ok: false, code: "statement_signer" };
  if (recoverTextSignerSync(expected, statement.signature) !== own.workerAddress) return { ok: false, code: "statement_signature" };
  return { ok: true, evidence: { signer: own.workerAddress, signature: statement.signature, acceptanceSha256: own.acceptanceSha256, bundleSha256: own.bundleSha256 } };
}

const RESERVATION_ID = /^[A-Za-z0-9_-]{16,64}$/;
const STEP_STATE = /^[A-Za-z0-9_.:-]{1,160}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function onlyKeys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

/** A reservation member, strictly (also the shape of the home's reservation note). */
function validReservation(value: unknown): value is NonNullable<WorkerExecutionRecord["reservation"]> {
  return isRecord(value) && onlyKeys(value, ["reservationId", "expiresAtMs", "seq"]) && typeof value["reservationId"] === "string" && RESERVATION_ID.test(value["reservationId"]) && isTime(value["expiresAtMs"]) && Number.isSafeInteger(value["seq"]) && (value["seq"] as number) >= 1 && (value["seq"] as number) <= MAX_SEQ;
}
function validStep(value: unknown, extra: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value) || !onlyKeys(value, ["lastState"], ["sentAtMs", ...extra])) return false;
  if (typeof value["lastState"] !== "string" || !STEP_STATE.test(value["lastState"])) return false;
  return value["sentAtMs"] === undefined || isTime(value["sentAtMs"]);
}

function validGrant(grant: unknown): grant is NonNullable<WorkerExecutionRecord["grant"]> {
  if (!isRecord(grant) || !onlyKeys(grant, ["text", "signature", "grantee", "expiresAtMs", "sha256"])) return false;
  if (typeof grant["text"] !== "string" || grant["text"].length > 2048 || !isSignatureHex(grant["signature"]) || !isChecksumAddress(grant["grantee"]) || !isTime(grant["expiresAtMs"])) return false;
  return typeof grant["sha256"] === "string" && SHA256_HEX_PATTERN.test(grant["sha256"]);
}
function validStatement(statement: unknown): statement is WorkerStatementEvidence {
  if (!isRecord(statement) || !onlyKeys(statement, ["signer", "signature", "acceptanceSha256", "bundleSha256"])) return false;
  if (!isChecksumAddress(statement["signer"]) || !isSignatureHex(statement["signature"])) return false;
  return typeof statement["acceptanceSha256"] === "string" && SHA256_HEX_PATTERN.test(statement["acceptanceSha256"]) && typeof statement["bundleSha256"] === "string" && SHA256_HEX_PATTERN.test(statement["bundleSha256"]);
}
function validRejection(value: unknown): value is StatementRejection {
  return typeof value === "string" && (STATEMENT_REJECTIONS as readonly string[]).includes(value);
}

/**
 * The evidence members of `execution.json`, each validated ON ITS OWN, for the attribution and the audit: a damaged
 * statement does not hide an intact grant. Never used to decide what the transport sends — that is
 * `readWorkerExecution`, which fails closed as a whole. A member that is absent or not exactly its shape is absent
 * here.
 */
export function readWorkerEvidence(callDir: string): { readonly idempotencyKey?: string; readonly reservation?: NonNullable<WorkerExecutionRecord["reservation"]>; readonly grant?: NonNullable<WorkerExecutionRecord["grant"]>; readonly statement?: WorkerStatementEvidence; readonly statementRejected?: StatementRejection } {
  const raw = readJson(executionFile(callDir), 64 * 1024);
  if (!isRecord(raw) || raw["version"] !== EXECUTION_RECORD_VERSION || raw["transport"] !== WORKER_EXECUTOR_KIND) return {};
  return {
    ...(typeof raw["idempotencyKey"] === "string" && HEX32_PATTERN.test(raw["idempotencyKey"]) ? { idempotencyKey: raw["idempotencyKey"] } : {}),
    ...(validReservation(raw["reservation"]) ? { reservation: raw["reservation"] } : {}),
    ...(validGrant(raw["grant"]) ? { grant: raw["grant"] } : {}),
    ...(validStatement(raw["statement"]) ? { statement: raw["statement"] } : {}),
    ...(validRejection(raw["statementRejected"]) ? { statementRejected: raw["statementRejected"] } : {}),
  };
}

/**
 * Reads `execution.json` of a worker-executor call. Fails closed: a missing file, another transport kind, or ANY
 * member of this mode that is not exactly its shape gives `undefined` — a record R cannot read is never acted on.
 */
export function readWorkerExecution(callDir: string): WorkerExecutionRecord | undefined {
  const raw = readJson(executionFile(callDir), 64 * 1024);
  if (!isRecord(raw) || raw["version"] !== EXECUTION_RECORD_VERSION || raw["transport"] !== WORKER_EXECUTOR_KIND) return undefined;
  if (typeof raw["idempotencyKey"] !== "string" || !HEX32_PATTERN.test(raw["idempotencyKey"]) || typeof raw["lastState"] !== "string") return undefined;
  if (raw["witnessOrigin"] !== undefined && typeof raw["witnessOrigin"] !== "string") return undefined;
  if (raw["slotId"] !== undefined && typeof raw["slotId"] !== "string") return undefined;
  if (raw["reservation"] !== undefined && !validReservation(raw["reservation"])) return undefined;
  if (raw["grant"] !== undefined && !validGrant(raw["grant"])) return undefined;
  const registration = raw["grantRegistration"];
  if (registration !== undefined) {
    if (!validStep(registration, ["lastView"])) return undefined;
    if (registration["lastView"] !== undefined && !parseGrantView(registration["lastView"]).ok) return undefined;
  }
  const handover = raw["handover"];
  if (handover !== undefined) {
    if (!validStep(handover, ["handoverSha256"])) return undefined;
    const digest = handover["handoverSha256"];
    if (digest !== undefined && (typeof digest !== "string" || !SHA256_HEX_PATTERN.test(digest))) return undefined;
    // The latch is whole or absent: a send time without the digest of what was sent (or the reverse) is not a latch.
    if ((handover["sentAtMs"] === undefined) !== (digest === undefined)) return undefined;
  }
  const worker = raw["workerState"];
  if (worker !== undefined) {
    if (!isRecord(worker) || !onlyKeys(worker, ["state", "atMs"], ["failure", "bundle"])) return undefined;
    if (typeof worker["state"] !== "string" || !(WORKER_EXECUTION_STATES as readonly string[]).includes(worker["state"]) || !isTime(worker["atMs"])) return undefined;
    const failure = worker["failure"];
    if (failure !== undefined && (!isRecord(failure) || !onlyKeys(failure, ["stage"]) || typeof failure["stage"] !== "string" || !(WORKER_FAILURE_STAGES as readonly string[]).includes(failure["stage"]))) return undefined;
    const bundle = worker["bundle"];
    if (bundle !== undefined && (!isRecord(bundle) || !onlyKeys(bundle, ["sha256", "bytes"]) || typeof bundle["sha256"] !== "string" || !SHA256_HEX_PATTERN.test(bundle["sha256"]) || !Number.isSafeInteger(bundle["bytes"]) || (bundle["bytes"] as number) < 1 || (bundle["bytes"] as number) > MAX_BUNDLE_BYTES)) return undefined;
  }
  if (raw["statement"] !== undefined && !validStatement(raw["statement"])) return undefined;
  if (raw["statementRejected"] !== undefined && !validRejection(raw["statementRejected"])) return undefined;
  return raw as unknown as WorkerExecutionRecord;
}

/**
 * One durable write of this mode's members (temp, fsync, rename, fsync of the directory). Every other member of the
 * file is kept as it is; `version`, `transport` and `idempotencyKey` cannot be changed. Throws when the record is
 * missing or unreadable: nothing is ever written over a record R could not read.
 *
 * `clear`: one of the two statement members to REMOVE in the same write. The two are alternatives — a kept statement,
 * or the code of why none is kept — and a merge alone would leave the one an earlier answer wrote beside the one
 * this answer writes. The member named in `clear` must not be in `patch`.
 */
export function updateWorkerExecution(callDir: string, patch: Partial<Omit<WorkerExecutionRecord, "version" | "transport" | "idempotencyKey">>, now: () => number, clear?: "statement" | "statementRejected"): WorkerExecutionRecord {
  const current = readWorkerExecution(callDir);
  if (current === undefined) throw new Error("execution record missing");
  if (clear !== undefined && Object.hasOwn(patch, clear)) throw new Error("a statement member cannot be both written and cleared");
  const { statement: keptStatement, statementRejected: keptRejection, ...rest } = current;
  const kept: WorkerExecutionRecord = { ...rest, ...(keptStatement === undefined || clear === "statement" ? {} : { statement: keptStatement }), ...(keptRejection === undefined || clear === "statementRejected" ? {} : { statementRejected: keptRejection }) };
  const next: WorkerExecutionRecord = { ...kept, ...patch, updatedAt: new Date(now()).toISOString() };
  writePrivateJson(executionFile(callDir), next);
  return next;
}

// ---------------------------------------------------------------------------------------------------------------
// The reservation note (`<home>/worker-reservations/<reservationId>.json`)
// ---------------------------------------------------------------------------------------------------------------

/**
 * `reserve` runs before the quote and is not told the call number (the transport interface gives it the profile and
 * the request id), so the reservation cannot be written into `calls/<n>/execution.json` there. It is written here,
 * durably, under its own id — the `slotId` that `plan-call` hands back to `start` — and copied into the call's record
 * by `start`. It holds the seq, which `start` and `collect` need for the worker's tools and are not given either. No
 * secret is in it. A note is bound to the party it was granted by — the worker's pinned address and the witness
 * origin of the transport that reserved — and is read only by a transport of the same two: a home that holds more
 * than one hire cannot hand one worker's reservation to another's call.
 */
export const RESERVATION_NOTE_DIR = "worker-reservations";
const RESERVATION_NOTE_VERSION = "subetha-worker-reservation-v1";
type ReservationNote = NonNullable<WorkerExecutionRecord["reservation"]>;
export interface ReservationBinding {
  readonly workerAddress: string;
  readonly witnessOrigin: string;
}

export function reservationNoteFile(home: string, reservationId: string): string {
  if (!RESERVATION_ID.test(reservationId)) throw new Error("reservation id");
  return path.join(home, RESERVATION_NOTE_DIR, `${reservationId}.json`);
}

/** The note of this id, only if it is well formed and was written for this worker and witness. */
export function readReservationNote(home: string, reservationId: string, binding: ReservationBinding): ReservationNote | undefined {
  if (!RESERVATION_ID.test(reservationId)) return undefined;
  const raw = readJson(reservationNoteFile(home, reservationId), 4096);
  if (!isRecord(raw) || !onlyKeys(raw, ["version", "reservationId", "expiresAtMs", "seq", "workerAddress", "witnessOrigin"]) || raw["version"] !== RESERVATION_NOTE_VERSION) return undefined;
  if (raw["workerAddress"] !== binding.workerAddress || raw["witnessOrigin"] !== binding.witnessOrigin) return undefined;
  const reservation = { reservationId: raw["reservationId"], expiresAtMs: raw["expiresAtMs"], seq: raw["seq"] };
  return validReservation(reservation) && reservation.reservationId === reservationId ? reservation : undefined;
}

/** Seam for the race test: runs after this writer's note is complete on disk and before it is published. */
export const reservationNoteHooks = { beforePublish: (): void => undefined };

/**
 * Writes the note durably and WITHOUT REPLACEMENT, also across processes: the complete note is written and synced
 * under a temporary name and then published with a hard link, which fails if the name exists — no check-then-write.
 * An existing file under this id is never replaced: the identical note counts as written (`true`); anything else —
 * another seq, expiry, worker or witness, or a file that cannot be read — is a conflict (`false`).
 */
export function writeReservationNote(home: string, reservation: ReservationNote, binding: ReservationBinding): boolean {
  const dir = privateDir(path.join(home, RESERVATION_NOTE_DIR));
  const file = reservationNoteFile(home, reservation.reservationId);
  const temp = `${file}.new-${process.pid}-${randomBytes(8).toString("hex")}`;
  writePrivateJson(temp, { version: RESERVATION_NOTE_VERSION, reservationId: reservation.reservationId, expiresAtMs: reservation.expiresAtMs, seq: reservation.seq, workerAddress: binding.workerAddress, witnessOrigin: binding.witnessOrigin });
  let published = false;
  try {
    reservationNoteHooks.beforePublish();
    try {
      linkSync(temp, file);
      published = true;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(temp, { force: true });
  }
  fsHooks.fsyncDir(dir);
  if (published) return true;
  const existing = readReservationNote(home, reservation.reservationId, binding);
  return existing !== undefined && existing.expiresAtMs === reservation.expiresAtMs && existing.seq === reservation.seq;
}

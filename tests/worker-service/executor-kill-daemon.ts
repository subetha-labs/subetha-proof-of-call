/**
 * WK3 — two things in one file (the task's file list has no other place for either):
 *
 * 1. THE WORKER-SERVICE PROCESS OF THE KILL TESTS (`executor-kill.test.ts`), run as its own OS process with
 *    `node --import tsx <this file>` and WKD_ROLE=daemon: the real `ExecutionStore`, the real `WorkerExecutor` and the
 *    REAL runner (`createRunner` over the committed `startGated`, `confirmGroupGone`, `startForwarder` and
 *    `attachGrantee`) — the wiring of `agents/worker-service/src/main.ts`, without the MCP listener and the task
 *    store: the test sends the tool inputs over stdin and the task views through a file. The test SIGKILLs it.
 *
 *    Environment: WKD_EXEC_DIR, WKD_RUN_DIR, WKD_BIN, WKD_SRS, WKD_PIN, WKD_ORIGIN, WKD_KEY (a throwaway identity key),
 *    WKD_VIEWS (a JSON file: task id → StoredTaskView), WKD_ON (`0` = the hard switch), WKD_STORAGE (`capped` or
 *    `unbounded-local`), optionally WKD_PAUSE_AT + WKD_PAUSE_DIR.
 *    stdout: `ready <json>` once startup (design 7.4) has finished, or `failed <code>`; then one `answer <json>` per
 *    stdin line `{ id, op, … }` (ops: reserve, execute, state, health, resolve, idle).
 *
 *    PAUSE POINTS — each BETWEEN TWO NAMED DURABLE STEPS. The process writes `<WKD_PAUSE_DIR>/<name>.paused` and blocks
 *    its only thread until it is killed. They are placed by wrapping the runner and the store's own test seam here, so
 *    the production code carries no hook:
 *      after_admitted       the record `admitted` (`cleanup: "pending"`) is durable; no run directory yet
 *      after_attach_sent    `attach_sent` is durable; the attach request has not left
 *      after_session_done   `session_done` is durable; no prover was started
 *      after_prover_started the prover's identity (`proving`) is durable; the directory still carries the session's token
 *      before_prover_gate   the directory carries the prover's token (renamed); the prover's gate is closed
 *      after_bundle_rename  the service's bundle copy is published (renamed, directory synced); `bundle_ready` is not
 *      after_bundle_ready   `bundle_ready` is durable; the run directory still exists
 *      after_failed         a `failed` record is durable; the run directory still exists
 *      after_removal        the run directory is removed; `cleanup: "done"` is not published
 *    "During the session" and "during the proof" need no point here: the test kills this process while the binary
 *    stand-in is held open (its own counter file says it started).
 *
 * 2. THE SHARED DOUBLES of WK3's three test files (imported by them; nothing below runs on import):
 *    - `startWitnessDouble`: a minimal witness for the GRANTEE ATTACH ONLY, built from the protocol module
 *      (`classifyGrantRequest`, `decodeGranteeRequest`, the 7.6 text and its signature, `grantSwitchingProtocolsHead`,
 *      `grantErrorBody`). The witness's real grantee path (task WS1) is not in this worktree; this double is not it.
 *      After the `101` it speaks the Verifier double's lines of `tests/requester-remote/fake-executor.mjs`.
 *    - `makeStandIn`: the delivery binary stand-in — an executable wrapper around `fake-executor.mjs` (or around a
 *      script of the test's own), so the runner starts ONE file whose sha256 is the pin.
 *    - a real size-capped filesystem (`attachCappedMount` / `detachCappedMount`: a disk image on macOS, a tmpfs on
 *      Linux as root), with the detach-and-confirm discipline of `storage-check.test.ts`.
 *    - `plaintextLeft`: the "no plaintext left" search — by file name and by marker, plain and hex-encoded.
 *
 * Throwaway keys only; loopback only.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { startForwarder } from "../../agents/requester/src/forwarder.js";
import { attachGrantee } from "../../agents/worker-service/src/attach-client.js";
import { ExecutionStore, ExecutionStoreError, type ExecutorBounds } from "../../agents/worker-service/src/execution-store.js";
import { executorBoundsV1, WorkerExecutor, type CallRunner, type ExecutorConfig, type StoredTaskView } from "../../agents/worker-service/src/executor.js";
import { createRunner } from "../../agents/worker-service/src/runner.js";
import { recoverTextSigner, signerFromPrivateKey, type IdentitySigner } from "../../packages/identity/src/sign.js";
import {
  classifyGrantRequest,
  decodeGranteeRequest,
  GRANT_ERRORS,
  GRANT_NOT_REGISTERED_BODY,
  granteeSessionText,
  grantErrorBody,
  grantSwitchingProtocolsHead,
  HEADER_GRANT_SESSION_REQUEST,
  type GrantError,
} from "../../packages/protocol/src/execution-grant.js";
import { confirmGroupGone, startGated, type SupervisorIdentity } from "../../packages/runtime/src/gated-exec.js";
// Type-only: `executor-fakes.ts` imports the test framework, which the daemon process must not load. Its values are
// imported dynamically, inside `makeRealHarness`, which only a test calls.
import type { RunnerHarness } from "./executor-fakes.js";

export const REPO = fileURLToPath(new URL("../..", import.meta.url));
export const DAEMON = fileURLToPath(import.meta.url);
export const FAKE_EXECUTOR = fileURLToPath(new URL("../requester-remote/fake-executor.mjs", import.meta.url));

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits for a CONDITION (never for a duration): polls until it holds, throws at the limit. */
export async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 30_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The delivery binary stand-in
// ---------------------------------------------------------------------------------------------------------------

export interface StandIn {
  /** The ONE executable the runner starts; its sha256 is the pin. */
  readonly file: string;
  readonly sha256: string;
  /** What the runner passes as `DELIVERY_SRS_DAT`: the stand-in's control file. */
  readonly controlFile: string;
  readonly counterFile: string;
  readonly envDumpFile: string;
  readonly marker: string;
  /** Rewrites the control file: `session` / `prove` as `fake-executor.mjs` documents them, plus members of a custom script. */
  control(members: Record<string, unknown>): void;
  /** The counter file's lines for one command (`executor-session` / `executor-prove`): one per START of the binary. */
  starts(command: string): string[];
  envDumps(): { command: string; env: Record<string, string>; coreLimit: string; argv: string[] }[];
}

/**
 * The default stand-in: the committed `fake-executor.mjs`, which is not edited, plus the one file of the real binary it
 * does not write — `executor/private/oracle.json` (design 15), planted when a session ends that wrote `secret.json`,
 * with the payload marker in it, so that its removal is really exercised.
 */
const ORACLE_STAND_IN = `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args[0] === "executor-session") {
  const privateDir = path.join(args[args.indexOf("--executor-dir") + 1], "private");
  process.on("exit", () => {
    try {
      if (!existsSync(path.join(privateDir, "secret.json"))) return;
      const marker = JSON.parse(readFileSync(process.env.DELIVERY_SRS_DAT, "utf8")).marker ?? "MARKER";
      writeFileSync(path.join(privateDir, "oracle.json"), JSON.stringify({ oracle: "stand-in", seen: marker }), { mode: 0o600 });
    } catch {
      // The session's own exit code stands.
    }
  });
}
await import(${JSON.stringify(pathToFileURL(FAKE_EXECUTOR).href)});
`;

/**
 * A stand-in binary in `dir`: one executable file, `#!<node>` + an `import()` of the script. `script` defaults to the
 * committed `fake-executor.mjs`; a test may pass JavaScript source of its own (it is written next to the file).
 */
export function makeStandIn(dir: string, options: { marker?: string; scriptSource?: string } = {}): StandIn {
  const marker = options.marker ?? `PAYLOAD-MARKER-${randomBytes(6).toString("hex")}`;
  const script = path.join(dir, "stand-in.mjs");
  writeFileSync(script, options.scriptSource ?? ORACLE_STAND_IN);
  const file = path.join(dir, "delivery");
  // No shell in between (a shell would add variables of its own to the environment under test): the file is run by
  // node itself and loads the script.
  if (/\s/.test(process.execPath)) throw new Error("stand-in: the node path contains white space");
  writeFileSync(file, `#!${process.execPath}\nimport(${JSON.stringify(pathToFileURL(script).href)}).catch(() => process.exit(70));\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  const controlFile = path.join(dir, "control.json");
  const counterFile = path.join(dir, "counter.txt");
  const envDumpFile = path.join(dir, "env-dump.jsonl");
  const control = (members: Record<string, unknown>): void => writeFileSync(controlFile, JSON.stringify({ counterFile, envDumpFile, marker, ...members }));
  control({});
  const lines = (file_: string): string[] => (existsSync(file_) ? readFileSync(file_, "utf8").split("\n").filter((line) => line.length > 0) : []);
  return {
    file,
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    controlFile,
    counterFile,
    envDumpFile,
    marker,
    control,
    starts: (command) => lines(counterFile).filter((line) => line.startsWith(`${command} `)),
    envDumps: () => lines(envDumpFile).map((line) => JSON.parse(line) as { command: string; env: Record<string, string>; coreLimit: string; argv: string[] }),
  };
}

/** The payload the committed stand-in writes into `secret.json` (`payload_hex` is its hex). */
export const standInPayload = (marker: string): Buffer => Buffer.from(`{"price":3000,"secret":"${marker}"}`, "utf8");

// ---------------------------------------------------------------------------------------------------------------
// The witness double: the grantee attach only
// ---------------------------------------------------------------------------------------------------------------

export type AttachMode =
  /** A valid `101`, then the Verifier double's lines. `afterAccept: "close"` ends the stream at once (the session fails). */
  | { kind: "accept"; afterAccept?: "welcome" | "close"; hold?: Promise<void> }
  | { kind: "error"; code: GrantError; retryAfterMs?: number }
  | { kind: "redirect"; location: string }
  /** Never answers. */
  | { kind: "hang" }
  /** Closes the connection without an answer. */
  | { kind: "close" }
  /** A `101` carrying another nonce. */
  | { kind: "bad_nonce" };

export interface AttachSeen {
  readonly paymentId: string;
  /** The registration exists, the digest is its digest, and the 7.6 text this double rebuilt is signed by its grantee. */
  authenticated: boolean;
  /** Bytes that arrived after the request head and before this double answered (with the upgrade, or on the socket). */
  preAnswerBytes: number;
  /** What the binary sent after the `101`. */
  transcript: string;
}

export interface WitnessDouble {
  readonly origin: string;
  register(paymentId: string, registration: { grantee: string; grantSha256: string }): void;
  /** The answer to every later attach (default: accept). */
  mode(mode: AttachMode): void;
  /** Every attach request received, in order. */
  seen(): readonly AttachSeen[];
  /** TCP connections accepted so far. */
  connections(): number;
  /** Resolves when the next attach request has arrived (before it is answered). */
  nextRequest(): Promise<AttachSeen>;
  close(): Promise<void>;
}

export async function startWitnessDouble(): Promise<WitnessDouble> {
  const registrations = new Map<string, { grantee: string; grantSha256: string }>();
  const seen: AttachSeen[] = [];
  const sockets = new Set<Socket | Duplex>();
  const waiters: ((entry: AttachSeen) => void)[] = [];
  let connections = 0;
  let mode: AttachMode = { kind: "accept" };
  let origin = "";
  const server = http.createServer((_request, response) => {
    // No attach arrives without an upgrade; anything else is not this double's business.
    response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}');
  });
  server.on("connection", (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const answer = (socket: Duplex, status: number, body: string, extra = ""): void => {
    socket.end(`HTTP/1.1 ${status} X\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n${extra}\r\n${body}`);
  };
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => undefined);
    const current = mode;
    void (async () => {
      const route = classifyGrantRequest(request.method ?? "", request.url ?? "", request.rawHeaders, head.length);
      const entry: AttachSeen = { paymentId: route.route === "attach" ? route.paymentId : "", authenticated: false, preAnswerBytes: head.length, transcript: "" };
      let answered = false;
      socket.on("data", (chunk: Buffer) => {
        if (answered) entry.transcript += chunk.toString("utf8");
        else entry.preAnswerBytes += chunk.length;
      });
      seen.push(entry);
      if (route.route !== "attach") {
        for (const waiter of waiters.splice(0)) waiter(entry);
        answered = true;
        return answer(socket, route.route === "refuse" ? route.status : 400, route.route === "refuse" && route.code !== "not_found" ? grantErrorBody(route.code) : '{"error":"not_found"}');
      }
      const decoded = decodeGranteeRequest(request.headers[HEADER_GRANT_SESSION_REQUEST], route.paymentId);
      const registration = registrations.get(route.paymentId);
      let nonce = "";
      if (decoded.ok) {
        nonce = decoded.value.nonce;
        const text = granteeSessionText({ witnessOrigin: origin, paymentId: route.paymentId, grantSha256: decoded.value.grantSha256, nonce, expiresAtMs: decoded.value.expiresAtMs });
        const signer = await recoverTextSigner(text, decoded.value.granteeSignature);
        entry.authenticated = registration !== undefined && registration.grantSha256 === decoded.value.grantSha256 && signer === registration.grantee;
      }
      for (const waiter of waiters.splice(0)) waiter(entry);
      if (!decoded.ok) {
        answered = true;
        return answer(socket, 400, grantErrorBody("session_request_invalid"));
      }
      if (!entry.authenticated) {
        answered = true;
        return answer(socket, 404, GRANT_NOT_REGISTERED_BODY);
      }
      if (current.kind === "hang") return;
      if (current.kind === "close") return void socket.destroy();
      if (current.kind === "redirect") {
        answered = true;
        return answer(socket, 302, "{}", `location: ${current.location}\r\n`);
      }
      if (current.kind === "error") {
        answered = true;
        return answer(socket, GRANT_ERRORS[current.code], grantErrorBody(current.code, current.retryAfterMs === undefined ? {} : { retryAfterMs: current.retryAfterMs }));
      }
      if (current.kind === "bad_nonce") {
        answered = true;
        socket.write(grantSwitchingProtocolsHead(nonce === "0".repeat(32) ? "1".repeat(32) : "0".repeat(32)));
        return;
      }
      if (current.hold !== undefined) await current.hold;
      answered = true;
      socket.write(grantSwitchingProtocolsHead(nonce));
      if (current.afterAccept === "close") return void socket.end();
      let welcomed = false;
      socket.on("data", () => {
        if (welcomed || !entry.transcript.includes("\n")) return;
        welcomed = true;
        socket.write("WELCOME\n");
      });
      socket.on("end", () => socket.end());
    })();
  });
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    register: (paymentId, registration) => void registrations.set(paymentId, registration),
    mode: (next) => void (mode = next),
    seen: () => seen,
    connections: () => connections,
    nextRequest: () => new Promise((resolve) => waiters.push(resolve)),
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Processes that make an identity ambiguous (never signalled by the recovery check)
// ---------------------------------------------------------------------------------------------------------------

/**
 * A detached process (its own group) that sleeps, with `args` in its argument list. It has said `ready` — so it is
 * visible to `ps` under these arguments — before this resolves.
 */
export async function spawnSleeper(args: readonly string[] = []): Promise<{ readonly pid: number; kill(): Promise<void> }> {
  const child: ChildProcess = spawn(process.execPath, ["-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)', ...args], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once("data", () => resolve());
    child.once("error", reject);
    void exited.then(() => reject(new Error("sleeper exited")));
  });
  child.stdout!.destroy();
  child.unref();
  return {
    pid: child.pid!,
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The `RunnerHarness` over the REAL runner (WK2's contract suite, and WK3's own tests)
// ---------------------------------------------------------------------------------------------------------------

export interface RealHarnessOptions {
  /** The run root; default: a fresh temporary directory. */
  readonly runDir?: string;
  readonly bounds?: Partial<ExecutorBounds>;
  readonly pollMs?: number;
  readonly attachTimeoutMs?: number;
  /** JavaScript source of the stand-in, instead of the committed `fake-executor.mjs`. */
  readonly scriptSource?: string;
  readonly marker?: string;
  /** The runner's allow-list; default: the witness double's origin. */
  readonly witnessOrigins?: readonly string[];
  /** Fault injection: the runner's directory sync. */
  readonly syncDirectory?: (dir: string) => boolean;
}

export interface RealHarness extends RunnerHarness {
  readonly witness: WitnessDouble;
  readonly standIn: StandIn;
  /** Where the stand-in, its control and counter files live (never under the run root). */
  readonly base: string;
  /** The key the runner signs the 7.6 text with (set by `handOver` and `prepareCall`). */
  setSigner(signer: IdentitySigner): void;
  /** The identity of every supervisor the runner started, in order, with the binary's command. */
  supervisors(): readonly { command: string; identity: SupervisorIdentity }[];
}

/**
 * The real runner with real processes: the committed supervisor, forwarder and attach client; the stand-in binary;
 * the witness double. How the harness's simulated notions map to real ones:
 *  - `liveGroup()`: a live process group whose leader does NOT carry the identity's token. The recovery check never
 *    signals such a group (it may be a stranger's): the identity is AMBIGUOUS until `endGroup` ends the process. (A
 *    live group that does carry its token is not "alive" to a conforming real runner: recovery kills it.)
 *  - `goneGroup()`: the identity of a process that has exited.
 *  - `holdRunGroups()`: for every supervisor a later run starts, a process in ANOTHER group carries that supervisor's
 *    token — so the run's identities stay ambiguous until `releaseRunGroups()`.
 *  - `actions()`: `supervisor` / `prover` when the session's / the prover's supervisor has been started (gate
 *    closed), `attach_request` when the attach client is called, `gate_open` / `prover_gate_open` when a gate opens.
 */
export async function makeRealHarness(env: { clock: () => number }, options: RealHarnessOptions = {}): Promise<RealHarness> {
  const fakes = await import("./executor-fakes.js");
  const { readBootId } = await import("../../packages/runtime/src/gated-exec.js");
  const base = fakes.tempDir("poc-wk3-");
  const runDir = options.runDir ?? path.join(base, "run");
  if (options.runDir === undefined) mkdirSync(runDir, { mode: 0o700 });
  const standIn = makeStandIn(base, { ...(options.marker === undefined ? {} : { marker: options.marker }), ...(options.scriptSource === undefined ? {} : { scriptSource: options.scriptSource }) });
  const witness = await startWitnessDouble();
  const bounds: ExecutorBounds = { ...executorBoundsV1(), ...options.bounds };
  const log: string[] = [];
  const started: { command: string; identity: SupervisorIdentity }[] = [];
  const sleepers = new Map<number, { kill(): Promise<void> }>();
  let held: { kill(): Promise<void> }[] = [];
  let hold = false;
  let signer: IdentitySigner | undefined;
  const config: ExecutorConfig = {
    on: true, witnessOrigins: options.witnessOrigins ?? [witness.origin], deliveryBin: standIn.file, srsDat: standIn.controlFile, deliverySha256: standIn.sha256, runDir, executionDir: path.join(base, "unused-execution-dir"), storage: "unbounded-local",
  };
  const runner = createRunner({
    config,
    bounds,
    startGated: async (file, args, gatedOptions) => {
      const run = await startGated(file, args, gatedOptions);
      const prove = args.includes("executor-prove");
      started.push({ command: prove ? "executor-prove" : "executor-session", identity: run.identity });
      if (hold) held.push(await spawnSleeper([run.identity.token]));
      log.push(prove ? "prover" : "supervisor");
      return {
        identity: run.identity,
        done: run.done,
        stop: () => run.stop(),
        openGate: () => {
          log.push(prove ? "prover_gate_open" : "gate_open");
          run.openGate();
        },
      };
    },
    confirmGroupGone,
    startForwarder,
    attach: (attachOptions) => {
      log.push("attach_request");
      return attachGrantee(attachOptions);
    },
    signText: (text) => {
      if (signer === undefined) throw new Error("no signer");
      return signer.signText(text);
    },
    get address() {
      return signer?.address ?? "";
    },
    now: env.clock,
    killGraceMs: 300,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.attachTimeoutMs === undefined ? {} : { attachTimeoutMs: options.attachTimeoutMs }),
    ...(options.syncDirectory === undefined ? {} : { syncDirectory: options.syncDirectory }),
  });
  const token = (): string => randomBytes(16).toString("hex");
  return {
    runner,
    runDir,
    base,
    witness,
    standIn,
    deliverySha256: standIn.sha256,
    witnessOrigin: witness.origin,
    setSigner: (next) => void (signer = next),
    supervisors: () => started,
    acceptedTask: (taskId) => fakes.taskBodyV2(taskId, [fakes.ETH_API, fakes.BTC_API]),
    handOver: async (context) => {
      const target = context.task.apis.find((api) => api.id === context.apiId)!.target;
      // Margins of the injected clock: T_admit and T_gate hold however long the real processes take.
      const input = await fakes.handOver({
        keys: context.keys, taskId: context.taskId, seq: context.seq, reservationId: context.reservationId, nowMs: context.nowMs, api: { id: context.apiId, host: target.host, path: target.path },
        grantOrigin: witness.origin, header: `CREDENTIAL-MARKER-${standIn.marker}`,
      });
      const { grantSha256, grantTextOf } = await import("../../packages/protocol/src/execution-grant.js");
      witness.register(input.grant.paymentId, { grantee: context.keys.worker.address, grantSha256: grantSha256(grantTextOf(input.grant, witness.origin)) });
      signer = context.keys.worker;
      return input;
    },
    prepareCall: async (record, nowMs) => {
      const keys = fakes.makeKeys();
      signer = keys.worker;
      const order = fakes.finalOrderFor(fakes.ETH_API, { orderId: fakes.orderIdOf(record.seq), header: `CREDENTIAL-MARKER-${standIn.marker}` });
      const { sha256Hex } = await import("../../packages/protocol/src/witness.js");
      const grant = await fakes.signedGrant(
        keys.requester,
        { paymentId: record.paymentId, orderId: fakes.orderIdOf(record.seq), intentSha256: "1".repeat(64), finalOrderSha256: sha256Hex(order), grantee: keys.worker.address, nonce: "3".repeat(32), expiresAtMs: nowMs + 60_000 },
        witness.origin,
      );
      // The runner presents the RECORD's grant digest; the double registers exactly that.
      witness.register(record.paymentId, { grantee: keys.worker.address, grantSha256: record.grantSha256 });
      return {
        record,
        grant,
        finalOrder: order,
        target: { scheme: "https", host: fakes.ETH_API.host, port: 443, path: fakes.ETH_API.path, method: "GET" },
        deadlines: { credentialExpiresAt: nowMs + 60_000, sessionBy: nowMs + 170_000 },
        witnessOrigin: witness.origin,
        deadlineAtMs: record.admittedAtMs + bounds.executionMaxMs,
      };
    },
    liveGroup: async () => {
      const sleeper = await spawnSleeper();
      sleepers.set(sleeper.pid, sleeper);
      return { pgid: sleeper.pid, token: token(), bootId: await readBootId(), startedAtMs: env.clock() };
    },
    goneGroup: async () => {
      const pid = spawnSync(process.execPath, ["-e", "0"]).pid;
      return { pgid: pid, token: token(), bootId: await readBootId(), startedAtMs: env.clock() };
    },
    endGroup: async (identity) => {
      await sleepers.get(identity.pgid)?.kill();
      sleepers.delete(identity.pgid);
    },
    actions: () => [...log],
    nextRun: (script) => {
      if (script.kind === "bundle") standIn.control({});
      else if (script.stage === "attach") witness.mode({ kind: "error", code: "session_exists" });
      else if (script.stage === "session") standIn.control({ session: { exit: 1 } });
      else standIn.control({ prove: { exit: 1 } });
    },
    holdRunGroups: () => void (hold = true),
    releaseRunGroups: async () => {
      hold = false;
      const ending = held;
      held = [];
      for (const sleeper of ending) await sleeper.kill();
    },
    close: async () => {
      for (const sleeper of [...sleepers.values(), ...held]) await sleeper.kill();
      sleepers.clear();
      held = [];
      await witness.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// "No plaintext left"
// ---------------------------------------------------------------------------------------------------------------

/** The files the binary and the runner write under a run directory that hold plaintext (design 7.3 step 8). */
export const PLAINTEXT_FILE_NAMES: readonly string[] = ["secret.json", "oracle.json", "session.json", "order_final.json", "order.json"];

/**
 * Everything under `roots`: `named` = files with one of the plaintext file names; `marked` = files whose bytes contain
 * a marker — plain, or hex-encoded as `payload_hex` stores it (lower or upper case). Links are not followed.
 */
export function plaintextLeft(roots: readonly string[], markers: readonly string[]): { named: string[]; marked: string[] } {
  const named: string[] = [];
  const marked: string[] = [];
  const needles = markers.flatMap((marker) => {
    const hex = Buffer.from(marker, "utf8").toString("hex");
    return [Buffer.from(marker, "utf8"), Buffer.from(hex, "utf8"), Buffer.from(hex.toUpperCase(), "utf8")];
  });
  const pending = roots.filter((root) => existsSync(root));
  while (pending.length > 0) {
    const current = pending.pop() as string;
    const stat = lstatSync(current);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current)) pending.push(path.join(current, name));
      continue;
    }
    if (!stat.isFile()) continue;
    if (PLAINTEXT_FILE_NAMES.includes(path.basename(current))) named.push(current);
    const bytes = readFileSync(current);
    if (needles.some((needle) => bytes.includes(needle))) marked.push(current);
  }
  return { named: named.sort(), marked: marked.sort() };
}

// ---------------------------------------------------------------------------------------------------------------
// A real size-capped filesystem (the discipline of storage-check.test.ts: detach, CONFIRM, only then delete)
// ---------------------------------------------------------------------------------------------------------------

const RUN_OPTIONS = { encoding: "utf8", timeout: 60_000 } as const;
export const CAPPED_IMAGE_BYTES = 16 * 1024 * 1024;

/** Whether this host can make a capped filesystem at all. Decided without mounting anything. */
export const CAN_MOUNT: boolean = process.platform === "darwin"
  ? spawnSync("hdiutil", ["help"], { stdio: "ignore", timeout: 10_000 }).status === 0
  : process.platform === "linux" && process.getuid?.() === 0;

export function isMounted(mount: string): boolean {
  try {
    return statSync(mount).dev !== statSync(path.dirname(mount)).dev;
  } catch {
    return false;
  }
}

export interface CappedMount {
  readonly base: string;
  readonly mount: string;
  readonly device?: string;
}

/** Mounts a 16 MiB filesystem at `<base>/run`. On any failure everything it made is undone and it throws. */
export function attachCappedMount(): CappedMount {
  const base = mkdtempSync(path.join(os.tmpdir(), "poc-wk3-capped-"));
  const mount = path.join(base, "run");
  mkdirSync(mount);
  let device: string | undefined;
  try {
    if (process.platform === "darwin") {
      const image = path.join(base, "run.dmg");
      const created = spawnSync("hdiutil", ["create", "-size", "16m", "-fs", "HFS+", "-volname", "poc-wk3-run-root", image], RUN_OPTIONS);
      if (created.status !== 0) throw new Error(`hdiutil create failed: ${created.stderr}`);
      const attached = spawnSync("hdiutil", ["attach", image, "-mountpoint", mount, "-nobrowse"], RUN_OPTIONS);
      device = /^(\/dev\/disk\d+)\b/m.exec(attached.stdout ?? "")?.[1];
      if (attached.status !== 0 || device === undefined) throw new Error(`hdiutil attach failed: ${attached.stderr}`);
    } else {
      const mounted = spawnSync("mount", ["-t", "tmpfs", "-o", `size=${CAPPED_IMAGE_BYTES}`, "tmpfs", mount], RUN_OPTIONS);
      if (mounted.status !== 0) throw new Error(`mount failed: ${mounted.stderr}`);
    }
    if (!isMounted(mount)) throw new Error("the filesystem did not appear at its mount point");
    return { base, mount, ...(device === undefined ? {} : { device }) };
  } catch (error) {
    detachCappedMount({ base, mount, ...(device === undefined ? {} : { device }) });
    throw error;
  }
}

function attachedDevicesOf(base: string): string[] {
  const info = spawnSync("hdiutil", ["info"], RUN_OPTIONS);
  if (info.status !== 0) throw new Error(`hdiutil info failed: status ${String(info.status)} ${info.stderr ?? ""}`);
  const prefixes = new Set([base, existsSync(base) ? realpathSync(base) : base].map((dir) => `${dir}${path.sep}`));
  const devices: string[] = [];
  for (const section of (info.stdout ?? "").split(/^=+$/m)) {
    const image = /^image-path\s*:\s*(.+)$/m.exec(section)?.[1]?.trim();
    if (image === undefined || ![...prefixes].some((prefix) => image.startsWith(prefix))) continue;
    const device = /^(\/dev\/disk\d+)\b/m.exec(section)?.[1];
    if (device === undefined) throw new Error(`hdiutil info lists ${image} without a device`);
    devices.push(device);
  }
  return devices;
}

/** Detaches and CONFIRMS it; the backing directory is removed only after that. Throws (and removes nothing) otherwise. */
export function detachCappedMount(capped: CappedMount): void {
  const problems: string[] = [];
  if (process.platform === "darwin") {
    const devices = new Set<string>(capped.device === undefined ? [] : [capped.device]);
    try {
      for (const device of attachedDevicesOf(capped.base)) devices.add(device);
    } catch (error) {
      problems.push(String(error));
    }
    for (const device of devices) {
      const detached = spawnSync("hdiutil", ["detach", device, "-force"], RUN_OPTIONS);
      if (detached.status !== 0) problems.push(`hdiutil detach ${device}: status ${String(detached.status)} ${detached.stderr ?? ""}`);
    }
    try {
      const still = attachedDevicesOf(capped.base);
      if (still.length > 0) problems.push(`hdiutil info still lists the image on ${still.join(", ")}`);
    } catch (error) {
      problems.push(String(error));
    }
  } else if (isMounted(capped.mount)) {
    const unmounted = spawnSync("umount", [capped.mount], RUN_OPTIONS);
    if (unmounted.status !== 0) problems.push(`umount: status ${String(unmounted.status)} ${unmounted.stderr ?? ""}`);
  }
  if (isMounted(capped.mount)) problems.push("the mount point is still a mount");
  if (problems.length > 0) throw new Error(`capped test filesystem NOT detached, left in place at ${capped.mount}: ${problems.join("; ")}`);
  rmSync(capped.base, { recursive: true, force: true });
}

/** What the filesystem itself left in a fresh mount (macOS creates hidden entries); the tests remove everything else. */
export function emptyRunRoot(mount: string): void {
  for (const name of readdirSync(mount)) rmSync(path.join(mount, name), { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------------------------
// The daemon's client (test side)
// ---------------------------------------------------------------------------------------------------------------

export const PAUSE_POINTS = ["after_admitted", "after_attach_sent", "after_session_done", "after_prover_started", "before_prover_gate", "after_bundle_rename", "after_bundle_ready", "after_failed", "after_removal"] as const;
export type PausePoint = (typeof PAUSE_POINTS)[number];

export interface DaemonEnv {
  readonly execDir: string;
  readonly runDir: string;
  readonly bin: string;
  readonly srs: string;
  readonly pin: string;
  readonly origin: string;
  readonly key: string;
  readonly viewsFile: string;
  readonly on?: boolean;
  readonly storage?: "capped" | "unbounded-local";
  readonly pauseAt?: PausePoint;
  readonly pauseDir?: string;
}

export interface Daemon {
  readonly child: ChildProcess;
  readonly ready: Promise<{ pid: number; report: { enabled: boolean; reasons: string[] } }>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  request(op: string, args?: Record<string, unknown>): Promise<unknown>;
  stdout(): string;
  kill(): Promise<void>;
}

export function startDaemon(options: DaemonEnv): Daemon {
  // A minimal environment: nothing of the test runner's own, and no name the worker service forbids.
  const env: Record<string, string> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["HOME"] ?? os.tmpdir(), TMPDIR: os.tmpdir(), NODE_ENV: "test", WKD_ROLE: "daemon",
    WKD_EXEC_DIR: options.execDir, WKD_RUN_DIR: options.runDir, WKD_BIN: options.bin, WKD_SRS: options.srs, WKD_PIN: options.pin, WKD_ORIGIN: options.origin, WKD_KEY: options.key,
    WKD_VIEWS: options.viewsFile, WKD_ON: options.on === false ? "0" : "1", WKD_STORAGE: options.storage ?? "capped",
    ...(options.pauseAt === undefined || options.pauseDir === undefined ? {} : { WKD_PAUSE_AT: options.pauseAt, WKD_PAUSE_DIR: options.pauseDir }),
  };
  const child = spawn(process.execPath, ["--import", "tsx", DAEMON], { cwd: REPO, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  let nextId = 1;
  const pending = new Map<number, (value: unknown) => void>();
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  child.stdin!.on("error", () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => child.once("exit", (code, signal) => done({ code, signal })));
  let onReady: (value: { pid: number; report: { enabled: boolean; reasons: string[] } }) => void = () => undefined;
  let onFail: (error: Error) => void = () => undefined;
  const ready = new Promise<{ pid: number; report: { enabled: boolean; reasons: string[] } }>((done, fail) => {
    onReady = done;
    onFail = fail;
  });
  ready.catch(() => undefined);
  let consumed = 0;
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    out += chunk;
    for (;;) {
      const end = out.indexOf("\n", consumed);
      if (end === -1) break;
      const line = out.slice(consumed, end);
      consumed = end + 1;
      if (line.startsWith("ready ")) onReady(JSON.parse(line.slice(6)) as { pid: number; report: { enabled: boolean; reasons: string[] } });
      else if (line.startsWith("failed ")) onFail(new Error(`daemon failed to start: ${line.slice(7)}`));
      else if (line.startsWith("answer ")) {
        const answer = JSON.parse(line.slice(7)) as { id: number; value: unknown };
        pending.get(answer.id)?.(answer.value);
        pending.delete(answer.id);
      }
    }
  });
  void exited.then((end) => onFail(new Error(`daemon exited before ready (${String(end.code)}/${String(end.signal)}): ${err}`)));
  return {
    child,
    ready,
    exited,
    stdout: () => out,
    request: (op, args = {}) =>
      new Promise((resolve) => {
        const id = nextId;
        nextId += 1;
        pending.set(id, resolve);
        child.stdin!.write(`${JSON.stringify({ id, op, ...args })}\n`);
      }),
    kill: async () => {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The daemon itself
// ---------------------------------------------------------------------------------------------------------------

function pausePoint(name: PausePoint): void {
  const env = process.env;
  if (env["NODE_ENV"] !== "test" || env["WKD_PAUSE_AT"] !== name) return;
  const dir = env["WKD_PAUSE_DIR"];
  if (dir === undefined || !path.isAbsolute(dir) || !existsSync(dir)) return;
  writeFileSync(path.join(dir, `${name}.paused`), `${process.pid}\n`);
  const cell = new Int32Array(new SharedArrayBuffer(4));
  // Blocks this thread — and so the whole process: no timer, socket or pending promise runs again — until it is killed.
  for (;;) Atomics.wait(cell, 0, 0);
}

async function daemonMain(): Promise<void> {
  const env = process.env;
  const need = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === "") throw new Error(`executor-kill-daemon: ${name} missing`);
    return value;
  };
  const say = (line: string): void => void process.stdout.write(`${line}\n`);
  const signer = signerFromPrivateKey(need("WKD_KEY"));
  const bounds: ExecutorBounds = executorBoundsV1();
  const storage = need("WKD_STORAGE") === "unbounded-local" ? "unbounded-local" : "capped";
  const config: ExecutorConfig = {
    on: need("WKD_ON") !== "0", witnessOrigins: [need("WKD_ORIGIN")], deliveryBin: need("WKD_BIN"), srsDat: need("WKD_SRS"), deliverySha256: need("WKD_PIN"),
    runDir: need("WKD_RUN_DIR"), executionDir: need("WKD_EXEC_DIR"), storage,
  };
  const viewsFile = need("WKD_VIEWS");
  const viewOf = (taskId: string): StoredTaskView | undefined => {
    try {
      return (JSON.parse(readFileSync(viewsFile, "utf8")) as Record<string, StoredTaskView>)[taskId];
    } catch {
      return undefined;
    }
  };
  const store = new ExecutionStore(config.executionDir, bounds, Date.now);
  // The store's own test seam: the bundle copy is published (renamed, the directory synced) and nothing after it is.
  store.crashAt = (point, name) => {
    if (point === "published" && name.endsWith(".bundle")) pausePoint("after_bundle_rename");
  };
  // The prover's gate, wrapped: when the runner is about to open it, the directory has taken the prover's token.
  const gated: typeof startGated = async (file, args, options) => {
    const run = await startGated(file, args, options);
    if (!args.includes("executor-prove")) return run;
    return {
      identity: run.identity,
      done: run.done,
      stop: () => run.stop(),
      openGate: () => {
        pausePoint("before_prover_gate");
        run.openGate();
      },
    };
  };
  const real = createRunner({ config, bounds, startGated: gated, confirmGroupGone, startForwarder, attach: attachGrantee, signText: (text) => signer.signText(text), address: signer.address, now: Date.now, killGraceMs: 300 });
  const runner: CallRunner = {
    run: async (call, on) => {
      pausePoint("after_admitted");
      return real.run(call, async (update) => {
        await on(update);
        if (update.at === "attach_sent") pausePoint("after_attach_sent");
        if (update.at === "session_done") pausePoint("after_session_done");
        if (update.at === "prover_started") pausePoint("after_prover_started");
      });
    },
    cleanup: async (record) => {
      if (record.state === "bundle_ready") pausePoint("after_bundle_ready");
      if (record.state === "failed") pausePoint("after_failed");
      const result = await real.cleanup(record);
      if (result === "done") pausePoint("after_removal");
      return result;
    },
    recover: (input) => real.recover(input),
    resolveByOperator: (input) => real.resolveByOperator(input),
    listRunRoot: () => real.listRunRoot(),
    binarySha256: () => real.binarySha256(),
  };
  const executor = new WorkerExecutor({ store, runner, sign: (text) => signer.signText(text), address: signer.address, config, now: Date.now, taskOf: viewOf, collectEveryMs: 0 });
  let report: { enabled: boolean; reasons: string[] };
  try {
    report = await executor.startup();
  } catch (error) {
    say(`failed ${error instanceof ExecutionStoreError ? error.code : "start_failed"}`);
    process.exit(3);
  }
  say(`ready ${JSON.stringify({ pid: process.pid, report })}`);
  const lines = createInterface({ input: process.stdin });
  lines.on("close", () => process.exit(0));
  for await (const line of lines) {
    const command = JSON.parse(line) as { id: number; op: string; input?: { taskId: string }; key?: string };
    void (async () => {
      let value: unknown;
      const view = command.input === undefined ? undefined : viewOf(command.input.taskId);
      if (command.op === "reserve") value = executor.reserve(command.input, view);
      else if (command.op === "execute") value = await executor.execute(command.input, view);
      else if (command.op === "state") value = executor.state(command.input, view);
      else if (command.op === "health") value = { enabled: executor.enabled(), health: executor.health(), reasons: executor.reasons() };
      else if (command.op === "resolve") value = await executor.resolve(command.key ?? "");
      else if (command.op === "idle") value = (await executor.idle(), "idle");
      say(`answer ${JSON.stringify({ id: command.id, value: value ?? null })}`);
    })();
  }
}

if (process.env["WKD_ROLE"] === "daemon" && process.argv[1] !== undefined && path.resolve(process.argv[1]) === DAEMON) {
  daemonMain().catch((error: unknown) => {
    process.stdout.write(`failed ${error instanceof Error && /^[a-z_ -]+$/i.test(error.message) ? error.message : "start_failed"}\n`);
    process.exit(1);
  });
}

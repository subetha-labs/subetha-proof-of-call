/**
 * Wiring of the witness gateway from the service's environment (D1-A: inside the live service process; D1-B:
 * standalone). Nothing here is started by importing it. No secret is configured here: the
 * Router facts read is authorized by each caller's own credentials (T3b).
 *
 *   WITNESS_ENABLED=1|0             global admission switch (default 0)
 *   WITNESS_ORIGIN                  e.g. https://witness.subethalabs.com
 *   WITNESS_ROUTER_RECIPIENT        EIP-55 address of the witness Router's inbound recipient
 *   WITNESS_DATA_DIR                execution store (in the unit's ReadWritePaths=)
 *   WITNESS_TMP_DIR                 per-execution directories (RuntimeDirectory=proof-of-call-witness, tmpfs)
 *   WITNESS_CAPACITY                tickets (default 2)
 *   WITNESS_ROUTER_FACTS_PORT       the witness Router's loopback facts listener (its ROUTER_PRIVATE_FACTS_PORT, T3b)
 *   WITNESS_SLOT_PRINCIPALS         JSON {principalId: sha256(token)} allowed to reserve slots (optional)
 *   WITNESS_CATALOGUE_FILE          the versioned catalogue of enabled zkTLS profiles (JSON)
 *   WITNESS_EXECUTOR_VERSION        reported executor version
 *   SUBETHA_ZKTLS_DELIVERY_BIN / SUBETHA_ZKTLS_SRS_DAT   the lab binary and the SRS file
 *
 * Requester-executor mode: Verifier sessions (specs/requester-executor-design.md 4, 7, 11). All of these are read at
 * start, except the CONTENT of the pause file, which is read at every admission.
 *
 *   WITNESS_REQUESTER_EXECUTOR      the stage: `0` (default, also when unset) = off, a new attach answers 503 mode_off;
 *                                   `restricted` = a session only for a payer on the allow-list below (everyone else
 *                                   503 mode_off), the mode published under `modesRestricted`; `1` = generally
 *                                   available, published under `modes`. Any other value refuses to start. The view
 *                                   read and existing records are served at every stage.
 *   WITNESS_REQUESTER_EXECUTOR_PAYERS   the ONE allow-list, for the restricted mode and for restricted profiles.
 *                                   FORMAT: EIP-55 addresses (mixed-case checksum, `0x` + 40 hex) separated by commas;
 *                                   spaces around an entry are ignored; no quotes, no JSON; at most 64, no
 *                                   duplicates. Unset or empty = nobody. An entry that is not a valid EIP-55 address
 *                                   (an all-lower-case address included) refuses to start. PUBLISHED as
 *                                   `restricted.payers` by GET /v1/witness whenever a restriction applies.
 *   WITNESS_RESTRICTED_PROFILES     Router profile ids whose NEW sessions and NEW executions need a payer on that
 *                                   list, whatever the stage (a refused execution answers 503 admission_off).
 *                                   FORMAT: profile ids (1 to 64 of A-Z a-z 0-9 . _ -) separated by commas; spaces
 *                                   around an entry are ignored; at most 64, no duplicates. Unset or empty = none.
 *                                   Published as `restricted.profiles`.
 *   WITNESS_VERIFIER_SESSIONS       concurrent Verifier sessions in total, 1..16 (default 2 = the Router's places)
 *   WITNESS_SESSION_MAX_BYTES       optional: a lower cap of the bytes forwarded per direction per session, 1 to
 *                                   8388608 (the protocol's 8 MiB, the default); a higher value refuses to start.
 *                                   The idle timeout (30 s) and the buffering bound (256 KiB) are not configurable.
 *   WITNESS_SESSION_PAUSE_FILE      optional: the path of the PAUSE FILE of session admission. The gateway reads the
 *                                   file at the start of every attach and for every GET /v1/witness; nothing is
 *                                   cached, so it needs no restart, survives restarts, and its effect ends only when
 *                                   the file is removed.
 *                                     no file                  normal operation.
 *                                     content `withdraw`       exactly these eight bytes, or followed by exactly ONE
 *                                                              line feed (`printf 'withdraw\n'`): GET /v1/witness
 *                                                              stops offering the mode (published as at stage 0);
 *                                                              sessions are still admitted as the stage says.
 *                                     anything else            = `pause` (fail closed): the content `pause`, any other
 *                                                              content (nothing is trimmed: a leading or trailing
 *                                                              space, a carriage return or a second line feed after
 *                                                              `withdraw` is `pause`), an empty file, a path that
 *                                                              exists but cannot be read. As `withdraw`, AND a new
 *                                                              attach is refused 503 mode_off before anything is
 *                                                              looked up.
 *                                   In both states the view read, every attached stream and every attach whose
 *                                   COMPLETE header block was accepted before the file changed continue. Write the
 *                                   file by renaming a complete temporary file onto the path (an empty file is
 *                                   `pause`).
 *                                   What counts as an admission in progress: a request from its complete header block
 *                                   until its authentication has settled (also after the 15 s budget answered it) and
 *                                   its dial is over. A connection whose header block is still incomplete is NOT
 *                                   counted and does not hold a drain: it has claimed nothing — if the service restarts
 *                                   under it the requester sees a failed connection and its view read answers
 *                                   404 session_not_found; if it completes under `pause` it is refused.
 *   WITNESS_CATALOGUE_FILE and WITNESS_RESTRICTED_PROFILES must agree: the profile ids of the catalogue's `inbound`
 *                                   entries marked `"restricted": true` must be exactly the ids in
 *                                   WITNESS_RESTRICTED_PROFILES (as sets). Otherwise the witness refuses to start.
 *   WITNESS_SESSION_STATUS_PORT     optional: a port on 127.0.0.1 for the DRAIN-COMPLETE read. Its own listener, bound
 *                                   to 127.0.0.1 only, never a route of the witness listener (which the reverse proxy
 *                                   reaches). Read it on the host:
 *                                     curl -s http://127.0.0.1:<port>/v1/session-drain
 *                                   answers JSON, counts and fixed codes only:
 *                                     { "pause": "none"|"withdraw"|"pause", "stage": "off"|"restricted"|"on",
 *                                       "admissionsInProgress": n,   attach requests accepted and not yet answered or
 *                                                                    attached (from the upgrade request through
 *                                                                    authentication and the dial)
 *                                       "activeSessions": n,         attached sessions not yet fully closed and recorded
 *                                       "drainComplete": true|false, pause is `pause` AND both counts are 0
 *                                       "ended": {reason: n}, "refused": {code: n} }   since this process started
 *                                   Only `"drainComplete": true` ends a drain. A request with another Host, with a
 *                                   forwarding header, or for another path is answered 404. If the port is set and
 *                                   cannot be opened, the witness does not start (and gives its owner lock back). The
 *                                   listener is closed when the gateway stops.
 *
 * Worker-executor mode: execution grants (specs/worker-executor-design.md 5). Read at start, except the content of
 * the pause file, which is read at every registration, every grantee attach and every GET /v1/witness.
 *
 *   WITNESS_WORKER_EXECUTOR         the stage, for NEW registrations (POST /v1/verifier-grants) and NEW grantee attaches:
 *                                   `0` (default, also when unset or empty) = off: both answer 503 mode_off (after
 *                                   the caller was authenticated); GET /v1/witness does not name the mode (its
 *                                   `disclosures.workerExecutor` is published at every stage, 0 included).
 *                                   `restricted` = only for purchases whose PAYER (as the Router's facts name it) is on
 *                                   WITNESS_REQUESTER_EXECUTOR_PAYERS — the ONE allow-list, shared with the
 *                                   requester-executor mode and the restricted profiles: a payer listed there is
 *                                   admitted by every mode at stage `restricted`. Everyone else 503 mode_off, after
 *                                   authentication. The grantee (the worker's key) needs no listing. Published under
 *                                   `modesRestricted` and `restricted.modes`.
 *                                   `1` = generally available, published under `modes`. ACCEPTED ONLY WHILE the
 *                                   release's body-privacy state (`BODY_PRIVACY_STATE`, packages/protocol/src/
 *                                   execution-grant.ts) is "demonstrated" (WO-2: the public stage is closed while it
 *                                   is inconclusive or contrary); otherwise the witness refuses to start.
 *                                   Any other value refuses to start (the whole witness — as an invalid
 *                                   WITNESS_REQUESTER_EXECUTOR does; the message names the variable, never the value).
 *                                   At every stage: registrations on record, an identical registration's retrieval and
 *                                   the owner's GET /v1/verifier-grants/{paymentId} are served, also for a payer taken
 *                                   off the list; `verifierGrants` (the published limits of design 5.4) is in
 *                                   GET /v1/witness. Restricted profiles (WITNESS_RESTRICTED_PROFILES) apply to this
 *                                   mode as to sessions, whatever its stage.
 *   WITNESS_SESSION_PAUSE_FILE      the SAME pause file governs this mode, with the same two steps: `withdraw` — the
 *                                   description stops offering `worker-executor` (published as at stage 0), while
 *                                   registrations and grantee attaches of purchases already made are still admitted;
 *                                   `pause` — as `withdraw`, and new registrations and new grantee attaches answer
 *                                   503 mode_off (after authentication). The view read, an identical registration's
 *                                   retrieval and streams already admitted — including an attach in progress — go on.
 *   WITNESS_SESSION_STATUS_PORT     the drain read counts grantee attaches (from their complete header block through
 *                                   authentication and dial) in `admissionsInProgress` and grantee sessions in
 *                                   `activeSessions`, with the payer ones. A registration in flight is not counted
 *                                   (it claims nothing and holds no capacity). Its `stage` is the requester-executor
 *                                   mode's. Before `pause`, wait 180 s (the session deadline) after `withdraw` was
 *                                   confirmed, so that every registered grant has attached or lapsed.
 *
 * The registration store `<WITNESS_DATA_DIR>/grants` is opened at start, after the execution store (which creates the
 * data directory); if it cannot be opened the witness starts without it — the mode off at every stage
 * (`grant_mode_off` with reason `grant_store_unavailable` in the start log; not offered by GET /v1/witness), the grant
 * routes refusing, everything else unaffected. Registrations on record are read back at every start; the owners'
 * credentials for grantee attaches are in memory only and do not survive a restart (a grantee attaching after a
 * restart gets 503 final_order_unavailable).
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { BODY_PRIVACY_STATE, type BodyPrivacyState } from "../../packages/protocol/src/execution-grant.js";
import { isChecksumAddress } from "../../packages/protocol/src/witness.js";
import { MAX_SESSION_BYTES_EACH_WAY } from "../../packages/protocol/src/verifier-session.js";

import { envValue } from "../../packages/runtime/src/lab.js";
import { cgroupContainment, currentBootId, pidAlive, type ContainmentCheck } from "./containment.js";
import { ExecutorRunner } from "./executor.js";
import path from "node:path";

import { restrictionsAgree, WitnessGateway, type RequesterExecutorStage, type WorkerExecutorStage } from "./gateway.js";
import { GrantStore } from "./grant-store.js";
import { httpRouterFacts, type WitnessRouterFacts } from "./router-facts.js";
import { FifoScheduler } from "./scheduler.js";
import { ExecutionStore } from "./store.js";

export type Env = Readonly<Record<string, string | undefined>>;

export interface BuiltWitness {
  readonly gateway: WitnessGateway;
  readonly scheduler: FifoScheduler;
  /** `WITNESS_SESSION_STATUS_PORT`: the loopback port of the drain-complete read; `startShared` opens it. */
  readonly sessionStatusPort?: number;
}

export const SESSION_DRAIN_PATH = "/v1/session-drain";
const FORWARDING_HEADERS: readonly string[] = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"];

/**
 * The drain-complete read (design 11, O-2). Rule: `GET /v1/session-drain`, from a loopback peer, with the Host of
 * this very listener (`127.0.0.1:<port>` or `localhost:<port>`) and without any forwarding header — so a reverse
 * proxy pointed at it by mistake serves nothing; anything else is 404. The answer is `gateway.sessionDrainStatus()`:
 * counts and fixed codes, no id, address or header of any caller.
 */
export function sessionStatusHandler(gateway: WitnessGateway, port: () => number): (req: IncomingMessage, res: ServerResponse) => void {
  const send = (res: ServerResponse, status: number, body: unknown): void => {
    const bytes = Buffer.from(JSON.stringify(body));
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(bytes.length), "cache-control": "no-store" });
    res.end(bytes);
  };
  return (req, res) => {
    const peer = req.socket.remoteAddress ?? "";
    const loopbackPeer = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
    const host = typeof req.headers.host === "string" ? req.headers.host : "";
    const ownHost = host === `127.0.0.1:${port()}` || host === `localhost:${port()}`;
    const forwarded = FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined);
    if (!loopbackPeer || !ownHost || forwarded || req.method !== "GET" || req.url !== SESSION_DRAIN_PATH) {
      send(res, 404, { error: "not_found" });
      return;
    }
    try {
      send(res, 200, gateway.sessionDrainStatus());
    } catch {
      send(res, 500, { error: "internal" });
    }
  };
}

/** Opens the drain-complete listener on 127.0.0.1 (never another address). Port 0 picks a free port (tests). */
export function startSessionStatusServer(gateway: WitnessGateway, port: number): Promise<Server> {
  let bound = port;
  const server = createServer(sessionStatusHandler(gateway, () => bound));
  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.maxHeadersCount = 32;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address !== null) bound = address.port;
      // The listener does not keep the process alive on its own.
      server.unref();
      resolve(server);
    });
  });
}

/** Closes the drain-status listener and every connection on it; resolves when the port is free. */
export function closeSessionStatusServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/** A comma-separated list: entries trimmed, empty entries dropped (so an empty value is an empty list). */
function listOf(text: string | undefined): string[] {
  return (text ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/**
 * Startup for D1-A, where the scheduler is shared with the live service's lab steps: containment check, owner lock and
 * restart recovery (`gateway.start()`, design 5.3). Unless that succeeds, the shared scheduler is FENCED: nothing more
 * runs through it — no witness job, and no live lab step either — because a process of a previous instance (or
 * another owner of the store) may still be alive next to it. The caller then also mounts no listener and starts no
 * maintenance (which would write to a store this process does not own). An operator looks, fixes, and restarts.
 */
export async function startShared(built: BuiltWitness): Promise<{ readonly ok: true; readonly recovered: Readonly<Record<string, number>> } | { readonly ok: false; readonly reason: string }> {
  try {
    const started = await built.gateway.start();
    if (!started.ok) {
      built.scheduler.fence();
      return started;
    }
    if (built.sessionStatusPort !== undefined) {
      // Configured and not available: an operator could not verify a drain. Refuse rather than run without it.
      let server: Server;
      try {
        server = await startSessionStatusServer(built.gateway, built.sessionStatusPort);
      } catch {
        // Startup rollback: what `start()` took (the owner lock) is given back; nothing of this instance stays.
        built.scheduler.fence();
        await built.gateway.stop().catch(() => undefined);
        return { ok: false, reason: "session_status_listener_failed" };
      }
      // The listener lives exactly as long as its gateway: `gateway.stop()` closes it, so the port is free again and
      // nothing keeps answering for a gateway that has stopped.
      built.gateway.onStop(() => closeSessionStatusServer(server));
    }
    return started;
  } catch {
    built.scheduler.fence();
    return { ok: false, reason: "recovery_failed" };
  }
}

/**
 * Builds the gateway from the environment. Throws with a fixed message (naming the variable, never its value).
 * `seams.bodyPrivacyState` is a test seam: the body-privacy state the stage check and the description use (default and
 * production value: the release's `BODY_PRIVACY_STATE`).
 */
export function witnessFromEnv(env: Env, seams: { readonly facts?: WitnessRouterFacts; readonly containment?: ContainmentCheck; readonly scheduler?: FifoScheduler; readonly onFatal?: (reason: string) => void; readonly bodyPrivacyState?: BodyPrivacyState } = {}): BuiltWitness {
  const need = (name: string): string => {
    const value = envValue(env, name);
    if (value === undefined) throw new Error(`witness: set ${name}`);
    return value;
  };
  const capacity = Number(envValue(env, "WITNESS_CAPACITY") ?? "2");
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 8) throw new Error("witness: WITNESS_CAPACITY must be 1..8");
  const requesterExecutorText = envValue(env, "WITNESS_REQUESTER_EXECUTOR") ?? "0";
  const stages: Readonly<Record<string, RequesterExecutorStage>> = { "0": "off", restricted: "restricted", "1": "on" };
  const requesterExecutor = Object.hasOwn(stages, requesterExecutorText) ? stages[requesterExecutorText] : undefined;
  if (requesterExecutor === undefined) throw new Error("witness: WITNESS_REQUESTER_EXECUTOR must be 0, restricted or 1");
  // The worker-executor stage (design 5.5): the same three values, refused in the same way. The public stage needs
  // the body-privacy state "demonstrated" (WO-2, design 5.5's last bullet): before it, `1` refuses to start.
  const workerExecutorText = envValue(env, "WITNESS_WORKER_EXECUTOR") ?? "0";
  const workerStages: Readonly<Record<string, WorkerExecutorStage>> = { "0": "off", restricted: "restricted", "1": "on" };
  const workerExecutor = Object.hasOwn(workerStages, workerExecutorText) ? workerStages[workerExecutorText] : undefined;
  if (workerExecutor === undefined) throw new Error("witness: WITNESS_WORKER_EXECUTOR must be 0, restricted or 1");
  const bodyPrivacyState = seams.bodyPrivacyState ?? BODY_PRIVACY_STATE;
  if (workerExecutor === "on" && bodyPrivacyState !== "demonstrated") throw new Error("witness: WITNESS_WORKER_EXECUTOR must be 0 or restricted while the body-privacy state is not demonstrated");
  const requesterExecutorPayers = listOf(envValue(env, "WITNESS_REQUESTER_EXECUTOR_PAYERS"));
  if (requesterExecutorPayers.length > 64 || !requesterExecutorPayers.every((payer) => isChecksumAddress(payer)) || new Set(requesterExecutorPayers).size !== requesterExecutorPayers.length) {
    throw new Error("witness: WITNESS_REQUESTER_EXECUTOR_PAYERS must be at most 64 distinct EIP-55 addresses separated by commas");
  }
  const restrictedProfiles = listOf(envValue(env, "WITNESS_RESTRICTED_PROFILES"));
  if (restrictedProfiles.length > 64 || !restrictedProfiles.every((profile) => /^[A-Za-z0-9._-]{1,64}$/.test(profile)) || new Set(restrictedProfiles).size !== restrictedProfiles.length) {
    throw new Error("witness: WITNESS_RESTRICTED_PROFILES must be at most 64 distinct profile ids separated by commas");
  }
  const maxBytesText = envValue(env, "WITNESS_SESSION_MAX_BYTES");
  const sessionMaxBytesEachWay = maxBytesText === undefined ? undefined : Number(maxBytesText);
  if (sessionMaxBytesEachWay !== undefined && (!/^[0-9]{1,7}$/.test(maxBytesText!) || sessionMaxBytesEachWay < 1 || sessionMaxBytesEachWay > MAX_SESSION_BYTES_EACH_WAY)) {
    throw new Error("witness: WITNESS_SESSION_MAX_BYTES must be 1..8388608");
  }
  const sessionPauseFile = envValue(env, "WITNESS_SESSION_PAUSE_FILE");
  if (sessionPauseFile !== undefined && !path.isAbsolute(sessionPauseFile)) throw new Error("witness: WITNESS_SESSION_PAUSE_FILE must be an absolute path");
  const statusPortText = envValue(env, "WITNESS_SESSION_STATUS_PORT");
  const sessionStatusPort = statusPortText === undefined ? undefined : Number(statusPortText);
  if (sessionStatusPort !== undefined && (!/^[0-9]{1,5}$/.test(statusPortText!) || sessionStatusPort < 1 || sessionStatusPort > 65535)) throw new Error("witness: WITNESS_SESSION_STATUS_PORT must be a port number");
  const verifierSessionsText = envValue(env, "WITNESS_VERIFIER_SESSIONS") ?? "2";
  const verifierSessions = Number(verifierSessionsText);
  if (!/^[0-9]{1,2}$/.test(verifierSessionsText) || !Number.isSafeInteger(verifierSessions) || verifierSessions < 1 || verifierSessions > 16) throw new Error("witness: WITNESS_VERIFIER_SESSIONS must be 1..16");
  let slotPrincipals: Record<string, string> = {};
  const slotText = envValue(env, "WITNESS_SLOT_PRINCIPALS");
  if (slotText !== undefined) {
    const parsed = JSON.parse(slotText) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.values(parsed).every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))) throw new Error("witness: WITNESS_SLOT_PRINCIPALS must map principal ids to sha256 hex");
    slotPrincipals = parsed as Record<string, string>;
  }
  const catalogueFile = envValue(env, "WITNESS_CATALOGUE_FILE");
  const catalogue = catalogueFile === undefined ? { version: "none", profiles: [] } : (JSON.parse(readFileSync(catalogueFile, "utf8")) as unknown);
  if (!restrictionsAgree(catalogue, restrictedProfiles)) {
    throw new Error("witness: WITNESS_RESTRICTED_PROFILES must name exactly the profile ids of the catalogue's inbound entries marked restricted");
  }

  const scheduler = seams.scheduler ?? new FifoScheduler({ capacity });
  const store = new ExecutionStore(need("WITNESS_DATA_DIR"));
  // The registration store of the worker-executor mode, AFTER the execution store: that one creates the data
  // directory, this one requires it to exist, creates only `grants/` in it and syncs both directories. If that
  // cannot be done (a file in its place, a directory that is not a real directory or cannot be used, a failed
  // directory sync) the witness STARTS all the same: the worker-executor mode is off for this process with the
  // named reason `grant_store_unavailable` (logged at start as `grant_mode_off`; `gateway.grantTrouble`), every
  // grant route fails closed, and payer sessions and witness executions do not depend on it.
  let grants: GrantStore | undefined;
  try {
    grants = new GrantStore(store.dataDir);
  } catch {
    // Never the error itself: it may name a path.
    grants = undefined;
  }
  let gateway: WitnessGateway | undefined;
  const runner = new ExecutorRunner({
    lab: { file: need("SUBETHA_ZKTLS_DELIVERY_BIN"), srsFile: need("SUBETHA_ZKTLS_SRS_DAT") },
    version: envValue(env, "WITNESS_EXECUTOR_VERSION") ?? "unknown",
    onCleanupFailure: () => gateway?.cleanupFailed(),
  });
  const facts =
    seams.facts ??
    httpRouterFacts({ factsPort: Number(need("WITNESS_ROUTER_FACTS_PORT")) });
  gateway = new WitnessGateway({
    config: {
      origin: need("WITNESS_ORIGIN"),
      routerRecipient: need("WITNESS_ROUTER_RECIPIENT"),
      runDir: need("WITNESS_TMP_DIR"),
      enabled: envValue(env, "WITNESS_ENABLED") === "1",
      capacity,
      catalogue,
      slotPrincipals,
      requesterExecutor,
      requesterExecutorPayers,
      restrictedProfiles,
      verifierSessions,
      ...(sessionMaxBytesEachWay === undefined ? {} : { sessionMaxBytesEachWay }),
      ...(sessionPauseFile === undefined ? {} : { sessionPauseFile }),
      workerExecutor,
    },
    store,
    ...(seams.bodyPrivacyState === undefined ? {} : { bodyPrivacyState: seams.bodyPrivacyState }),
    ...(grants === undefined ? { grantStoreUnavailable: true } : { grants }),
    facts,
    scheduler,
    runner,
    containment: seams.containment ?? cgroupContainment(),
    owner: { pid: process.pid, bootId: currentBootId() },
    pidAlive,
    log: (event, fields) => process.stdout.write(`${JSON.stringify({ witness: event, ...(fields ?? {}) })}\n`),
    // Fatal: exit so systemd kills the whole control group and restarts the unit into recovery (4.6, 5.3).
    onFatal: seams.onFatal ?? (() => setImmediate(() => process.exit(70))),
  });
  return { gateway, scheduler, ...(sessionStatusPort === undefined ? {} : { sessionStatusPort }) };
}

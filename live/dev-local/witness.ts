/**
 * ==========================================================================================================
 *  LOCAL DEVELOPMENT ONLY: CONTAINMENT CHECK REPLACED.
 *
 *  This launcher starts the witness gateway on a developer Mac. The production containment check (design 5.3
 *  step 1: `/proc/self/cgroup` and the unit's `cgroup.procs`) cannot run on macOS and fails closed there, so it is
 *  REPLACED here by a check that always passes. Nothing then confirms that no process of a previous instance is
 *  alive before restart recovery runs: stop the previous launcher (and its delivery children) yourself before
 *  starting a new one. Never use this file on a host, never with a public origin.
 * ==========================================================================================================
 *
 *   live/dev-local/run.sh start witness
 *
 * (`run.sh` validates the env file in its strict NAME=value format and starts this launcher in the background
 * through `env -i` with exactly those pairs and a pid file. The env file is never sourced.)
 *
 * Mirrors the production wiring of live/src/main.ts (`witnessOf` + `startWitness` + `startWitnessServer`) without
 * the live demo service around it. Reads the variables of witness/src/main.ts plus:
 *   WITNESS_PORT           the gateway's listener (required)
 *   WITNESS_HOST           default 127.0.0.1; must be loopback
 *   WITNESS_ALLOWED_HOSTS  default: the host of WITNESS_ORIGIN and 127.0.0.1:<WITNESS_PORT>; every entry must name a
 *                          loopback host (127.0.0.1, localhost or [::1]), with or without a port
 * Refuses to start unless WITNESS_ORIGIN is an http origin on a loopback host and every allowed Host is a loopback
 * host: the replaced containment check must never sit behind a public origin, a tunnel or a proxy that forwards a
 * public Host header.
 */
import { startWitnessServer } from "../../witness/src/http.js";
import { startShared, witnessFromEnv } from "../../witness/src/main.js";

const log = (line: string): void => void process.stderr.write(`${line}\n`);
/** URL hostnames of loopback (WHATWG `URL.hostname` keeps the brackets of an IPv6 address). */
const LOOPBACK_HOSTNAMES: readonly string[] = ["127.0.0.1", "localhost", "[::1]"];
const BANNER ="witness (dev-local): LOCAL DEVELOPMENT ONLY - containment check replaced (always ok); not for any host";

function fail(message: string): never {
  log(`witness (dev-local): ${message}`);
  process.exit(2);
}

async function main(): Promise<void> {
  log(BANNER);
  const env = process.env;
  const portText = (env["WITNESS_PORT"] ?? "").trim();
  const port = Number(portText);
  if (!/^[0-9]{1,5}$/.test(portText) || !Number.isSafeInteger(port) || port < 1 || port > 65535) fail("set WITNESS_PORT to a port number");
  const host = (env["WITNESS_HOST"] ?? "").trim() || "127.0.0.1";
  if (!(host === "127.0.0.1" || host === "::1" || host === "localhost")) fail("WITNESS_HOST must be a loopback address");
  let origin: URL;
  try {
    origin = new URL((env["WITNESS_ORIGIN"] ?? "").trim());
  } catch {
    fail("set WITNESS_ORIGIN");
  }
  if (origin.protocol !== "http:" || !LOOPBACK_HOSTNAMES.includes(origin.hostname)) {
    fail("WITNESS_ORIGIN must be an http origin on a loopback host (this launcher replaces the containment check)");
  }
  const listed = (env["WITNESS_ALLOWED_HOSTS"] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  for (const entry of listed) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(`http://${entry}`);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || parsed.host !== entry.toLowerCase() || !LOOPBACK_HOSTNAMES.includes(parsed.hostname)) {
      fail("every WITNESS_ALLOWED_HOSTS entry must be a loopback host[:port] (this launcher replaces the containment check)");
    }
  }
  const allowedHosts = listed.length > 0 ? listed : [...new Set([origin.host, `127.0.0.1:${port}`])];

  let built: ReturnType<typeof witnessFromEnv>;
  try {
    // THE REPLACEMENT: the containment seam the tests use. Everything else is the production builder.
    built = witnessFromEnv(env, { containment: () => ({ ok: true }) });
  } catch (error) {
    fail(error instanceof Error && error.message.startsWith("witness: ") ? error.message.slice("witness: ".length) : "the configuration could not be read");
  }

  const started = await startShared(built);
  if (!started.ok) fail(`refused to start (${started.reason})`);
  log(`witness (dev-local): started (recovered: ${JSON.stringify(started.recovered)})`);

  let server: Awaited<ReturnType<typeof startWitnessServer>>;
  try {
    server = await startWitnessServer(built.gateway, { host, port, allowedHosts });
  } catch {
    await built.gateway.stop().catch(() => undefined);
    fail("the listener could not be opened (port in use?)");
  }
  log(`witness (dev-local): listening on ${host}:${port}${built.gateway.admissionOn ? "" : " (admission off)"}; allowed hosts ${allowedHosts.join(",")}`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    log("witness (dev-local): stopping (no new admission; admitted executions drain)");
    void built.gateway
      .stop()
      .catch(() => undefined)
      .then(() => new Promise<void>((resolve) => server.close(() => resolve())))
      .then(() => process.exit(0));
    setTimeout(() => process.exit(0), 200_000).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

void main();

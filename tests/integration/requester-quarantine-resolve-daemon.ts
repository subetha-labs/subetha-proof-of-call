/**
 * CR5 (specs/requester-quarantine-resolve.md, Q-10): `poc quarantine-resolve` as its OWN OS process, for the
 * real-kill tests of `requester-quarantine-resolve.test.ts`. Two things in one file:
 *
 * 1. THE PROCESS, run with `node --import tsx <this file>` (only when `RQ_DATA` is set and this file is the entry
 *    point). It runs the command exactly as the toolkit runs it, in one of two ways:
 *      RQ_MODE=cli    the toolkit's own `main(["quarantine-resolve", <task>, "--data-dir", <data>], env)` — the same
 *                     call `poc` makes (`packages/toolkit/src/cli.ts`, `start()`); the clock is the system clock;
 *      RQ_MODE=clock  `runQuarantineResolve(<data>, <task>, undefined, print, { transport: { now } })` — the function
 *                     `main` calls, with ONE difference: the transport's clock is the test world's virtual clock,
 *                     passed as the fixed value RQ_NOW (the deadlines of the E1 world are virtual; with the system
 *                     clock every `session_done` call would be past its attest deadline). Nothing else is injected:
 *                     the real lock module, the real recovery check, the real process list.
 *    Pause points: NODE_ENV=test, POC_TEST_PAUSE_AT, POC_TEST_PAUSE_DIR (`packages/runtime/src/test-pause.ts`, the
 *    transport's `QUARANTINE_PAUSE_POINTS`): the process writes `<dir>/<name>.paused` and blocks until it is killed.
 *
 *    NO NETWORK (CR-17), observed from outside the code under test: before the command's modules are loaded, these
 *    entry points are replaced by a guard that appends one line to the file RQ_NET and throws:
 *      - `net`: `connect`, `createConnection`, `Socket.prototype.connect` (every TCP or IPC connect goes through it);
 *      - `tls.connect`; `http`, `https`: `request`, `get`; `http2.connect`; `dgram.createSocket`;
 *      - `dns` and `dns/promises` GENERICALLY: every exported function (lookups, every `resolve*`, `reverse`, …)
 *        except the `Resolver` classes, and every method of both `Resolver` prototypes (so a `Resolver` instance is
 *        guarded too);
 *      - the globals `fetch` and `WebSocket`.
 *    The test reads that file; it does not exist when nothing was attempted. NOT covered: a network access made by a
 *    child process (the command starts only the process listing, `ps`, which opens no socket) or through a native
 *    addon (the command loads none). RQ_MODE=probe runs no command: it tries every guarded family once and prints
 *    whether it was refused (the guard's own positive twin, so that "nothing was recorded" means something).
 *
 *    Output: the command's lines on stdout, then `exit <code>`; the process exits with that code. A hard deadline ends
 *    a process that is not paused (exit 9); a process blocked at a pause point is killed by the test.
 *
 * 2. WHAT THE TEST SHARES: `startResolver`, which starts that process and gives its exit, its lines and its output.
 *    Nothing below runs on import.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RESOLVER_DAEMON = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(RESOLVER_DAEMON), "../..");
/** A resolver process that has not ended by itself by then is killed by the test process. */
export const RESOLVER_DEADLINE_MS = 90_000;
/** The process's own hard deadline (not while it is blocked at a pause point). */
const OWN_DEADLINE_MS = 80_000;

// ---------------------------------------------------------------------------------------------------------------
// Shared: starting the process from a test
// ---------------------------------------------------------------------------------------------------------------

export interface ResolverOptions {
  readonly dataDir: string;
  readonly taskId: string;
  /** `clock` with this virtual time, or the toolkit's own `main` (system clock) when absent. */
  readonly now?: number;
  readonly pauseAt?: string;
  readonly pauseDir?: string;
  /** Where the network guard writes (one line per attempt). */
  readonly netFile: string;
  /** Instead of the command: try each way out once (the guard's positive twin). */
  readonly probe?: boolean;
}

export interface ResolverProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  ended(): boolean;
  /** The command's lines (stdout, without the final `exit` line). */
  lines(): string[];
  output(): string;
}

export function startResolver(options: ResolverOptions): ResolverProcess {
  const env: Record<string, string | undefined> = { ...process.env, NODE_ENV: "test", RQ_DATA: options.dataDir, RQ_TASK: options.taskId, RQ_NET: options.netFile, RQ_MODE: options.probe === true ? "probe" : options.now === undefined ? "cli" : "clock" };
  for (const name of Object.keys(env)) if (name.startsWith("KILL_") || name.startsWith("POC_")) delete env[name];
  delete env["RQ_NOW"];
  if (options.now !== undefined) env["RQ_NOW"] = String(options.now);
  if (options.pauseAt !== undefined) {
    env["POC_TEST_PAUSE_AT"] = options.pauseAt;
    env["POC_TEST_PAUSE_DIR"] = options.pauseDir;
  }
  const child = spawn(process.execPath, ["--import", "tsx", RESOLVER_DAEMON], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const deadline = setTimeout(() => child.kill("SIGKILL"), RESOLVER_DEADLINE_MS);
  let out = "";
  let err = "";
  let ended = false;
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (err += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
    child.once("error", () => done({ code: null, signal: null }));
  }).finally(() => {
    ended = true;
    clearTimeout(deadline);
  });
  return {
    child,
    pid: child.pid ?? -1,
    exited,
    ended: () => ended,
    lines: () => out.split("\n").filter((line) => line.length > 0 && !line.startsWith("exit ")),
    output: () => `${out}\n${err}`,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The process
// ---------------------------------------------------------------------------------------------------------------

/** Replaces every way to the network with a guard that records the attempt and throws. */
function guardNetwork(netFile: string): void {
  const require = createRequire(import.meta.url);
  const refuse = (what: string) =>
    function refused(): never {
      appendFileSync(netFile, `${what}\n`);
      throw new Error(`network access refused (${what})`);
    };
  const net = require("node:net") as Record<string, unknown> & { Socket: { prototype: Record<string, unknown> } };
  net["connect"] = refuse("net.connect");
  net["createConnection"] = refuse("net.createConnection");
  net.Socket.prototype["connect"] = refuse("net.Socket.connect");
  const tls = require("node:tls") as Record<string, unknown>;
  tls["connect"] = refuse("tls.connect");
  for (const name of ["node:http", "node:https"]) {
    const module = require(name) as Record<string, unknown>;
    module["request"] = refuse(`${name.slice(5)}.request`);
    module["get"] = refuse(`${name.slice(5)}.get`);
  }
  const http2 = require("node:http2") as Record<string, unknown>;
  http2["connect"] = refuse("http2.connect");
  const dgram = require("node:dgram") as Record<string, unknown>;
  dgram["createSocket"] = refuse("dgram.createSocket");
  // The whole `dns` surface, generically: every exported function but the `Resolver` class, and every method along
  // the `Resolver` prototype chains (instances are guarded through them).
  const dns = require("node:dns") as Record<string, unknown>;
  const dnsPromises = require("node:dns/promises") as Record<string, unknown>;
  for (const [module, prefix] of [
    [dns, "dns"],
    [dnsPromises, "dns.promises"],
  ] as const) {
    for (const name of Object.keys(module)) {
      if (name === "Resolver" || name === "promises" || typeof module[name] !== "function") continue;
      module[name] = refuse(`${prefix}.${name}`);
    }
    for (let proto = (module["Resolver"] as { prototype: object }).prototype; proto !== null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object) {
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === "constructor" || typeof Object.getOwnPropertyDescriptor(proto, name)?.value !== "function") continue;
        (proto as Record<string, unknown>)[name] = refuse(`${prefix}.Resolver.${name}`);
      }
    }
  }
  (globalThis as Record<string, unknown>)["fetch"] = refuse("fetch");
  (globalThis as Record<string, unknown>)["WebSocket"] = refuse("WebSocket");
  // ESM named imports of the built-ins see the guards too.
  syncBuiltinESMExports();
}

async function main(): Promise<void> {
  const env = process.env;
  setTimeout(() => process.exit(9), OWN_DEADLINE_MS).unref();
  const dataDir = env["RQ_DATA"]!;
  const taskId = env["RQ_TASK"]!;
  guardNetwork(env["RQ_NET"]!);
  const print = (line: string): void => void process.stdout.write(`${line}\n`);
  let code: number;
  if (env["RQ_MODE"] === "probe") {
    // The guard's own positive twin (the test's check that an attempt WOULD be seen): each way out is tried once,
    // through the same named imports a module of the command would use.
    const net = await import("node:net");
    const tls = await import("node:tls");
    const http = await import("node:http");
    const https = await import("node:https");
    const http2 = await import("node:http2");
    const dgram = await import("node:dgram");
    const dns = await import("node:dns");
    const dnsPromises = await import("node:dns/promises");
    const tries: [string, () => unknown][] = [
      ["fetch", () => fetch("http://127.0.0.1:9/")],
      ["WebSocket", () => new (globalThis as unknown as { WebSocket: new (url: string) => unknown }).WebSocket("ws://127.0.0.1:9/")],
      ["net.connect", () => net.connect({ host: "127.0.0.1", port: 9 })],
      ["net.createConnection", () => net.createConnection({ host: "127.0.0.1", port: 9 })],
      ["net.Socket.connect", () => new net.Socket().connect({ host: "127.0.0.1", port: 9 })],
      ["tls.connect", () => tls.connect({ host: "127.0.0.1", port: 9 })],
      ["http.request", () => http.request("http://127.0.0.1:9/")],
      ["http.get", () => http.get("http://127.0.0.1:9/")],
      ["https.request", () => https.request("https://127.0.0.1:9/")],
      ["https.get", () => https.get("https://127.0.0.1:9/")],
      ["http2.connect", () => http2.connect("http://127.0.0.1:9")],
      ["dgram.createSocket", () => dgram.createSocket("udp4")],
      ["dns.lookup", () => dns.lookup("localhost", () => undefined)],
      ["dns.resolveMx", () => dns.resolveMx("localhost", () => undefined)],
      ["dns.Resolver.resolveNs", () => new dns.Resolver().resolveNs("localhost", () => undefined)],
      ["dns.promises.lookup", () => dnsPromises.lookup("localhost")],
      ["dns.promises.resolveMx", () => dnsPromises.resolveMx("localhost")],
      ["dns.promises.Resolver.resolveNs", () => new dnsPromises.Resolver().resolveNs("localhost")],
    ];
    for (const [name, attempt] of tries) {
      try {
        await attempt();
        print(`${name}: not refused`);
      } catch {
        print(`${name}: refused`);
      }
    }
    // Generically: no function of the `dns` surface is left as it was.
    const unguarded: string[] = [];
    for (const [module, prefix] of [
      [dns as unknown as Record<string, unknown>, "dns"],
      [dnsPromises as unknown as Record<string, unknown>, "dns.promises"],
    ] as const) {
      for (const name of Object.keys(module)) {
        const value = module[name];
        if (name === "Resolver" || name === "promises" || name === "default" || typeof value !== "function") continue;
        if (value.name !== "refused") unguarded.push(`${prefix}.${name}`);
      }
      for (let proto = (module["Resolver"] as { prototype: object }).prototype; proto !== null && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object) {
        for (const name of Object.getOwnPropertyNames(proto)) {
          const value: unknown = Object.getOwnPropertyDescriptor(proto, name)?.value;
          if (name !== "constructor" && typeof value === "function" && value.name !== "refused") unguarded.push(`${prefix}.Resolver.${name}`);
        }
      }
    }
    print(`dns unguarded: ${unguarded.length === 0 ? "none" : unguarded.join(", ")}`);
    code = 0;
  } else if (env["RQ_MODE"] === "clock") {
    const now = Number(env["RQ_NOW"]);
    if (!Number.isFinite(now)) throw new Error("RQ_NOW missing");
    const { runQuarantineResolve } = await import("../../packages/toolkit/src/resolve.js");
    code = await runQuarantineResolve(dataDir, taskId, undefined, print, { transport: { now: () => now } });
  } else {
    // What `poc quarantine-resolve <task> --data-dir <data>` runs (`start()` writes the lines to stdout itself).
    const { main: cli } = await import("../../packages/toolkit/src/cli.js");
    code = await cli(["quarantine-resolve", taskId, "--data-dir", dataDir], env);
  }
  process.stdout.write(`exit ${code}\n`, () => process.exit(code));
}

if (process.env["RQ_DATA"] !== undefined && process.argv[1] !== undefined && path.resolve(process.argv[1]) === RESOLVER_DAEMON) {
  void main().catch((error: unknown) => {
    process.stderr.write(`resolver daemon: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(70);
  });
}

// Test double of the zkTLS lab binary's two executor commands, for the requester-executor transport
// (specs/requester-executor-tasks.md C1; used by C1, C2 and E1). THIS HEADER IS A FROZEN CONTRACT: the arguments, the
// control file, the output files, the wire lines and the pause-point names below are an interface between tasks.
// Change them only through the coordinator.
//
// 1. How it is started
//    The transport's `delivery.file` is `node` (process.execPath) and `delivery.prefixArgs` is [<this file>], so the
//    gated supervisor runs:   node fake-executor.mjs <command> [flags]
//    Its environment is what the supervisor gives the binary: exactly PATH and DELIVERY_SRS_DAT.
//    DELIVERY_SRS_DAT (the transport's `delivery.srsFile`) names the CONTROL FILE, a JSON object, read at start:
//      {
//        "counterFile": "<path>",        required; one line appended per start: "<command> <run directory name>\n"
//                                        (the run directory name is "executor-run-<token>")
//        "envDumpFile": "<path>",        optional; one JSON line appended per start:
//                                        {"command","env":{...process.env},"coreLimit":"<output of `ulimit -c`>","argv":[...]}
//        "marker": "<text>",             optional (default "MARKER"); written to stdout and to stderr at every start,
//                                        and into the session's plaintext (private/secret.json)
//        "session": {                    optional; all members optional
//          "exit": <n>,                  exit code after the session (default 0)
//          "sleepMs": <n>,               wait this long after the stream ended, before the output is written
//          "holdMs": <n>,                wait this long after connecting, before the first line is sent
//          "closeFirst": "executor"|"verifier",   who ends the stream (default "executor")
//          "skipSecret": true,           exit without writing private/secret.json (incomplete output)
//          "connect": false,             do not connect at all: write the output and exit
//          "childSleepMs": <n>,          leave a descendant that sleeps this long (it has no token in its arguments)
//          "childIgnoresTerm": true      that descendant ignores SIGTERM
//        },
//        "prove": {                      optional; all members optional
//          "exit": <n>,                  exit code (default 0); a non-zero exit leaves a partial bundle.json
//          "exits": [<n>, ...],          exit code per prove start, in order (the counter file's prove lines decide the
//                                        index); beyond the list: "exit"
//          "sleepMs": <n>,               wait this long before the bundle is written
//          "childSleepMs": <n>           as for the session
//        }
//      }
//
// 2. Commands and flags (the lab's own; anything else exits 64)
//    executor-session --executor-dir <dir> --order <file> --verifier-addr 127.0.0.1:<port> --host <h> --port 443
//                     --path <p> --trust <t> --timeout-secs <n> [--tls-mode proxy]
//      exits 2 if the executor directory or the order file is missing; 3 if <dir>/private exists (the lab refuses to
//      reuse it); 5 if the order's target differs from --host / --path or --port is not 443; 7 if the stream ended
//      before the session was complete; otherwise "session.exit".
//    executor-prove --executor-dir <dir> --order <file>
//      exits 4 if <dir>/bundle.json exists (the lab refuses to overwrite); 6 if <dir>/private/secret.json or the order
//      file is missing; otherwise the configured exit.
//
// 3. The stream (what the Verifier double of tests/requester-remote/front-double.ts speaks)
//    The session connects to --verifier-addr and sends   "HELLO <marker>\n"
//    It waits for                                        "WELCOME\n"
//    closeFirst "executor": it then ends the connection.
//    closeFirst "verifier": it sends "DONE\n" and waits for the other side to end the connection.
//    The session is complete when WELCOME was received (and, for "verifier", the other side ended the stream).
//
// 4. Output files
//    session: <dir>/private/secret.json  = {"payload_hex":"<hex of {"price":3000,"secret":"<marker>"}>","blinder":"00"}
//             <dir>/session.json         = {"ok":true}
//    prove:   <dir>/bundle.json          = {"version":"fake-bundle-v1","ciphertext":"c1-<random>","proof":"p"}
//             (a failing prove writes the partial text {"partial": instead)
//
// 5. Pause points of the REQUESTER process (not of this file). The transport calls them through
//    packages/runtime/src/test-pause.ts (NODE_ENV=test, POC_TEST_PAUSE_AT=<name>, POC_TEST_PAUSE_DIR=<dir>): the
//    requester writes <dir>/<name>.paused and blocks until it is killed. Frozen names, in the order they are reached:
//      re_after_prepared                 `prepared` is durable; no run directory, forwarder or supervisor yet
//      re_after_supervisor_spawned       the session's supervisor runs (gate closed); its identity is NOT recorded
//      re_after_supervised               `supervised` with the identity is durable; nothing signed
//      re_before_attach_sent             text and signature are durable; `attach_sent` is NOT
//      re_after_attach_sent              `attach_sent` (the latch) is durable; the request has not left
//      re_after_attached                 a valid 101 arrived and `attached` is durable; the gate is closed
//      re_after_gate_opened              `gate_opened` is durable and the gate is open: the binary is running
//      re_after_session_done             `session_done` with the output's digest is durable; nothing proved
//      re_after_prove_supervisor_spawned the prove supervisor runs (gate closed); neither counter nor identity recorded
//      re_after_prove_identity           the prove counter and identity are durable; the directory is NOT renamed
//      re_during_prove                   the prove gate is open: the prover is running
//      re_after_bundle_rename            bundle.local.json is published; its digest is NOT recorded
//      re_after_bundle_ready             `bundle_ready` with the digest is durable; the run directory still exists
//    To keep the binary running while the requester is paused, use "session.sleepMs" / "session.holdMs" / "prove.sleepMs".
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";

const control = JSON.parse(readFileSync(process.env.DELIVERY_SRS_DAT, "utf8"));
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const index = rest.indexOf(name);
  return index >= 0 ? rest[index + 1] : undefined;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const executorDir = flag("--executor-dir");
const orderFile = flag("--order");
const marker = control.marker ?? "MARKER";
const proveIndex = existsSync(control.counterFile) ? readFileSync(control.counterFile, "utf8").split("\n").filter((line) => line.startsWith("executor-prove ")).length : 0;
if (control.envDumpFile !== undefined) {
  let coreLimit = "unreadable";
  try {
    coreLimit = execFileSync("/bin/sh", ["-c", "ulimit -c"], { encoding: "utf8" }).trim();
  } catch {
    // Reported as unreadable.
  }
  appendFileSync(control.envDumpFile, `${JSON.stringify({ command, env: { ...process.env }, coreLimit, argv: process.argv.slice(2) })}\n`);
}
// The counter line comes after the short-lived `sh` above has ended: once a test sees it, this process is the only
// one of its own making in the group (a helper without the token would make the recovery check answer "ambiguous").
appendFileSync(control.counterFile, `${command} ${path.basename(path.dirname(executorDir ?? "x"))}\n`);
// The transport must keep these out of every file and log: the binary's stdout and stderr are discarded.
process.stdout.write(`stdout ${command} ${marker}\n`);
process.stderr.write(`stderr ${command} ${marker}\n`);

/** Leaves a descendant behind. One that ignores SIGTERM is waited for until its handler is installed. */
const leaveChild = async (options) => {
  if (options.childSleepMs === undefined) return;
  if (options.childIgnoresTerm !== true) {
    spawn(process.execPath, ["-e", `setTimeout(() => {}, ${Number(options.childSleepMs)})`], { stdio: "ignore" }).unref();
    return;
  }
  const script = `process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); setTimeout(() => {}, ${Number(options.childSleepMs)})`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve) => {
    child.stdout.once("data", resolve);
    child.once("exit", resolve);
  });
  child.stdout.destroy();
  child.unref();
};

if (command === "executor-session") {
  const options = control.session ?? {};
  if (!existsSync(executorDir) || !existsSync(orderFile)) process.exit(2);
  const privateDir = path.join(executorDir, "private");
  if (existsSync(privateDir)) process.exit(3);
  const order = JSON.parse(readFileSync(orderFile, "utf8"));
  if (order.target.host !== flag("--host") || order.target.path !== flag("--path") || flag("--port") !== "443") process.exit(5);
  await leaveChild(options);
  let complete = options.connect === false;
  if (options.connect !== false) {
    const [host, port] = String(flag("--verifier-addr")).split(":");
    complete = await new Promise((resolve) => {
      let received = "";
      let welcomed = false;
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const socket = net.connect({ host, port: Number(port) }, async () => {
        if (options.holdMs !== undefined) await sleep(options.holdMs);
        socket.write(`HELLO ${marker}\n`);
      });
      socket.on("data", (chunk) => {
        received += chunk.toString("utf8");
        if (welcomed || !received.includes("WELCOME\n")) return;
        welcomed = true;
        if (options.closeFirst === "verifier") socket.write("DONE\n");
        else socket.end();
      });
      socket.on("error", () => finish(false));
      socket.on("close", () => finish(welcomed));
    });
  }
  if (!complete) process.exit(7);
  if (options.sleepMs !== undefined) await sleep(options.sleepMs);
  if (options.skipSecret !== true) {
    mkdirSync(privateDir, { mode: 0o700 });
    const payload = Buffer.from(`{"price":3000,"secret":"${marker}"}`).toString("hex");
    writeFileSync(path.join(privateDir, "secret.json"), JSON.stringify({ payload_hex: payload, blinder: "00" }), { mode: 0o600 });
  }
  writeFileSync(path.join(executorDir, "session.json"), JSON.stringify({ ok: true }));
  process.exit(options.exit ?? 0);
}

if (command === "executor-prove") {
  const options = control.prove ?? {};
  const bundleFile = path.join(executorDir, "bundle.json");
  if (existsSync(bundleFile)) process.exit(4);
  if (!existsSync(path.join(executorDir, "private", "secret.json")) || !existsSync(orderFile)) process.exit(6);
  await leaveChild(options);
  if (options.sleepMs !== undefined) await sleep(options.sleepMs);
  const exit = Array.isArray(options.exits) && options.exits[proveIndex] !== undefined ? options.exits[proveIndex] : (options.exit ?? 0);
  if (exit !== 0) {
    writeFileSync(bundleFile, "{\"partial\":");
    process.exit(exit);
  }
  const random = Math.random().toString(16).slice(2);
  writeFileSync(bundleFile, JSON.stringify({ version: "fake-bundle-v1", ciphertext: `c1-${random}`, proof: "p" }));
  process.exit(0);
}

process.exit(64);

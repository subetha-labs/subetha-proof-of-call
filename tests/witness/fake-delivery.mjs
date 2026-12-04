// Test double of the zkTLS lab binary's executor commands (behaviour of design 14.1, C5), for the witness gateway's
// tests. Run as `node fake-delivery.mjs <command> [flags]`. Its control file is DELIVERY_SRS_DAT (the only variable
// the runner passes besides PATH), a JSON object:
//   { counterFile, marker?, sessionExit?, proveExit?, sessionSleepMs?, proveSleepMs?, sessionChildSleepMs? }
// Every session and prove appends one line to `counterFile`, so tests count sessions independently of the gateway.
// The session writes the plaintext payload (with the marker) into private/secret.json, and prints the marker to stdout
// and stderr: the gateway must keep it out of every file outside the execution directory and out of every log.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
appendFileSync(control.counterFile, `${command} ${path.basename(path.dirname(executorDir ?? "x"))}\n`);

if (command === "executor-session") {
  if (!existsSync(executorDir) || !existsSync(orderFile)) process.exit(2);
  const privateDir = path.join(executorDir, "private");
  // The lab refuses to reuse a private directory.
  if (existsSync(privateDir)) process.exit(3);
  const order = JSON.parse(readFileSync(orderFile, "utf8"));
  if (order.target.host !== flag("--host") || order.target.path !== flag("--path") || flag("--port") !== "443") process.exit(5);
  const marker = control.marker ?? "MARKER";
  process.stdout.write(`session plaintext ${marker} header ${order.request.payment_header.value}\n`);
  process.stderr.write(`stderr ${marker}\n`);
  if (control.sessionChildSleepMs !== undefined) {
    // A descendant that outlives the leader (AT-5: exited lab leader with a surviving descendant).
    spawn(process.execPath, ["-e", `setTimeout(() => {}, ${control.sessionChildSleepMs})`], { stdio: "ignore" }).unref();
  }
  if (control.sessionSleepMs !== undefined) await sleep(control.sessionSleepMs);
  mkdirSync(privateDir, { mode: 0o700 });
  const payload = Buffer.from(`{"price":3000,"secret":"${marker}"}`).toString("hex");
  writeFileSync(path.join(privateDir, "secret.json"), JSON.stringify({ payload_hex: payload, blinder: "00" }), { mode: 0o600 });
  writeFileSync(path.join(executorDir, "session.json"), JSON.stringify({ ok: true }));
  process.exit(control.sessionExit ?? 0);
}

if (command === "executor-prove") {
  const bundleFile = path.join(executorDir, "bundle.json");
  if (existsSync(bundleFile)) process.exit(4);
  if (!existsSync(path.join(executorDir, "private", "secret.json")) || !existsSync(orderFile)) process.exit(6);
  if (control.proveSleepMs !== undefined) await sleep(control.proveSleepMs);
  if ((control.proveExit ?? 0) !== 0) {
    writeFileSync(bundleFile, "{\"partial\":");
    process.exit(control.proveExit);
  }
  const random = Math.random().toString(16).slice(2);
  writeFileSync(bundleFile, JSON.stringify({ version: "fake-bundle-v1", ciphertext: `c1-${random}`, proof: "p" }));
  process.exit(0);
}

process.exit(64);

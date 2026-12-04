// Supervisor of one tool invocation of the live demo service (plain JavaScript: it starts in a few milliseconds).
//
//   node supervise.mjs <timeoutMs> <graceMs> <file> [args...]
//
// It is started as the leader of a new process group and stays alive until nothing else of that group is left, so the
// group id cannot be handed to an unrelated process while anyone may still signal it. It
//   1. starts the tool in its own group (the tool's stdout goes straight to the service; stderr is dropped),
//   2. when the tool exits, or after <timeoutMs>, or when the service asks (SIGTERM): tells the service the outcome
//      on file descriptor 3 (`{"code":N}`; 124 = stopped), then stops whatever else is still in the group — SIGTERM,
//      and SIGKILL to the whole group (itself included) after <graceMs>,
//   3. exits as soon as it is the only member left.
import { execFile, spawn } from "node:child_process";
import { writeSync } from "node:fs";

const [timeoutText, graceText, file, ...args] = process.argv.slice(2);
const timeoutMs = Number(timeoutText);
const graceMs = Number(graceText);
const self = process.pid;

let reported = false;
const report = (code) => {
  if (reported) return;
  reported = true;
  try {
    writeSync(3, `${JSON.stringify({ code })}\n`);
  } catch {
    // The service is gone; there is no one to tell.
  }
};

/**
 * The second line on file descriptor 3, `{"group":"empty"}` or `{"group":"killed"}`: the group is confirmed empty,
 * or is being killed as a whole. A supervisor that ends without it (it was itself killed from outside, say) has NOT
 * confirmed that the tool is gone, and the service must treat that as a cleanup failure.
 */
const acknowledge = (how) => {
  try {
    writeSync(3, `${JSON.stringify({ group: how })}\n`);
  } catch {
    // The service is gone; there is no one to tell.
  }
};

/** Calls back with the number of OTHER processes in this group, or -1 when that cannot be found out. */
const others = (done) => {
  const ps = execFile("ps", ["-A", "-o", "pid=,pgid="], { timeout: 2000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (error) return done(-1);
    let count = 0;
    for (const line of String(stdout).split("\n")) {
      const match = /^\s*([0-9]+)\s+([0-9]+)\s*$/.exec(line);
      // `ps` itself is a member of the group for as long as it runs; it is not something the tool left behind.
      if (match !== null && Number(match[2]) === self && Number(match[1]) !== self && Number(match[1]) !== psPid) count += 1;
    }
    done(count);
  });
  const psPid = ps.pid ?? -1;
};

let sweeping = false;
const sweep = (code) => {
  report(code);
  if (sweeping) return;
  sweeping = true;
  const started = Date.now();
  let termSent = false;
  const look = () => {
    others((count) => {
      if (count === 0) {
        // The acknowledgement the service waits for: nothing of this group is left but this process.
        acknowledge("empty");
        process.exit(code === 0 ? 0 : 1);
      }
      if (!termSent) {
        termSent = true;
        try {
          process.kill(0, "SIGTERM");
        } catch {
          // Nothing to signal.
        }
      }
      if (Date.now() - started >= graceMs) {
        // Everything of the group, this process included. Nothing survives this; it is said first, because
        // nothing can be said afterwards.
        acknowledge("killed");
        try {
          process.kill(0, "SIGKILL");
        } catch {
          process.exit(1);
        }
        return;
      }
      setTimeout(look, 50);
    });
  };
  look();
};

// SIGTERM reaches this process from the service (stop now) and from its own sweep (ignored then).
process.on("SIGTERM", () => {
  if (!sweeping) sweep(124);
});
process.on("SIGINT", () => undefined);
process.on("SIGHUP", () => undefined);

if (!Number.isFinite(timeoutMs) || !Number.isFinite(graceMs) || file === undefined) {
  report(2);
  // Nothing was started.
  acknowledge("empty");
  process.exit(2);
}

const child = spawn(file, args, { stdio: ["ignore", "inherit", "ignore"] });
const timer = setTimeout(() => sweep(124), timeoutMs);
child.on("error", () => {
  clearTimeout(timer);
  sweep(127);
});
child.on("exit", (code) => {
  clearTimeout(timer);
  sweep(code ?? 1);
});

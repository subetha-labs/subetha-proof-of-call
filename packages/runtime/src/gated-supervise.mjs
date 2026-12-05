// Gated supervisor of one run of the lab binary on the requester (requester-executor design 5.3; plain JavaScript,
// it starts in a few milliseconds). It follows `live/src/supervise.mjs`, with a gate and a control pipe, because on
// the requester no service manager stops a dead requester's children.
//
//   node gated-supervise.mjs --id <token> [--until <epochMs>] <timeoutMs> <graceMs> <file> [args...]
//
// <timeoutMs> runs from the opening of the gate. `--until` is an absolute end (ms since epoch, this machine's clock):
// a gate opened at or after it starts nothing (code 124), and a running tool is stopped at it, however late the gate
// was opened. While the tool runs the wall clock is looked at again every 250 ms (a clock set forward is noticed), and
// the duration fixed at the gate stays a cap on the monotonic clock (a clock set back extends nothing).
//
// It is started as the leader of a new process group and stays alive until nothing else of that group is left.
//
//   fd 3 (status, one JSON line each):
//     {"ready":{"pgid":N,"token":"<token>"}}   written first; NOTHING has been started
//     {"code":N}                               the tool's exit code (124 = stopped or timed out, 127 = not started)
//     {"group":"empty"}                        nothing of this group is left but this process
//     {"group":"killed"}                       the whole group, this process included, is being killed
//   fd 4 (control, read):
//     "go\n"        open the gate: start the tool, once
//     end-of-file   the requester is gone or asks to stop: before the gate, exit (nothing ran); after it, SIGTERM and,
//                   after <graceMs>, SIGKILL to the whole group, this process included
//
// The tool is started as the fixed wrapper
//     /bin/sh -c 'ulimit -c 0 && exec "$@"' sh /usr/bin/env -i PATH=<v> DELIVERY_SRS_DAT=<v> <file> [args...]
// The script is this literal; the file and its arguments are positional parameters and are never interpolated into
// it. `exec` twice (the shell, then `env`) leaves the tool itself in the group, with core dumps off and with an
// environment of exactly PATH and DELIVERY_SRS_DAT (the shell would otherwise add variables of its own). stdin is
// closed and stdout and stderr go to /dev/null.
//
// One additive option (worker-executor design 7.1, mechanism 2), as the very first argument:
//     node gated-supervise.mjs --fsize-kib <n> --id <token> ...
// It adds a per-file size limit to the tool's resource limits. WITHOUT it nothing above changes: the same arguments
// are read and the same wrapper is started, byte for byte. WITH it the wrapper is the second fixed literal
//     /bin/sh -c 'ulimit -c 0 && ulimit -f "$1" && shift && exec "$@"' sh <n> /usr/bin/env -i PATH=<v> ...
// (<n> is a positional parameter, a validated integer; nothing is interpolated). The unit of `ulimit -f` belongs to
// the shell: 1024 bytes in the `sh` of macOS (bash 3.2), 512 bytes in dash and in a newer bash in POSIX mode. <n> is
// passed as it is, so the limit on any single file the tool writes is <n> KiB or <n>/2 KiB — never more than <n> KiB.
import { execFile, spawn } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import net from "node:net";

const given = process.argv.slice(2);
// Optional, before everything else: `--fsize-kib <n>`.
const hasFsize = given[0] === "--fsize-kib";
const fsizeKiB = hasFsize ? Number(given[1]) : undefined;
const fsizeUsable = !hasFsize || (/^[1-9][0-9]{0,9}$/.test(given[1] ?? "") && Number.isSafeInteger(fsizeKiB) && fsizeKiB <= 2147483647);
const argv = hasFsize ? given.slice(2) : given;
const [idFlag, token] = argv;
// Optional, right after the id: `--until <ms since epoch>`, an ABSOLUTE end for the tool on this machine's clock.
const hasUntil = argv[2] === "--until";
const untilMs = hasUntil ? Number(argv[3]) : undefined;
const [timeoutText, graceText, file, ...args] = argv.slice(hasUntil ? 4 : 2);
const timeoutMs = Number(timeoutText);
const graceMs = Number(graceText);
const self = process.pid;

const say = (value) => {
  try {
    writeSync(3, `${JSON.stringify(value)}\n`);
  } catch {
    // The requester is gone; there is no one to tell.
  }
};

let reported = false;
const report = (code) => {
  if (reported) return;
  reported = true;
  say({ code });
};

/** Calls back with the number of OTHER processes in this group, or -1 when that cannot be found out. */
const others = (done) => {
  const ps = execFile("ps", ["-A", "-o", "pid=,pgid="], { timeout: 2000, maxBuffer: 4 * 1024 * 1024, env: { PATH: "/usr/bin:/bin" } }, (error, stdout) => {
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
        say({ group: "empty" });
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
        // Everything of the group, this process included. It is said first, because nothing can be said afterwards.
        say({ group: "killed" });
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

// SIGTERM reaches this process from the requester (stop now) and from its own sweep (ignored then).
let started = false;
const stopNow = () => {
  if (sweeping) return;
  if (!started) {
    // The gate never opened: nothing was started, so nothing is left.
    report(124);
    say({ group: "empty" });
    process.exit(1);
  }
  sweep(124);
};
process.on("SIGTERM", stopNow);
process.on("SIGINT", () => undefined);
process.on("SIGHUP", () => undefined);

const usable = fsizeUsable && (untilMs === undefined || (Number.isSafeInteger(untilMs) && untilMs > 0)) && idFlag === "--id" &&/^[0-9a-f]{32}$/.test(token ?? "") && Number.isFinite(timeoutMs) && timeoutMs > 0 && Number.isFinite(graceMs) && graceMs >= 0 && typeof file === "string" && file.length > 0 && !file.includes("=");
if (!usable) {
  // `env` would read a file name with "=" as an assignment; such a name is refused, not worked around.
  report(2);
  say({ group: "empty" });
  process.exit(2);
}

const WALL_CHECK_MS = 250;
// The wall clock. Test seam, as `test-pause.ts`: only when NODE_ENV is exactly `test` AND
// GATED_SUPERVISE_TEST_CLOCK_FILE names a file, the number in that file (ms) is added to the clock, read at every
// look. The requester passes this process PATH and DELIVERY_SRS_DAT only, so neither variable exists outside a test.
const clockFile = process.env.NODE_ENV === "test" ? process.env.GATED_SUPERVISE_TEST_CLOCK_FILE : undefined;
const wallNow = () => {
  if (typeof clockFile !== "string" || clockFile.length === 0) return Date.now();
  try {
    const offset = Number(readFileSync(clockFile, "utf8").trim());
    return Date.now() + (Number.isFinite(offset) ? offset : 0);
  } catch {
    return Date.now();
  }
};

const WRAPPER = 'ulimit -c 0 && exec "$@"';
// Only with `--fsize-kib`: the limit is the first positional parameter, dropped before the tool is started.
const WRAPPER_FSIZE = 'ulimit -c 0 && ulimit -f "$1" && shift && exec "$@"';
const open = () => {
  if (started || sweeping) return;
  started = true;
  // Two bounds, both kept while the tool runs:
  //  - a duration cap on the monotonic clock (Node's timers), fixed here: the smaller of <timeoutMs> and the time
  //    left to `--until` right now. A wall clock set BACK later cannot extend the run beyond it;
  //  - the absolute end itself, looked at again on the wall clock every WALL_CHECK_MS: a wall clock set FORWARD past
  //    it stops the tool at the next look, however much of the duration cap is left.
  const left = untilMs === undefined ? timeoutMs : Math.min(timeoutMs, untilMs - wallNow());
  if (left <= 0) {
    // The absolute end has passed: nothing is started.
    sweep(124);
    return;
  }
  const pathValue = typeof process.env.PATH === "string" && process.env.PATH.length > 0 ? process.env.PATH : "/usr/bin:/bin";
  const srsValue = process.env.DELIVERY_SRS_DAT ?? "";
  let child;
  try {
    child = spawn("/bin/sh", [...(hasFsize ? ["-c", WRAPPER_FSIZE, "sh", String(fsizeKiB)] : ["-c", WRAPPER, "sh"]), "/usr/bin/env", "-i", `PATH=${pathValue}`, `DELIVERY_SRS_DAT=${srsValue}`, file, ...args], { stdio: ["ignore", "ignore", "ignore"], env: { PATH: pathValue, DELIVERY_SRS_DAT: srsValue } });
  } catch {
    sweep(127);
    return;
  }
  const timer = setTimeout(() => sweep(124), left);
  const wallCheck =
    untilMs === undefined
      ? undefined
      : setInterval(() => {
          if (wallNow() >= untilMs) sweep(124);
        }, WALL_CHECK_MS);
  const settle = () => {
    clearTimeout(timer);
    if (wallCheck !== undefined) clearInterval(wallCheck);
  };
  child.on("error", () => {
    settle();
    sweep(127);
  });
  child.on("exit", (code) => {
    settle();
    // A tool that ended by itself, but only after the absolute end: its exit code is not a success.
    sweep(untilMs !== undefined && wallNow() >= untilMs ? 124 : (code ?? 1));
  });
};

// The control pipe. Only "go" opens the gate; its end is the requester's death or its request to stop.
let control;
try {
  control = new net.Socket({ fd: 4, readable: true, writable: false });
} catch {
  report(2);
  say({ group: "empty" });
  process.exit(2);
}
let seen = "";
control.on("data", (chunk) => {
  if (started) return;
  seen = (seen + chunk.toString("latin1")).slice(-8);
  if (/(^|\n)go\n/.test(seen)) open();
});
control.on("end", stopNow);
control.on("error", stopNow);
control.on("close", stopNow);

say({ ready: { pgid: self, token } });

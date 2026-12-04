/**
 * Test-only pause points for the process-kill restart tests of `poc serve` (specs/delegated-d.md, acceptance test 4;
 * `tests/integration/delegated-kill.test.ts`).
 *
 * `testPausePoint(name)` does nothing unless ALL of these hold in the process environment:
 *   - `NODE_ENV` is exactly `test`;
 *   - `POC_TEST_PAUSE_AT` names exactly this point;
 *   - `POC_TEST_PAUSE_DIR` is an absolute path to an existing directory.
 * Then it writes `<POC_TEST_PAUSE_DIR>/<name>.paused` (the pid) and blocks the whole process synchronously (the event
 * loop stops: no timer, socket or pending promise of this process runs again) until the process is killed. The test
 * kills it with SIGKILL there and restarts the daemon.
 *
 * Precisely: it is enabled exactly when the process environment holds all three values above, whoever set them (an
 * inherited environment included). `poc serve` and `poc mcp` never set `NODE_ENV=test` and nothing else reads the two
 * `POC_TEST_PAUSE_*` variables; never set them for a real requester. When a point is not selected the cost is one
 * function call and an environment read: no file is touched, nothing waits.
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const TEST_PAUSE_POINTS = [
  /** child-runner: `child_bound` is journaled; the hire-seq record does not say `bound` yet. */
  "after_child_bound",
  /** plan-call: `tree_reserved` is journaled; the node's `call_reserved` is not written (DB-7 b). */
  "after_tree_reserved",
  /** plan-call: `tree_reserved` and `call_reserved` are written; nothing is signed. */
  "after_call_reserved",
  /** plan-call: `call_signed` is written; the purchase was not sent. */
  "after_call_signed",
  /** plan-call: the purchase answered `awaiting_session`; nothing of its hand-over is on disk yet (paid, not persisted). */
  "after_purchase_returned",
  /** plan-call: the purchase answered and its hand-over is on disk (`awaiting_session`); the order is not finalized. */
  "after_purchase",
  /** child-runner: `child_ended` is journaled; the hire-seq record does not say `child_ended` yet. */
  "after_child_ended",
  /** child-runner: the child result payload is persisted as `supplying`; it was not sent to the parent worker. */
  "before_child_supply",
] as const;

export type TestPausePoint = (typeof TEST_PAUSE_POINTS)[number];

/** Whether the environment selects this point (exported for the guard's own test). */
export function testPauseSelected(name: TestPausePoint, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  if (env["NODE_ENV"] !== "test") return undefined;
  if (env["POC_TEST_PAUSE_AT"] !== name) return undefined;
  const dir = env["POC_TEST_PAUSE_DIR"];
  if (dir === undefined || !path.isAbsolute(dir)) return undefined;
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return dir;
}

export function testPausePoint(name: TestPausePoint): void {
  const dir = testPauseSelected(name);
  if (dir === undefined) return;
  writeFileSync(path.join(dir, `${name}.paused`), `${process.pid}\n`);
  const cell = new Int32Array(new SharedArrayBuffer(4));
  // Blocks this thread (and so the whole daemon) until the process is killed.
  for (;;) Atomics.wait(cell, 0, 0);
}

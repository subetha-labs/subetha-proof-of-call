/**
 * The budget-tree journal of one delegated root task (specs/delegated-d.md DB-1..DB-7, lane R1).
 *
 * `<root home>/tree.jsonl`: one `TreeEvent` (packages/protocol/src/delegated.ts, frozen) per line with an `at`
 * timestamp, appended and fsynced like `ledger.ts`. The daemon is the single writer (it owns the data-directory lock);
 * the file is read strictly at open, and every line, old or new, is projected through `treeStateOf`, which throws on
 * any history the writer could not have produced. An unreadable or inconsistent journal stops R for that tree
 * (`TreeCorruptError`); nothing is ever repaired or skipped.
 *
 * Every write is "check, then append" inside ONE synchronous call (no await anywhere in between), and a line is
 * appended only after the projection of the journal WITH that line has been computed without error, so an invalid
 * line is never written.
 *
 * `hire-seqs.json` (spec 3.4, `HireSeqRecords`): R's per-seq records of the hire seqs of one task home, written whole
 * (temp file, fsync, rename, fsync of the directory: `writePrivateJson`).
 */
import { closeSync, existsSync, fsyncSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  checkHire,
  checkTreeReservation,
  HIRE_SEQ_RECORD_VERSION,
  parseHireAction,
  parseTreeEvent,
  TREE_EVENT_VERSION,
  treeStateOf,
  WitnessFormatError,
  type HireAction,
  type HireDecision,
  type HireSeqRecords,
  type TreeEvent,
  type TreeNode,
  type TreeState,
} from "../../../packages/protocol/src/index.js";
import { fsHooks, readJson, writeAll, writePrivateJson } from "../../../packages/runtime/src/fsutil.js";

export const TREE_FILE = "tree.jsonl";
export const HIRE_SEQS_FILE = "hire-seqs.json";
/** A child's home inside its root home: `children/<childTaskId>/`. */
export const CHILDREN_DIR = "children";

/** The journal (or a hire-seq record) cannot be trusted: R stops for this tree. The message is a fixed code. */
export class TreeCorruptError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`budget tree stopped: ${code}`);
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function treeFile(rootHome: string): string {
  return path.join(rootHome, TREE_FILE);
}

export function childHomeOf(rootHome: string, childTaskId: string): string {
  if (!/^c-[0-9a-f]{32}$/.test(childTaskId)) throw new TreeCorruptError("child_task_id");
  return path.join(rootHome, CHILDREN_DIR, childTaskId);
}

/** Reads every line strictly. Any line that is not exactly an event (plus `at`) throws `TreeCorruptError`. */
export function readTreeEvents(file: string): TreeEvent[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8");
  if (text.length > 0 && !text.endsWith("\n")) throw new TreeCorruptError("tree_torn_line");
  const out: TreeEvent[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new TreeCorruptError("tree_line_unreadable");
    }
    if (!isRecord(raw) || typeof raw["at"] !== "string") throw new TreeCorruptError("tree_line_unreadable");
    const { at: _at, ...event } = raw;
    const parsed = parseTreeEvent(event);
    if (!parsed.ok) throw new TreeCorruptError(parsed.reason);
    out.push(parsed.value);
  }
  return out;
}

function project(events: readonly TreeEvent[]): TreeState {
  try {
    return treeStateOf(events);
  } catch (error) {
    if (error instanceof WitnessFormatError) throw new TreeCorruptError(error.message);
    throw error;
  }
}

function sameNode(a: TreeNode, b: TreeNode): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** One call to be charged against every node of its path (DB-2). */
export interface TreeCall {
  readonly seq: number;
  readonly callNumber: number;
  readonly apiId: string;
  readonly orderId: string;
  readonly intentSha256: string;
  readonly quoteId: string;
  readonly paymentId: string;
  readonly total: string;
}

/**
 * The journal of one root, open for writing. One instance per root per process; the data-directory lock makes this
 * process the only writer.
 */
export class BudgetTree {
  readonly rootHome: string;
  readonly #file: string;
  readonly #now: () => number;
  #events: TreeEvent[];
  #state: TreeState;

  private constructor(rootHome: string, events: TreeEvent[], now: () => number) {
    this.rootHome = rootHome;
    this.#file = treeFile(rootHome);
    this.#now = now;
    this.#events = events;
    this.#state = project(events);
  }

  /** Opens (reads and projects) the journal of a root home. Throws `TreeCorruptError` on any bad line or history. */
  static open(rootHome: string, now: () => number = Date.now): BudgetTree {
    return new BudgetTree(rootHome, readTreeEvents(treeFile(rootHome)), now);
  }

  get state(): TreeState {
    return this.#state;
  }

  get events(): readonly TreeEvent[] {
    return this.#events;
  }

  /** Projects the journal with `event` appended, then appends it durably. Throws (nothing written) if invalid. */
  #append(event: TreeEvent): void {
    // Never write a line the strict reader would refuse (found live: a real Router quote id was longer than the
    // reader allowed). Refusing here stops R before the line, so nothing is signed for an unreadable reservation.
    if (!parseTreeEvent(JSON.parse(JSON.stringify(event)) as unknown).ok) throw new TreeCorruptError("tree_event_unwritable");
    const next = [...this.#events, event];
    const state = project(next);
    const line = Buffer.from(`${JSON.stringify({ ...event, at: new Date(this.#now()).toISOString() })}\n`, "utf8");
    const created = !existsSync(this.#file);
    const fd = openSync(this.#file, "a", 0o600);
    try {
      writeAll(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (created) fsHooks.fsyncDir(path.dirname(this.#file));
    this.#events = next;
    this.#state = state;
  }

  /**
   * The root line: appended once, first. On an existing journal the recorded root must be exactly `node` (the root's
   * limits never change); anything else stops R.
   */
  ensureRoot(node: TreeNode): void {
    const first = this.#events[0];
    if (first === undefined) {
      this.#append({ type: "tree_root", v: TREE_EVENT_VERSION, node });
      return;
    }
    if (first.type !== "tree_root" || !sameNode(first.node, node)) throw new TreeCorruptError("tree_root_differs");
  }

  /** The node as journaled, or a stop: a task that runs under a tree must be a node of it. */
  nodeOf(taskId: string): TreeNode {
    const node = this.#state.nodes.get(taskId);
    if (node === undefined) throw new TreeCorruptError("tree_node_unknown");
    return node;
  }

  /** `checkHire` against the current journal (pure; nothing written). */
  decideHire(parentTaskId: string, action: HireAction, allowedNames: readonly string[], nowMs: number): HireDecision {
    return checkHire(this.#state, parentTaskId, action, allowedNames, nowMs);
  }

  /** Appends `child_bound` (DH-4: before any network call for that seq). */
  bind(parentTaskId: string, seq: number, actionSha256: string, childMandateSha256: string, node: TreeNode): void {
    this.#append({ type: "child_bound", v: TREE_EVENT_VERSION, parentTaskId, seq, actionSha256, childMandateSha256, node });
  }

  /** Appends `child_refused` (a new refusal; a replayed identical line is accepted by the projection). */
  refuse(parentTaskId: string, seq: number, actionSha256: string, reason: string): void {
    this.#append({ type: "child_refused", v: TREE_EVENT_VERSION, parentTaskId, seq, actionSha256, reason });
  }

  /** Appends `child_ended` (after `child-result.json` was written). */
  ended(childTaskId: string, status: "answered" | "no_answer", childResultSha256: string): void {
    this.#append({ type: "child_ended", v: TREE_EVENT_VERSION, childTaskId, status, childResultSha256 });
  }

  /**
   * DB-2: the ancestor check of one quoted call and its `tree_reserved` line, in one synchronous section (no await
   * between check and append). Refusal: a `DELEGATED_ERRORS` code; nothing is written. Throws `TreeCorruptError` if
   * the line cannot be written (the caller must not sign).
   */
  reserve(leafTaskId: string, call: TreeCall, nowMs: number): { readonly ok: true; readonly path: readonly string[] } | { readonly ok: false; readonly reason: string } {
    const checked = checkTreeReservation(this.#state, leafTaskId, { seq: call.seq, callNumber: call.callNumber, apiId: call.apiId, total: call.total, orderId: call.orderId }, nowMs);
    if (!checked.ok) return checked;
    this.#append({
      type: "tree_reserved",
      v: TREE_EVENT_VERSION,
      path: [...checked.value.path],
      seq: call.seq,
      callNumber: call.callNumber,
      apiId: call.apiId,
      orderId: call.orderId,
      intentSha256: call.intentSha256,
      quoteId: call.quoteId,
      paymentId: call.paymentId,
      total: call.total,
    });
    return { ok: true, path: checked.value.path };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// hire-seqs.json
// ---------------------------------------------------------------------------------------------------------------

export function hireSeqsFile(home: string): string {
  return path.join(home, HIRE_SEQS_FILE);
}

/** The hire-seq records of a home (empty when there are none). A file that is not exactly a record stops R. */
export function readHireSeqs(home: string, taskId: string): HireSeqRecords {
  const file = hireSeqsFile(home);
  if (!existsSync(file)) return { version: HIRE_SEQ_RECORD_VERSION, taskId, seqs: [] };
  const raw = readJson(file, 4 * 1024 * 1024);
  if (!isRecord(raw) || raw["version"] !== HIRE_SEQ_RECORD_VERSION || raw["taskId"] !== taskId || !Array.isArray(raw["seqs"])) throw new TreeCorruptError("hire_seqs_unreadable");
  for (const entry of raw["seqs"] as unknown[]) {
    if (!isRecord(entry) || !Number.isSafeInteger(entry["seq"]) || !Array.isArray(entry["history"]) || entry["history"].length === 0) throw new TreeCorruptError("hire_seqs_unreadable");
    const action = parseHireAction(entry["action"]);
    if (!action.ok || action.value.seq !== entry["seq"]) throw new TreeCorruptError("hire_seqs_unreadable");
  }
  return raw as unknown as HireSeqRecords;
}

export function writeHireSeqs(home: string, records: HireSeqRecords): void {
  writePrivateJson(hireSeqsFile(home), records);
}

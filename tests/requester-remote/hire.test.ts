/**
 * T6: the hire orchestrator (design 6.2) against an in-process worker double that signs like lane W's service will
 * (7.1 acceptance, 7.2 answer, with its own identity key), and the witness transport against the gateway double.
 * The ENS resolution is a fixed snapshot (lane W's resolver is integrated later).
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hireWorker, readHire, type EnsWorker, type HireApi, type WorkerClient } from "../../agents/requester/src/hire.js";
import { readLedger } from "../../agents/requester/src/ledger.js";
import { acceptanceText, answerTextFor, COMMON_OPERATOR_NON_CLAIM, ENS_SIGNATURE_NON_CLAIM, suppliedEntryOf, TASK_NON_CLAIMS, WITNESS_NON_CLAIMS, type AcceptTaskInput, type SupplyResultInput } from "../../packages/protocol/src/index.js";
import { ownerEntryName } from "../../packages/runtime/src/owner-lock.js";
import { startDaemon as startLockOwner, type Daemon as LockOwner } from "../runtime/owner-lock-daemon.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

let world: World;
beforeEach(() => {
  world = newWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const API: HireApi = { id: "eth-price", description: "Reference ETH price in USDC", target: { method: "GET", host: TARGET.host, path: TARGET.path } };

type Step = { seq: number; apiId: string } | "done";

class WorkerDouble implements WorkerClient {
  readonly key = generatePrivateKey();
  readonly address = privateKeyToAccount(this.key).address;
  signWith = this.key;
  accepted?: AcceptTaskInput;
  readonly supplied: SupplyResultInput[] = [];
  readonly calls: string[] = [];
  /** What next_action publishes, in order; each request is re-published until supplied. Raw values are sent as is. */
  script: (Step | { raw: unknown })[] = [];
  answer = "ETH is 3120.55 USDC.";
  claims: { text: string; callNumber: number; quote: string }[] = [{ text: "ETH is 3120.55 USDC", callNumber: 1, quote: "3120.55" }];
  goneAt: string | undefined;
  tamperAnswerSignature = false;

  #gone(tool: string): void {
    this.calls.push(tool);
    if (this.goneAt === tool) {
      this.goneAt = undefined;
      throw new Error("worker gone");
    }
  }
  async acceptTask(input: AcceptTaskInput): Promise<unknown> {
    this.#gone("accept_task");
    this.accepted = input;
    const signature = await privateKeyToAccount(this.signWith).signMessage({ message: acceptanceText(input.hire, input.task) });
    return { accepted: true, signer: this.address, signature };
  }
  async nextAction(): Promise<unknown> {
    this.#gone("next_action");
    for (;;) {
      const head = this.script[0];
      if (head === undefined || head === "done") return { kind: "done" };
      if ("raw" in head) {
        this.script.shift();
        return head.raw;
      }
      if (this.supplied.some((item) => item.seq === head.seq)) {
        this.script.shift();
        continue;
      }
      return { kind: "call", seq: head.seq, apiId: head.apiId };
    }
  }
  async supplyResult(input: SupplyResultInput): Promise<unknown> {
    this.#gone("supply_result");
    if (this.closeOnSupply) return { error: "task_closed" };
    const known = this.supplied.find((item) => item.seq === input.seq);
    if (known !== undefined) return JSON.stringify(known) === JSON.stringify(input) ? { ok: true } : { error: "supply_conflict" };
    this.supplied.push(input);
    if (this.loseAckOnce) {
      // W persisted the supply; the acknowledgement never reaches R.
      this.loseAckOnce = false;
      throw new Error("ack lost");
    }
    return { ok: true };
  }
  waitingResults = 0;
  loseAckOnce = false;
  closeOnSupply = false;
  async getResult(): Promise<unknown> {
    this.#gone("get_result");
    if (this.waitingResults > 0) {
      this.waitingResults -= 1;
      return { kind: "waiting", retryAfterMs: 2_000 };
    }
    const result = { taskId: this.accepted!.task.taskId, answer: this.answer, claims: this.claims };
    const text = answerTextFor(acceptanceText(this.accepted!.hire, this.accepted!.task), result, [...this.supplied].sort((a, b) => a.seq - b.seq).map(suppliedEntryOf));
    const signature = await privateKeyToAccount(this.signWith).signMessage({ message: this.tamperAnswerSignature ? `${text}x` : text });
    return { ...result, signer: this.address, signature };
  }
}

let worker: WorkerDouble;
const snapshot = (): EnsWorker => ({ kind: "ens", ensName: "research.subetha-agents.eth", chainId: 11155111, address: worker.address, blockNumber: "7000000", blockHash: `0x${"ab".repeat(32)}`, agentContext: "research worker", endpoints: { mcp: "https://worker.example/mcp" }, pinnedAddress: "203.0.113.5" });
const hire = async (log?: (line: string) => void) =>
  hireWorker(
    { router: world.router, lab: world.lab, transport: world.transport!, worker, now: world.now, sleep: world.sleep, ...(log === undefined ? {} : { log }) },
    { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", worker: snapshot(), requester: world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
  );

/**
 * Owners of a lock that are REAL separate processes using the real lock module (`tests/runtime/owner-lock-daemon.ts`).
 * A "killed" owner is such a process ended with SIGKILL while it holds the lock; a "live" one still runs. Every one
 * is killed after the test, and ends itself at its own hard deadline.
 */
const lockOwners: LockOwner[] = [];
async function liveOwner(lock: string): Promise<LockOwner> {
  const owner = startLockOwner();
  lockOwners.push(owner);
  await owner.ready();
  const answer = await owner.acquire(lock);
  if (answer.status !== "held") throw new Error(`the owner process did not get the lock: ${JSON.stringify(answer)}`);
  return owner;
}
/** One process that held all of `locks` and was killed with SIGKILL: what a killed requester leaves. */
async function killedOwner(...locks: string[]): Promise<{ pid: number }> {
  const owner = startLockOwner();
  lockOwners.push(owner);
  await owner.ready();
  for (const lock of locks) {
    const answer = await owner.acquire(lock);
    if (answer.status !== "held") throw new Error(`the owner process did not get the lock: ${JSON.stringify(answer)}`);
  }
  await owner.kill();
  for (const lock of locks) expect(readdirSync(lock)).toEqual([expect.stringMatching(new RegExp(`^owner\\.${owner.pid}\\.`))]);
  return { pid: owner.pid };
}
afterEach(async () => {
  for (const owner of lockOwners.splice(0)) await owner.kill();
});

beforeEach(async () => {
  worker = new WorkerDouble();
  await withGateway(world);
});

describe("hire: the whole loop", () => {
  it("accepts, buys once per seq through the witness, supplies the exact text, verifies the signed answer, decides", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const result = await hire();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ended).toBe("done");
    expect(result.record.acceptance?.valid).toBe(true);
    expect(result.record.result).toMatchObject({ valid: true });
    expect(result.verdict?.worker).toEqual({ ensName: "research.subetha-agents.eth", address: worker.address, block: "7000000", acceptanceValid: true, answerSignatureValid: true });
    expect(result.verdict?.summary).toMatchObject({ paidCalls: 1, verifiedCalls: 1, quotes: "all_matched" });
    // Through the witness, with an ENS worker: the task list, then the witness lines and the ENS signature's scope.
    // No common-operator line unless the deps say one operator runs every party.
    expect(result.verdict?.nonClaims).toEqual([...TASK_NON_CLAIMS, ...WITNESS_NON_CLAIMS, ENS_SIGNATURE_NON_CLAIM]);
    expect(result.verdict?.nonClaims).not.toContain(COMMON_OPERATOR_NON_CLAIM);
    const saved = JSON.parse(readFileSync(path.join(world.home, "task-verdict.json"), "utf8")) as { nonClaims: string[] };
    expect(saved.nonClaims).toEqual(result.verdict?.nonClaims);
    // W received the decrypted response, as the exact supplied text, with its digest.
    expect(worker.supplied).toHaveLength(1);
    expect(worker.supplied[0]).toMatchObject({ seq: 1, outcome: "verified", callNumber: 1, text: '{"data":{"priceUsdcPerWeth":"3120.55"}}' });
    // The hire record keeps the text itself, so 7.2 is recomputable.
    expect(result.record.supplied[0]).toMatchObject({ seq: 1, text: worker.supplied[0]!.text, textSha256: worker.supplied[0]!.textSha256 });
    expect(result.record.seqs[0]!.history.map((entry) => entry.state)).toEqual(["received", "planning", "call_ended", "supplying", "supplied"]);
    // The binding W signed names R's mandate digest and payer.
    expect(worker.accepted?.hire).toMatchObject({ requester: world.payer, endpoint: "https://worker.example/mcp", ensBlock: "7000000" });
    expect(world.router.counts.purchase).toBe(1);
  });

  it("an acceptance signed by another key ends worker_not_authenticated before anything is paid", async () => {
    worker.signWith = generatePrivateKey();
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const result = await hire();
    expect(result.ok && result.ended).toBe("worker_not_authenticated");
    expect(world.router.counts.quote).toBe(0);
    expect(worker.calls).toEqual(["accept_task"]);
  });

  it("an acceptance that arrives after the binding expired authenticates nothing: no quote, signature or purchase", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const accept = worker.acceptTask.bind(worker);
    worker.acceptTask = async (input) => {
      const output = await accept(input);
      world.clock = input.hire.expiresAtMs; // the answer was delayed past the binding's expiry
      return output;
    };
    const result = await hire();
    expect(result.ok && result.ended).toBe("worker_not_authenticated");
    expect({ quote: world.router.counts.quote, sign: world.router.counts.sign, purchase: world.router.counts.purchase }).toEqual({ quote: 0, sign: 0, purchase: 0 });
  });

  it("an answer signature that does not match R's own transcript is reported in the worker section only", async () => {
    worker.tamperAnswerSignature = true;
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const result = await hire();
    expect(result.ok && result.verdict?.worker).toMatchObject({ acceptanceValid: true, answerSignatureValid: false, reason: "answer_signature_invalid" });
    expect(result.ok && result.verdict?.summary.verifiedCalls).toBe(1);
  });

  it("an API that is not in the task is refused without paying; supplied as `refused`", async () => {
    worker.script = [{ seq: 1, apiId: "btc-price" }, "done"];
    worker.claims = [];
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
    expect(worker.supplied[0]).toMatchObject({ seq: 1, outcome: "refused", reason: "api_not_allowed" });
    expect(world.router.counts.quote).toBe(0);
  });
});

describe("hire: lane W tool semantics", () => {
  it("get_result answers waiting until done; R waits and then verifies the signed result", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    worker.waitingResults = 2;
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
    expect(result.ok && result.verdict?.worker.answerSignatureValid).toBe(true);
    expect(worker.calls.filter((tool) => tool === "get_result")).toHaveLength(3);
  });

  it("task_closed on supply_result: no more results are sent; the signed result is collected", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    worker.closeOnSupply = true;
    worker.claims = [];
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
    expect(worker.calls.filter((tool) => tool === "supply_result")).toHaveLength(1);
    expect(world.router.counts.purchase).toBe(1);
  });
});

describe("audit (6.5): read-only re-check of the evidence", () => {
  it("re-derives a hire's evidence with no disagreement, writes only audit.json, appends nothing", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await hire();
    const { auditTask } = await import("../../agents/requester/src/audit.js");
    const ledgerBefore = readFileSync(path.join(world.home, "ledger.jsonl"), "utf8");
    const posts = world.gateway!.counts.posts + world.gateway!.counts.gets;
    const audited = await auditTask({ lab: world.lab }, { home: world.home });
    expect(audited.ok).toBe(true);
    if (!audited.ok) return;
    expect(audited.report.disagreements).toBe(0);
    expect(audited.report.calls[0]).toMatchObject({ derivedVerified: true, savedVerified: true, ledgerVerified: true });
    expect(audited.report.calls[0]!.checks).toMatchObject({ callMatchesReservation: true, bundleMatchesGateway: true, bundleBoundToRouterAttest: true, statusIsThisPurchase: true, routerPredicateHolds: true, releaseIsThisPurchase: true, freshDecryptOk: true, proofVerifiedByBinary: true });
    expect(audited.report.hire).toMatchObject({ acceptanceValid: true, answerSignatureValid: true, suppliedDigestsMatch: true });
    expect(readFileSync(path.join(world.home, "ledger.jsonl"), "utf8")).toBe(ledgerBefore);
    expect(world.gateway!.counts.posts + world.gateway!.counts.gets).toBe(posts);
  });

  it("reports a bundle changed after the verdict, a tampered supplied text and a changed task verdict", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await hire();
    const { writeFileSync } = await import("node:fs");
    const { callDirOf } = await import("../../agents/requester/src/plan-call.js");
    writeFileSync(path.join(callDirOf(world.home, 1), "bundle.json"), " " + readFileSync(path.join(callDirOf(world.home, 1), "bundle.json"), "utf8"));
    const hireRecord = JSON.parse(readFileSync(path.join(world.home, "hire.json"), "utf8")) as { supplied: { text: string }[] };
    hireRecord.supplied[0]!.text = "changed";
    writeFileSync(path.join(world.home, "hire.json"), JSON.stringify(hireRecord));
    const verdict = JSON.parse(readFileSync(path.join(world.home, "task-verdict.json"), "utf8")) as { summary: { quotes: string } };
    verdict.summary.quotes = "none_submitted";
    writeFileSync(path.join(world.home, "task-verdict.json"), JSON.stringify(verdict));
    const { auditTask } = await import("../../agents/requester/src/audit.js");
    const audited = await auditTask({ lab: world.lab }, { home: world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.calls[0]!.disagreements).toEqual(expect.arrayContaining(["failed:bundleMatchesGateway", "failed:bundleBoundToRouterAttest"]));
    expect(audited.report.hire?.disagreements).toContain("supplied_digest_mismatch");
    // The bundle change makes the call unverified, so the recomputed claims and summary differ from the saved ones too.
    expect(audited.report.task?.disagreements).toEqual(expect.arrayContaining(["quotes_differ", "claims_differ", "summary_differs"]));
  });

  it("compares the saved task verdict's claims and summary in full, and reports a missing one", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await hire();
    const { writeFileSync, rmSync } = await import("node:fs");
    const { auditTask } = await import("../../agents/requester/src/audit.js");
    const file = path.join(world.home, "task-verdict.json");
    const original = readFileSync(file, "utf8");
    // A claim's status and call number changed, the summary string left intact.
    const verdict = JSON.parse(original) as { claims: { status: string; callNumber: number }[]; summary: Record<string, unknown> };
    expect(verdict.claims.length).toBeGreaterThan(0);
    verdict.claims[0]!.status = "not_found";
    verdict.claims[0]!.callNumber = 2;
    writeFileSync(file, JSON.stringify(verdict));
    let audited = await auditTask({ lab: world.lab }, { home: world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.task?.disagreements).toEqual(["claims_differ"]);
    expect(audited.report.disagreements).toBe(1);
    // A summary count changed (quotes intact).
    const counts = JSON.parse(original) as { summary: Record<string, unknown> };
    counts.summary["verifiedCalls"] = 7;
    writeFileSync(file, JSON.stringify(counts));
    audited = await auditTask({ lab: world.lab }, { home: world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.task?.disagreements).toEqual(["summary_differs"]);
    // No saved verdict at all.
    rmSync(file);
    audited = await auditTask({ lab: world.lab }, { home: world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.task?.disagreements).toEqual(["task_verdict_missing"]);
    // Restored: no disagreement.
    writeFileSync(file, original);
    audited = await auditTask({ lab: world.lab }, { home: world.home });
    if (!audited.ok) throw new Error(audited.reason);
    expect(audited.report.disagreements).toBe(0);
  });
});

describe("audit: derived validity, not the saved flags", () => {
  const edit = async (file: string, change: (value: Record<string, any>) => void) => {
    const { writeFileSync } = await import("node:fs");
    const value = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
    change(value);
    writeFileSync(file, JSON.stringify(value));
  };
  const audit = async () => {
    const { auditTask } = await import("../../agents/requester/src/audit.js");
    const audited = await auditTask({ lab: world.lab }, { home: world.home });
    if (!audited.ok) throw new Error(audited.reason);
    return audited.report;
  };
  const callFile = async (name: string) => path.join((await import("../../agents/requester/src/plan-call.js")).callDirOf(world.home, 1), name);

  beforeEach(async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await hire();
  });

  it("a saved verdict flipped to unverified is reported against the evidence", async () => {
    await edit(await callFile("verdict.json"), (v) => {
      v["verified"] = false;
      v["unverifiedReason"] = "decrypt_failed";
    });
    const report = await audit();
    expect(report.calls[0]).toMatchObject({ derivedVerified: true, savedVerified: false });
    expect(report.calls[0]!.disagreements).toContain("saved_verdict_unverified_but_evidence_supports");
  });

  it("a projection whose attest record or status was changed no longer supports the verified verdict", async () => {
    await edit(await callFile("status.json"), (v) => {
      delete v["private"]["attest"];
    });
    const report = await audit();
    expect(report.calls[0]).toMatchObject({ derivedVerified: false, savedVerified: true });
    expect(report.calls[0]!.disagreements).toContain("failed:bundleBoundToRouterAttest");
    await edit(await callFile("status.json"), (v) => {
      v["status"] = "unknown";
    });
    expect((await audit()).calls[0]!.disagreements).toContain("failed:routerPredicateHolds");
  });

  it("changed saved response bytes are reported, and quotes are re-matched against the fresh decryption", async () => {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(await callFile("response.bin"), '{"data":{"priceUsdcPerWeth":"9999.99"}}');
    const report = await audit();
    expect(report.calls[0]!.disagreements).toContain("saved_response_differs");
    expect(report.task?.quotesRecomputed).toBe("all_matched");
  });

  it("a supplied text removed from the record makes the transcript unverifiable (never the stored digest instead)", async () => {
    await edit(path.join(world.home, "hire.json"), (v) => {
      delete v["supplied"][0]["text"];
    });
    const report = await audit();
    expect(report.hire).toMatchObject({ answerSignatureValid: false, suppliedDigestsMatch: false });
    expect(report.hire?.disagreements).toEqual(expect.arrayContaining(["supplied_digest_mismatch", "supplied_transcript_not_reconstructible", "answer_validity_differs"]));
  });

  it("a deleted stored proof check is reported, not re-created", async () => {
    await edit(await callFile("verdict.json"), (v) => {
      delete v["proofCheck"];
    });
    expect((await audit()).calls[0]!.disagreements).toContain("stored_proof_check_missing");
  });

  it("a verdict of another order is reported even when its flags agree", async () => {
    await edit(await callFile("verdict.json"), (v) => {
      v["orderId"] = "0".repeat(64);
    });
    expect((await audit()).calls[0]!.disagreements).toContain("saved_verdict_identity_differs");
  });

  it("a malformed call record is reported and does not stop the audit", async () => {
    await edit(await callFile("call.json"), (v) => {
      delete v["api"];
    });
    const report = await audit();
    expect(report.calls[0]!.disagreements).toEqual(["call_record_missing_or_malformed"]);
    expect(report.task).toBeDefined();
  });

  it("a missing worker answer is reported when the record says a signed result was received", async () => {
    const { rmSync } = await import("node:fs");
    rmSync(path.join(world.home, "worker-answer.json"));
    expect((await audit()).hire?.disagreements).toContain("worker_answer_missing_or_invalid");
  });
});

describe("hire: the seq state machine", () => {
  it("a re-published seq (normal retry) continues it without a second purchase and without consuming the counter", async () => {
    worker.script = [{ raw: { kind: "call", seq: 1, apiId: "eth-price" } }, { seq: 1, apiId: "eth-price" }, "done"];
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
    expect(world.router.counts.purchase).toBe(1);
    expect(JSON.parse(readFileSync(path.join(world.home, "hire-input.json"), "utf8")).requests).toBe(1);
  });

  it("a known seq with another apiId ends seq_conflict without touching the recorded seq", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, { raw: { kind: "call", seq: 1, apiId: "other-api" } }, "done"];
    const result = await hire();
    expect(result.ok && result.ended).toBe("seq_conflict");
    expect(readHire(world.home)!.seqs).toHaveLength(1);
    expect(readHire(world.home)!.seqs[0]!.apiId).toBe("eth-price");
  });

  it("an out-of-order seq is not recorded and not supplied, but consumes the counter until request_limit", async () => {
    worker.script = Array.from({ length: 8 }, () => ({ raw: { kind: "call", seq: 5, apiId: "eth-price" } }));
    const result = await hire();
    expect(result.ok && result.ended).toBe("request_limit");
    expect(readHire(world.home)!.seqs).toHaveLength(0);
    expect(worker.supplied).toHaveLength(0);
    expect(world.router.counts.quote).toBe(0);
  });

  it("a worker that disappears mid-hire ends worker_gone; the paid call stays verified from R's records", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    worker.goneAt = "supply_result";
    const result = await hire();
    expect(result.ok && result.ended).toBe("worker_gone");
    expect(result.ok && result.verdict?.summary).toMatchObject({ paidCalls: 1, verifiedCalls: 1 });
    expect(readHire(world.home)!.seqs[0]!.history.at(-1)!.state).toBe("supplying");
  });
});

describe("hire: resume", () => {
  it("supplying → resend the persisted payload byte for byte; no second purchase", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    worker.goneAt = "supply_result";
    await hire();
    const persisted = (readHire(world.home)!.seqs[0]!.history.at(-1) as { payload: SupplyResultInput }).payload;
    const again = await hire();
    expect(again.ok && again.ended).toBe("done");
    expect(worker.supplied).toEqual([persisted]);
    expect(world.router.counts.purchase).toBe(1);
  });

  it("planning with no ledger line for the call → plan it now", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    // The process died right after persisting `planning`: simulated by a lab that crashes at keygen once.
    const run = world.lab.run.bind(world.lab);
    let crashed = false;
    world.lab.run = async (args, timeout, log) => {
      if (args[0] === "payer-keygen" && !crashed) {
        crashed = true;
        throw new Error("crash");
      }
      return run(args, timeout, log);
    };
    await expect(hire()).rejects.toThrow("crash");
    // What a REAL kill at that point leaves and the thrown error does not: the hire lock and the plan lock, naming
    // a process that no longer exists. Nothing is removed by hand: the next run takes both over.
    const dead = await killedOwner(path.join(world.home, "hire.lock"), path.join(world.home, "plan.lock"));
    expect(readHire(world.home)!.seqs[0]!.history.at(-1)).toMatchObject({ state: "planning", callNumber: 1 });
    expect(readLedger(path.join(world.home, "ledger.jsonl")).some((line) => line.type === "call_reserved")).toBe(false);
    const lines: string[] = [];
    const result = await hire((line) => void lines.push(line));
    expect(result.ok && result.ended).toBe("done");
    expect(world.router.counts.purchase).toBe(1);
    // Each lock was taken over once, by the run that then held it, and said so once.
    for (const name of ["hire.lock", "plan.lock"]) {
      expect(lines.filter((line) => line.includes(`took over ${path.join(world.home, name)} from process ${dead.pid}, which is gone (no such process; lock age `))).toHaveLength(1);
      expect(readdirSync(path.join(world.home, name))).toEqual(["free"]);
    }
    expect(lines.filter((line) => line.includes("took over"))).toHaveLength(2);
  });

  it("planning with a ledger line → resume that call only (never a new purchase)", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    // Dies after the purchase, during finalize.
    const run = world.lab.run.bind(world.lab);
    let crashed = false;
    world.lab.run = async (args, timeout, log) => {
      if (args[0] === "payer-finalize-order" && !crashed) {
        crashed = true;
        throw new Error("crash");
      }
      return run(args, timeout, log);
    };
    await expect(hire()).rejects.toThrow("crash");
    // As above: the locks of a killed process, taken over by the next run; no file removed.
    await killedOwner(path.join(world.home, "hire.lock"), path.join(world.home, "plan.lock"));
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
    expect(worker.supplied[0]).toMatchObject({ outcome: "verified", callNumber: 1 });
    expect(world.router.counts.purchase).toBe(1);
    expect(world.router.counts.sign).toBe(1);
  });

  it("a decision lock held by a live process on the NEXT unreserved call number: that seq ends refused (failed:lock:another_call_is_being_planned) with nothing reserved, signed or bought; the hire goes on with the next seq", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, { seq: 2, apiId: "eth-price" }, "done"];
    const lock = path.join(world.home, "calls", "1", "verify.lock");
    let owner: LockOwner | undefined;
    let entry: string[] = [];
    let calls = 0;
    /** The Router double's counters and the ledger, as they stand when the hire is about to plan the second seq. */
    let afterFirst: unknown;
    const result = await hireWorker(
      {
        router: world.router,
        lab: world.lab,
        transport: world.transport!,
        worker,
        now: world.now,
        sleep: world.sleep,
        beforeCall: async () => {
          calls += 1;
          if (calls === 1) {
            // Somebody (a recorder, another process) holds the decision lock of call 1, which is not reserved yet.
            mkdirSync(path.dirname(lock), { recursive: true });
            owner = await liveOwner(lock);
            entry = readdirSync(lock);
          } else if (calls === 2) {
            afterFirst = {
              counts: { quote: world.router.counts.quote, sign: world.router.counts.sign, purchase: world.router.counts.purchase },
              ledger: readLedger(path.join(world.home, "ledger.jsonl")).map((line) => line.type),
              seq1: readHire(world.home)!.seqs[0]!.history.map((step) => [step.state, (step as { reason?: string }).reason]),
              lock: readdirSync(lock),
            };
            expect((await owner!.release(lock)).result).toBe("released");
          }
        },
      },
      { home: world.home, handoffDir: world.handoff, trust: "lab-fixture-ca", worker: snapshot(), requester: world.payer, instruction: "Report the ETH reference price.", apis: [API], idleTimeoutMs: 30_000 },
    );
    // Seq 1: terminal refusal; nothing was quoted, reserved, signed or bought for it, and the holder's entry stayed.
    expect(afterFirst).toEqual({ counts: { quote: 0, sign: 0, purchase: 0 }, ledger: [], seq1: expect.arrayContaining([["refused", "failed:lock:another_call_is_being_planned"]]), lock: entry });
    // ... and it is ended for good: already supplied to the worker as failed with that reason, never planned again.
    expect((afterFirst as { seq1: unknown[][] }).seq1.at(-1)![0]).toBe("supplied");
    expect(worker.supplied[0]).toMatchObject({ seq: 1, outcome: "failed", reason: "lock:another_call_is_being_planned" });
    // The hire went on: seq 2 was planned (as call 1, the number that was never reserved), paid once and verified.
    expect(result.ok && result.ended).toBe("done");
    expect(calls).toBe(2);
    expect({ quote: world.router.counts.quote, sign: world.router.counts.sign, purchase: world.router.counts.purchase }).toEqual({ quote: 1, sign: 1, purchase: 1 });
    expect(readLedger(path.join(world.home, "ledger.jsonl")).filter((line) => line.type === "call_reserved").map((line) => line.callNumber)).toEqual([1]);
    expect(worker.supplied.map((item) => [item.seq, item.outcome])).toEqual([[1, "failed"], [2, "verified"]]);
    expect(readHire(world.home)!.seqs[0]!.history.at(-1)).toMatchObject({ state: "supplied" });
  });

  it("a hire lock held by a LIVE run refuses a second run as before (hire_in_progress) and is left as it is; released, the hire runs", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const lock = path.join(world.home, "hire.lock");
    const owner = await liveOwner(lock);
    const entry = readdirSync(lock);
    expect(await hire()).toEqual({ ok: false, reason: "hire_in_progress" });
    expect(readdirSync(lock)).toEqual(entry);
    expect(worker.calls).toEqual([]);
    expect(world.router.counts.quote).toBe(0);
    expect((await owner.release(lock)).result).toBe("released");
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
  });

  it("a hire lock FILE of an older build refuses the run as before and is left byte for byte; removed by hand, the hire runs", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const lock = path.join(world.home, "hire.lock");
    writeFileSync(lock, "");
    const before = statSync(lock);
    expect(await hire()).toEqual({ ok: false, reason: "hire_in_progress" });
    const after = statSync(lock);
    expect(after.isFile()).toBe(true);
    expect(readFileSync(lock).length).toBe(0);
    expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({ ino: before.ino, mtimeMs: before.mtimeMs });
    expect(worker.calls).toEqual([]);
    rmSync(lock);
    const result = await hire();
    expect(result.ok && result.ended).toBe("done");
  });

  it("a hire lock whose owner cannot be confirmed gone is never taken over; it is reported once, however often the hire is asked", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    const lock = path.join(world.home, "hire.lock");
    const dead = await killedOwner(lock);
    // The same dead pid under an entry without a boot id: nothing confirms the death.
    rmSync(lock, { recursive: true });
    const entry = ownerEntryName({ pid: dead.pid, start: "u", pidns: "u", bootId: "u", machineId: "u", atMs: 1, token: "0123456789abcdef0123456789abcdef" });
    mkdirSync(path.join(lock, entry), { recursive: true });
    const lines: string[] = [];
    for (let asked = 0; asked < 3; asked += 1) expect(await hire((line) => void lines.push(line))).toEqual({ ok: false, reason: "hire_in_progress" });
    expect(readdirSync(lock)).toEqual([entry]);
    expect(worker.calls).toEqual([]);
    expect(lines.filter((line) => line.includes(`requester: ${lock} is held and its owner cannot be confirmed gone (boot_unknown; process ${dead.pid}; lock age `))).toHaveLength(1);
    expect(lines.some((line) => line.includes("took over"))).toBe(false);
  });

  for (const next of ["done", "another seq"] as const) {
    it(`an acknowledgement lost after W persisted the supply, W then answering ${next}: R reconciles first, the transcript stays whole`, async () => {
      worker.script = next === "done" ? [{ seq: 1, apiId: "eth-price" }, "done"] : [{ seq: 1, apiId: "eth-price" }, { seq: 2, apiId: "btc-price" }, "done"];
      worker.loseAckOnce = true;
      const first = await hire();
      expect(first.ok && first.ended).toBe("worker_gone");
      expect(readHire(world.home)!.seqs[0]!.history.at(-1)!.state).toBe("supplying");
      const again = await hire();
      expect(again.ok && again.ended).toBe("done");
      // The pending seq was re-sent (identical, acknowledged) before next_action was asked again.
      const calls = worker.calls.slice(worker.calls.lastIndexOf("accept_task") + 1);
      const resumeStart = calls.indexOf("supply_result", calls.indexOf("supply_result") + 1);
      expect(calls.slice(resumeStart, resumeStart + 2)).toEqual(["supply_result", "next_action"]);
      expect(readHire(world.home)!.supplied.map((item) => item.seq)).toEqual(worker.supplied.map((item) => item.seq).sort());
      expect(again.ok && again.verdict?.worker.answerSignatureValid).toBe(true);
      expect(world.router.counts.purchase).toBe(1);
    });
  }

  it("the planner asserts the hire's call number under its lock: a mismatch signs and buys nothing", async () => {
    const { planCall } = await import("../../agents/requester/src/plan-call.js");
    const planned = await planCall({ router: world.router, lab: world.lab, transport: world.transport!, now: world.now }, { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca", expectCallNumber: 2 });
    expect(planned).toMatchObject({ ok: false, stage: "internal", reason: "call_number_mismatch", signed: false });
    expect({ quote: world.router.counts.quote, sign: world.router.counts.sign, purchase: world.router.counts.purchase }).toEqual({ quote: 0, sign: 0, purchase: 0 });
    expect(readLedger(path.join(world.home, "ledger.jsonl"))).toEqual([]);
  });

  it("an ended hire without a worker result (not worker_gone) is final: no worker call, no new purchase on a later run", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    worker.goneAt = "supply_result";
    const first = await hire();
    expect(first.ok && first.ended).toBe("worker_gone");
    // Marked as an idle timeout instead (an end that is not resumable), with no worker result recorded.
    const { writeFileSync } = await import("node:fs");
    const inputFile = path.join(world.home, "hire-input.json");
    const input = JSON.parse(readFileSync(inputFile, "utf8")) as Record<string, unknown>;
    writeFileSync(inputFile, JSON.stringify({ ...input, ended: "idle_timeout" }));
    expect(readHire(world.home)!.result).toBeUndefined();
    const before = { calls: worker.calls.length, purchase: world.router.counts.purchase, quote: world.router.counts.quote };
    const again = await hire();
    expect(again.ok && again.ended).toBe("idle_timeout");
    expect(again.ok && again.verdict?.summary).toMatchObject({ paidCalls: 1, verifiedCalls: 1 });
    expect({ calls: worker.calls.length, purchase: world.router.counts.purchase, quote: world.router.counts.quote }).toEqual(before);
  });

  it("an ended hire is not run again; its verdict is rebuilt from the records", async () => {
    worker.script = [{ seq: 1, apiId: "eth-price" }, "done"];
    await hire();
    const before = worker.calls.length;
    const again = await hire();
    expect(again.ok && again.ended).toBe("done");
    expect(worker.calls.length).toBe(before);
  });
});

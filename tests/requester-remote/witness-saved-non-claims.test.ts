/**
 * A witness verdict saved before `WITNESS_NON_CLAIMS[1]` followed the body-privacy state (it carries the old,
 * unconditional line) is returned as recorded: a verified witness call is read back through `savedVerifiedVerdict`
 * in `agents/requester/src/verify.ts`, which does not compare `nonClaims` with the current list (the exact comparison,
 * `parseSavedVerdict`, applies only to requester-executor and worker-executor calls).
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { callDirOf, planCall } from "../../agents/requester/src/plan-call.js";
import { verifyCall } from "../../agents/requester/src/verify.js";
import { NON_CLAIMS, WITNESS_NON_CLAIMS } from "../../packages/protocol/src/index.js";
import { newWorld, TARGET, withGateway, type World } from "./world.js";

const OLD_LINE =
  "that the Verifier saw nothing of the call: it sees the full request, including its payment header, and the status line and receipt header; it does not see the response body through the protocol";

let world: World;
beforeEach(() => {
  world = newWorld();
});
afterEach(async () => {
  await world.cleanup();
});

const deps = () => ({ router: world.router, lab: world.lab, now: world.now, sleep: world.sleep, ...(world.transport === undefined ? {} : { transport: world.transport }) });

describe("a saved witness verdict with the old WITNESS_NON_CLAIMS[1]", () => {
  it("is returned exactly as recorded, not decided again and not rejected", async () => {
    await withGateway(world);
    expect(await planCall(deps(), { home: world.home, handoffDir: world.handoff, target: TARGET, trust: "lab-fixture-ca" })).toMatchObject({ ok: true });
    const first = await verifyCall(deps(), { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(first).toMatchObject({ ok: true, recorded: "now", verdict: { verified: true } });
    if (!first.ok) return;
    expect(first.verdict.nonClaims).toEqual([...NON_CLAIMS, ...WITNESS_NON_CLAIMS]);

    // The verdict as an earlier release wrote it: the same record with the unconditional line.
    const file = path.join(callDirOf(world.home, 1), "verdict.json");
    const saved = JSON.parse(readFileSync(file, "utf8")) as { nonClaims: string[] };
    const index = saved.nonClaims.indexOf(WITNESS_NON_CLAIMS[1]!);
    expect(index).toBe(NON_CLAIMS.length + 1);
    saved.nonClaims[index] = OLD_LINE;
    writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`);

    const again = await verifyCall(deps(), { home: world.home, handoffDir: world.handoff, callNumber: 1 });
    expect(again).toMatchObject({ ok: true, recorded: "earlier", verdictFile: file, verdict: { verified: true } });
    if (!again.ok) return;
    expect(again.verdict).toEqual(saved);
    expect(again.verdict.nonClaims[index]).toBe(OLD_LINE);
    // The first line, by which the report recognizes a witness verdict, is the same in old and new verdicts.
    expect(again.verdict.nonClaims).toContain(WITNESS_NON_CLAIMS[0]);
  });
});

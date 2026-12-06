/**
 * `poc serve`'s submit request with the optional `notAfterMs` (packages/toolkit/src/serve.ts, `answer`): absent, the
 * request is handled exactly as before; present, it is checked after the readiness refresh and right before the
 * mandate is created, and a passed one creates nothing. The core is a recording double.
 */
import { describe, expect, it } from "vitest";

import type { RequesterCore, Result } from "../../agents/requester-mcp/src/core.js";
import type { NewWorkGate } from "../../packages/toolkit/src/mcp.js";
import { answer, MAX_NOT_AFTER_AHEAD_MS } from "../../packages/toolkit/src/serve.js";

const TERMS = { name: "worker-local.subetha-agents.eth", task: "Report the ETH mark price.", allowedApis: ["eth-snapshot"], perCallMax: "11000", totalMax: "11000", maxCalls: 1, expiresInMinutes: 20 };

function recordingCore(): { core: RequesterCore; calls: { op: string; input: unknown }[] } {
  const calls: { op: string; input: unknown }[] = [];
  const core = {
    createMandate(input: unknown): Result<Record<string, unknown>> {
      calls.push({ op: "createMandate", input });
      return { ok: true, value: { mandateId: "mandate-1" } };
    },
    async hireEns(input: unknown): Promise<Result<Record<string, unknown>>> {
      calls.push({ op: "hireEns", input });
      return { ok: true, value: { taskId: "task-000000000001", state: "queued" } };
    },
    guarded<T>(result: Result<T>): Result<T> {
      return result;
    },
  } as unknown as RequesterCore;
  return { core, calls };
}

const readyAfter = (ms: number): NewWorkGate => ({ ready: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), ms)) });

describe("submit with notAfterMs", () => {
  it("absent: the request is handled exactly as before", async () => {
    const plain = recordingCore();
    const result = await answer(plain.core, undefined, "submit", { ...TERMS });
    expect(result).toEqual({ ok: true, value: { taskId: "task-000000000001", state: "queued" } });
    expect(plain.calls).toEqual([
      { op: "createMandate", input: { allowedApis: ["eth-snapshot"], perCallMax: "11000", totalMax: "11000", maxCalls: 1, expiresInMinutes: 20 } },
      { op: "hireEns", input: { mandateId: "mandate-1", task: TERMS.task, name: TERMS.name } },
    ]);
  });

  it("fresh: accepted, and the core sees the same inputs as without it", async () => {
    const plain = recordingCore();
    await answer(plain.core, undefined, "submit", { ...TERMS });
    const fresh = recordingCore();
    const result = await answer(fresh.core, undefined, "submit", { ...TERMS, notAfterMs: Date.now() + 60_000 });
    expect(result).toMatchObject({ ok: true, value: { taskId: "task-000000000001" } });
    expect(fresh.calls).toEqual(plain.calls);
  });

  it("stale: refused before any mandate (and so before any ledger write or task)", async () => {
    const stale = recordingCore();
    const result = await answer(stale.core, undefined, "submit", { ...TERMS, notAfterMs: Date.now() - 1 });
    expect(result).toMatchObject({ ok: false, error: "submission_stale" });
    expect(stale.calls).toEqual([]);
  });

  it("delayed processing before mandate creation: refused when the readiness refresh outlasts notAfterMs", async () => {
    const delayed = recordingCore();
    const result = await answer(delayed.core, undefined, "submit", { ...TERMS, notAfterMs: Date.now() + 40 }, readyAfter(120));
    expect(result).toMatchObject({ ok: false, error: "submission_stale" });
    expect(delayed.calls).toEqual([]);
    const quick = recordingCore();
    expect(await answer(quick.core, undefined, "submit", { ...TERMS, notAfterMs: Date.now() + 5_000 }, readyAfter(10))).toMatchObject({ ok: true });
  });

  it("malformed or too far ahead: refused, nothing created", async () => {
    for (const notAfterMs of ["123", 1.5, Number.MAX_SAFE_INTEGER + 2, Date.now() + MAX_NOT_AFTER_AHEAD_MS + 60_000, null, {}]) {
      const bad = recordingCore();
      expect(await answer(bad.core, undefined, "submit", { ...TERMS, notAfterMs }), String(notAfterMs)).toMatchObject({ ok: false, error: "bad_not_after" });
      expect(bad.calls).toEqual([]);
    }
  });
});

**REQUEST_CHANGES — execution should not start yet.**

Both round-2 MUSTs are closed: the transport widening compiles, and A2/CZ1 now agree on `InboundRecord` and `callNonClaims`.

I independently ran TypeScript with an **in-memory CompilerHost overlay**, restoring the affected protocol files to `dfd34e7` before applying the specified plumbing:

- Baseline, A1, A2: **0 diagnostics** each.
- C1 transport-local widening alone: the expected **3 TS2322 errors**, at `plan-call.ts:404`, `:411`, `verify.ts:309`.
- Adding C1’s two authorized type edits: **0 diagnostics**.

This checks the interface plumbing, not the future implementations. No files were changed; runtime tests were not run.

**MUST — A2/CZ1:** [4A’s `InboundPin`](specs/requester-executor-tasks.md:338) conflicts with `ZUSDC_PIN` and design §14.3. `{ asset: "zusdc" } & typeof ZUSDC_PIN` uses the same property for the asset discriminator and token address. Its resulting `asset` type is `"zusdc"`; it cannot carry the required address. The USDC arm instead uses `assetAddress`. Preserve design §14.3’s `kind` discriminator specifically for pins, or consistently rename the address field in both the constant and pin contract. Record/non-claims shapes can remain unchanged.

**SHOULD — fix in passing:**

- **A1:** its brief lists three arguments for `parseSwitchingProtocols`; 4A correctly includes `rawHeaders` as the fourth-argument signature’s third parameter, needed for §3.6 duplicate-header validation.
- **C1:** align the brief’s `resumeSession(..., deps)` with 4A’s `transport` parameter.
- **C2:** remove the stale assertion that C1 edits `verify.ts`.

Reviewed: tasks, design revision 6 §§3/5/6/14, and affected protocol/requester types. No other blocking mismatch found.

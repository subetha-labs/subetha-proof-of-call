VERDICT: REVISE

- **must — `packages/protocol/src/witness.ts:206`, `agents/worker/src/agent.ts:64`, design §6.2.** The stricter text validator rejects output from the required existing `responseTextOf` rule. Reproduced with `"a".repeat(1999) + "😀"`: truncation splits the surrogate pair, and `parseSupplyResultInput` rejects the verified response as `text`. T6 cannot supply this legitimate response. Smallest fix: make truncation surrogate-safe before hashing/persisting, share that rule between flows, and add this boundary regression test. Keep rejecting lone surrogates at the protocol boundary.

- **should — `packages/protocol/src/witness.ts`, `canonicalFinalOrder` size guard.** Accepted orders do not always round-trip. A permitted 16-KiB header containing quotes produces 33,296 canonical bytes through `finalOrderBytes`, then fails `canonicalFinalOrder(..., "exact")` with `final_order_size`. JSON escaping doubles those characters. Allow for escaped header size in the byte limit and test maximum-length quote/backslash values.

- **nit — `specs/witness-design.md:965`, `isChecksumAddress` documentation.** “An all-lowercase address is refused” is inaccurate. Some correct EIP-55 addresses are entirely lowercase; the implementation correctly accepts `0xde709f2102306220921060314715629080e2fb77`. Say “must equal its EIP-55 representation” and add that known-answer case.

Checks: `npm run types` passed; all 41 witness tests passed using `--configLoader native`. Default test startup was blocked by the read-only cache directory. Reviewed the four changed files against the requested specifications and compatibility sources; no files changed.

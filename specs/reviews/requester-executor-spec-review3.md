**APPROVE — implementation may start; carry the SHOULDs below into the named lanes.**

The five round-2 MUSTs are closed at the design-safety level:

1. **Containment:** §5.5 requires fresh gated supervisors for proving, durable identities before release, and fail-closed recovery without heuristic signalling.
2. **Success/retry:** §5.5 distinguishes normal closure from failure, limits retries to pre-claim refusals or authoritative absence, repeats preparation, and persists the three-attempt bound.
3. **Deadlines:** §5.4 step 12b explicitly re-checks after durable publication and before dialing; failure retains the claim.
4. **Wire contract:** §5.3 supplies canonical encoding, strict fields/headers, view reads, error envelopes, status mapping, and 426/101 requirements.
5. **Ownership:** §10.1 assigns the previously missing paths and provides arbitration for additional changes. No competing file owners found.

I found no remaining design-level path to another party’s Verifier accept, duplicate payment, provider-session replay after a crash, or disclosure beyond the stated boundaries. The following implementation guesses remain:

- **SHOULD — C: prover token propagation.** §5.5 gives every prover supervisor a fresh token, but the retained executor directory still carries the session token. How does an orphaned prover’s argument list carry its *new* token? Specify this before implementing recovery and test supervisor death during prove. Literal reuse of the directory currently leads to `cleanup_unconfirmed`, safely blocking cleanup and further calls rather than identifying the prover.
- **SHOULD — A: helper imports.** §10.5 asks A to import ID/hex patterns from `witness.ts`, but those constants are private, while §10.1 permits only the error-table addition there. Decide whether to duplicate the patterns locally or authorize exports.
- **SHOULD — B: lifecycle handoff.** The prescribed `attachSession` result omits the forwarding deadline and an explicit capacity-release handle. Define how the upgrade handler receives `sessionBy` and how `onEnd` releases capacity exactly once, including failure while writing `101`. This is internal to B.
- **SHOULD — C/E: executable test contract.** Freeze the fake executor’s session/prove arguments, output fixtures, and `testPausePoint` names before E writes the crash harness; §10.5 currently leaves these shared details implicit.
- **NIT — D/E:** D’s forbidden-phrase test must allow quoted negations/non-claims. E’s acceptance wording should preserve §8.1’s explicit “partly met” fallback.

Reviewed `specs/requester-executor.md` and supporting protocol, HTTP, transport, supervisor, and containment code. No files changed; no tests run. This approves implementation only; Caddy, platform containment, local Router composition, and paid testnet acceptance remain gated as specified.

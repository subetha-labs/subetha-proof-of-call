You are an independent, read-only reviewer. Do not modify any file.

Review this repository (the hackathon submission "subetha-delegate"): a requester agent A delegates a task to a worker agent B; B uses a specified paid API through the SubEtha Router's existing zkTLS private purchase; A verifies afterwards. Read `README.md`, `specs/agent-delegation-requirements.md`, `specs/agent-delegation-design.md`, then the code under `packages/protocol`, `agents/requester`, `agents/worker`, the tests, `demo/`, and `evidence/`.

Check:
1. Safety of the requester: can anything outside the mandate be signed or paid (policy check completeness: host/path/method, per-call cap incl. Router fee, total cap and call count against the ledger, expiry, order_id binding to the task, TLS-mode disclosure)? Is the ledger reservation written durably BEFORE signing, and is an uncertain outcome counted as spent? Any path that retries a payment automatically?
2. The verdict: does `verified` require BOTH the Router's verified delivery for THIS payment (correct fields compared against the intent: target host/path/method, intent digest, status) AND the requester's own local decryption with the intent and release bound? Can a worker make an unverified call look verified, or reuse evidence from another call or task? What exactly does a `verified` verdict NOT prove, and does the code/README overclaim anywhere?
3. Secrets: do the hand-off directory, logs, evidence files, or committed files contain or leak the payer private key, the Grumpkin secret, the ownerKey, or anything the worker must not have beyond the single-use payment header it needs? Are file permissions set where they should be?
4. The worker: does it refuse a hand-off whose target differs from the task envelope? Is there input it trusts that it should not?
5. Evidence and docs: are the statements in `README.md`, `docs/HACKATHON.md` and `evidence/` honest and consistent with the code (what was run on testnet, what is pre-existing vs. built during the event)? Any local absolute path, key material, or bearer value committed?
6. Bugs and test gaps that matter for a live demo in the next two days (not style).

Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings tagged must-fix / should-fix / note with file and line evidence. Keep it under 900 words.

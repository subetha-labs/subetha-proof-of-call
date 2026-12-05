REVISE

**MUST**

- `agents/requester-mcp/src/core.ts:690` — Daemon restart skips resumable `worker_gone` hires. `unfinishedHire()` only accepts an absent `ended` field, while `Hire.#run` explicitly permits `worker_gone` without a result. Such a task normally already has a verdict, so neither restart condition queues it. **Fix:** share the hire’s resumability predicate with `resumeTasks`. Test a socket-level daemon restart after W1 disappears following child supply; assert completion without another purchase or child.

- `agents/requester/src/audit-children.ts:246` — Child auditing reconstructs only call supplies using `suppliedFromTexts(hire)`. A depth-one worker can legitimately request a forbidden hire, receive `hire_not_allowed`, then sign its transcript including that refusal. The runner verifies this correctly, but the audit omits the child’s `hire-seqs.json`, reports a different supplied digest, and rejects the valid signature. **Fix:** validate and incorporate hire-seq supplies for every node, and verify child answers with the delegated signature builder. Add an audit assertion to the existing “a child cannot hire” test.

- `agents/requester-mcp/src/core.ts:1025` — `get_result` drops `childTaskId` from claims and omits the delegated verdict section. A matched child claim therefore appears as merely “call 1,” potentially indistinguishable from the root’s own call 1. Child-only spending also appears as zero in `spent`, without the tree totals or child call evidence. **Fix:** preserve composite claim identities, expose the child verdicts and ancestor usage, and explicitly distinguish root-only ledger totals from whole-tree totals. Extend the e2e test to inspect `get_result`, including overlapping root/child call numbers.

- `agents/requester/src/audit-children.ts:646` — Journal existence alone makes audit routing fail open when the journal is missing. A delegated task with no child claims or child-result supplies can fall back to the default auditor and report zero disagreements after `tree.jsonl` disappears; that auditor never checks delegated metadata or the saved delegated section. **Fix:** recognize delegated mode from persisted hire/task terms as well as journal presence, and report a missing journal through the delegated audit. Test deletion of the journal from a completed delegated task that made only an own call.

**SHOULD**

- `agents/requester/src/audit-children.ts:395` — `UNJOURNALED_REFUSALS` and the conflict exception at line 450 accept histories that the revised DH-4 writer never produces and `validateHireSeqs` rejects. The terminal-parent decision itself is sound; retaining these exceptions weakens the audit’s consistency check. **Fix:** require journal-backed refusals for this format, or isolate explicitly supported legacy behavior. Add an audit test for an injected unjournaled conflict refusal.

- `tests/integration/delegated-e2e.test.ts:220` — The new test proves the successful transport/signature path, but never restarts the service, requests `get_result`, or exercises a refused child hire. These omissions conceal the defects above. **Fix:** add those cases and a real process-kill recovery test; exception-based recovery releases locks through `finally` and does not establish crash recovery behavior.

**NIT**

- `agents/requester/src/hire.ts:765` — The comment still says `worker-answer.json` contains only own claims. **Fix:** describe both files as retaining the whole answer.

The `openTree → ended` ordering is appropriate: it preserves direct root resumption and fails closed on corrupt accounting even for ended hires. I found no bypass in the new `verifyDelegatedAnswer` call.

Reviewed the specification, runner/accounting paths, signature implementation, audit and result/report readers, daemon lifecycle, and integration tests. No files changed. `npm run types` passed. Targeted tests could not start because the read-only sandbox blocked Vite’s temporary configuration write.

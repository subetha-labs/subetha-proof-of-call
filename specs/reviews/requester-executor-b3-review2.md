REQUEST_CHANGES

The raw-Upgrade compatibility result remains accepted. One emergency-procedure issue blocks approval of the runbook as F1’s gate.

**MUST — Emergency termination is not reliably immediate. Owner: runbook.**  
`live/DEPLOY.md:1032–1051` presents restarting the live service as a way to end a stream **now**. However, `live/src/main.ts:170–183` waits for ongoing work, and `witness/src/gateway.ts:695` drains the execution scheduler without immediately destroying session sockets. The service unit allows 830 seconds for stopping. A session can therefore continue and end normally before process exit; `failed/interrupted` is not its guaranteed outcome.

Also, `pause` refuses new admissions but allows already-admitted authentication/dial work to finish, as the earlier runbook correctly explains. “So that nothing new attaches” is too strong. Remove ordinary restart from the immediate-cutoff options or document a separately verified immediate procedure and its consequences. Retain the explicitly disclosed whole-site outage for stopping Caddy.

Round-1 disposition:

| Finding | Status |
|---|---|
| MUST F-3: disconnects and design qualification | **Resolved for B3**; public-path acceptance remains F1 |
| MUST reload semantics/emergency cutoff | **Partly resolved**; planned reload policy is clear, emergency issue above remains |
| MUST F-7: logging protection | **Resolved**, with verification wording correction below |
| MUST evidence sanitization | **Resolved** |
| SHOULD edge responses | **Resolved**, including the chunked-body qualification |
| SHOULD evidence claims/task wording | **Partly resolved**; result and measurement limits improved, but B3’s task brief still assigns the real-binary check to B3 |
| NIT F-6 | **Resolved/accepted** |

Section A supports the **observed**, bounded claim: 12 initial disconnect trials through Caddy, plus 12 direct controls; six authentication-phase trials per path. It does not establish every pre-101 timing. The dial hold occurs after durable claim and Verifier accept; consuming the session matches the gateway code and direct controls, and is adequately disclosed. Deferring public-path repetition to F1 is acceptable because commissioning is restricted and failure explicitly blocks subsequent paid acceptance.

Other corrections, nonblocking individually:

- **Owner: runbook.** `caddy adapt --config …` checks the file, not the running configuration (`live/DEPLOY.md:872`). Label it accordingly or read back the active configuration. The marker-based 502 test is useful; explicitly schedule its stop/restart window and shared-service outage rather than referring backwards to an already-completed deployment stop.
- **Owner: F1/runbook.** The checklist requires two payers while permitting exactly one until every check passes. Permit two operator-controlled commissioning payers explicitly.
- **Owner: evidence/design.** Prefer “survived the tested reloads” over “outlives any number of reloads.” The detailed evidence correctly states the narrower observation.

I found no host-identifying IPs, filesystem absolute paths, or apparent secrets in the evidence; remaining addresses are loopback/documentation ranges. Reviewed the evidence, template, template test, task amendment, runbook, and relevant shutdown/admission code. No files changed; `git diff --check` passed.

I could not independently verify the host runs, scratch harness, cleanup, active logging configuration, public-path behavior, real-binary session, or live systemd stop behavior. Tests were not executed.

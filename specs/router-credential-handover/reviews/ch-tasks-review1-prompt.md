You are an independent, read-only reviewer. Do not modify any file.

Review the task breakdown `docs/credential-handover-tasks.md` in this repository (appended below). Its inputs are the approved requirements `docs/credential-handover-requirements.md` v2.4 and design `docs/credential-handover-design.md` v3.1 (both in the working tree; you approved the design in `.claude_workflow/local/ch-design-review4.md`).

Check only:
1. Coverage: is every part of the design (sections 2 to 8 and the touch points in section 9) and every acceptance condition AC-1..AC-13 assigned to a task with a completion condition? Name anything unassigned.
2. Order and dependencies: can each task be implemented and tested with only earlier tasks done? Name a task that needs something from a later task.
3. Risk: is any task too large to review as one diff, or missing a regression check on existing behaviour it touches (in particular T-2 store/budget replay, T-4 the `to` check on all x402 EVM instances, T-5 the private rail extraction, T-7 composition without dynamic/private)?

Do not redesign and do not review writing style. Answer with a verdict on the first line, exactly one of `APPROVE`, `APPROVE WITH CHANGES`, `REVISE`; then findings tagged must-fix / should-fix / note. Keep it under 400 words.

--- tasks follow ---

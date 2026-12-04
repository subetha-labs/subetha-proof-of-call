1. **P2 — Must fix before commit:** [RECORDING.ja.md:293](demo/video/RECORDING.ja.md#L293) opens the report as a local browser file without hiding the address bar. That exposes its absolute home-directory path. The relative-path prompt at line 286 also does not sanitize tool output: `get_result` returns `reportFileAbsolute` ([core.ts:556](agents/requester-mcp/src/core.ts#L556)), which could appear during the full-session scroll at line 289. Specify a recording crop that excludes browser chrome and terminal paths, and keep raw tool results collapsed or sanitize the recording view.

Other checks:

- R2 is supported as **no requester funding key or Router credentials supplied to the process**, not filesystem isolation. The draft explicitly acknowledges the same OS user and shared Claude login.
- R4’s zero calls, zero matched quotes and zero spend are supported by the code and earlier evidence. “Its answer reads just as well” is subjective; the fabricated answer supplies plausible figures but omits the requested comparison. Validate that phrasing against take 2.
- S11 is an actual offline policy refusal before signing, with no funding key or reachable Router. It costs nothing and uses a separate free-run rate bucket, not the hourly paid limit.
- The ten table lines exactly match narration: **318 words**, with matching scene IDs. No prohibited “delegate”/“delegation” wording found.
- Planned duration, own voice, no speed-up and brief self-introduction satisfy the stated requirements.
- The rehearsal correctly distinguishes the successful model hire from the refused cheating hire. The supplied evidence records earlier sessions, not that rehearsal, so its exact transactions and six-quote result cannot independently corroborate take 1.
- `git diff --cached --check` passed. No files changed or paid runs performed.

CHANGES REQUESTED

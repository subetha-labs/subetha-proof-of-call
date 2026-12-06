APPROVE

MUST: None. SHOULD: None.

- Reviewed all five changed files. Both TypeScript diffs change comments only. No stage line or generated body-privacy region changed. `git diff --check` passed.
- The recovery passages match CR-1 and §3.2: the four locks support confirmed-dead takeover; live, reused-PID, unreaped-zombie, unidentifiable and old-format owners remain excluded. Start-based death detection is disabled on both macOS and Linux. The surrounding qualifications avoid promising universal unattended recovery.
- Manual removal is prescribed by §3.7: “If no requester is running, remove it by hand.” This includes blocked **directories**, including reused-PID and unreadable-owner entries. Removing the entire lock directory while all requesters accessing the affected homes are stopped leaves a sound absent-path state: §3.2 step 1 invokes §3.1 initialization. `owner-lock.ts:713` and `:858` implement this, followed by durability checks before reporting ownership. Removing only the owner entry would instead leave an invalid empty directory.
- `eligible for takeover`, the once-per-takeover message, data-directory refusal and home-level `stale_lock` match the implementation. `serve.ts:230` retains the inaccurate `NOT resumed` line unchanged; the §3.7/§8 amendment accurately records that exception.
- The quarantine resolver remains specified but unimplemented. Lock takeover does not bypass quarantine or change resume records, counters or deadlines. A paid call can therefore expire while blocked and end unverified.
- “Recovery after a crash is not unattended in every case” reads correctly with the following explanation and preserves the substring asserted by `tests/worker-executor-texts.test.ts:237–238`.

Could not verify experimentally: runtime recovery, manual-removal/reinitialization, Linux behavior or real reboot behavior; this review was read-only and ran no mutation-producing tests. The Linux/reboot disclaimers agree with recorded evidence, but I cannot independently establish historical non-execution.

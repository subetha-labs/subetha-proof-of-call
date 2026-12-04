1. **Preflight success instruction does not match its output** — `demo/video/RECORDING.ja.md:73`. The final line is JSON, not `preflight: GO` (`demo/preflight.ts:92`). GO is printed earlier and can be followed by a pacing NO-GO. Require successful exit and final JSON `ok: true`. Also qualify “read-only”: it creates local scratch keys and logs, although it makes no payment. **Must fix before commit: yes.**

2. **Router limit counts quotes, not all `plan-call` invocations** — `demo/video/RECORDING.ja.md:84`. The documented default is three quotes per clock minute **per caller**. This take invokes `plan-call` three times; only D3 and D6 consume quotes because D2 fails locally. Replace “three `plan-call`s” with “three Router quotes per caller.” **Must fix before commit: yes.**

3. **Scene-duration claim is too broad** — `demo/video/REHEARSAL.md:75`. “Every narrated scene” exceeds eight seconds is false: C1 lasts four seconds and C5 seven. Say “every terminal scene.” **Must fix before commit: no; minor wording correction.**

Checked all four changed files: narration matches exactly and totals 406 words; scene times total 3:39. No prohibited English terms, exposed secrets/private paths, or event-rule conflicts found. `git diff --check` passed; no live/payment commands run.

CHANGES REQUESTED

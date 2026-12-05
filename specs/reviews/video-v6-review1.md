REQUEST_CHANGES

- **MUST — S2:** The service copies the hired worker’s answer and evaluates it with an empty ledger; it does not run a second worker on the task (`live/src/hire.ts:2503`). The label discloses the construction, but “two workers with the same task” overstates what happened. Replace the scene with: **“Here is a worker’s answer beside a constructed no-call copy. Identical words; only the original has a paid call behind it. The answer alone cannot tell you that.”** (29 → 29 words.) Update the caption accordingly.

- **MUST — S9:** Disclose the common operator of the requester too, since the video includes the sponsored public page. Replace **“In this demo, I run both workers.”** with **“In this demo, I run every party.”** (7 → 7 words.) This also explicitly covers the witness. Keep the plaintext and answer-correctness limitations.

- **MUST — S10:** “Everything else is new” exceeds the README’s disclosure: the protocol and vendored Router client also predate the event. “The witness” includes pre-existing components; its gateway and runner are new. Replace the final sentence with: **“New work includes the witness gateway, the requester, workers found by ENS, sub-workers, and the npm toolkit.”** (17 → 18 words, but remove “payment” from “Our payment Router” earlier: **35 → 35 words for the scene**.)

- **SHOULD — D1:** “It alone signs payments” can encompass the Router’s separate upstream signature. Replace **“it alone signs payments”** with **“it signs your payments”** (4 → 4 words). S3’s “pays for each API call” and D2’s equivalent are fair: paying the Router funds the purchase; neither says the requester directly pays the API.

- **NIT — E4:** Make the one-command scope explicit: **“You can check a public signature with one command.”** (10 → 9 words.) The command checks the recorded address; it does not independently resolve ENS. Its output remains unrehearsed.

The remaining speech is supported. S3/E3’s “proves” is acceptable given S9’s explicit trust in SubEtha; it does not claim trustlessness. E1 describes endpoint/signing-key resolution correctly. D2 describes requester-enforced budget allocation, not spending delegation. E3 matches rehearsal: one sub-worker call, two whole response values, zero audit disagreements—not answer correctness. S1 is a premise/question. No spoken “verified identity,” delegation, or AI sub-worker claim appears.

Reviewed both drafts against README, architecture, rehearsal, cited evidence, and relevant requester/toolkit/demo code; no files changed or paid checks run. English lines match across drafts. **407 words ÷ 1.95 + ten 2-second pauses = 228.72 seconds (3:48.72)**. Final-take matching and actual read timing remain necessary.

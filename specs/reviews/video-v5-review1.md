REQUEST_CHANGES

**MUST**

- [plan-call.ts:31](agents/requester/src/plan-call.ts:31): “relays ciphertext **to its Verifier**” misstates the proxy topology. The Verifier is the relay between executor and provider. Use: “The witness’s Verifier connects to the Provider and relays ciphertext between the executor and Provider.” Keep the witness/network-path trust qualification. Lines 1–2 and 5 agree with the design; line 4’s verification/decryption ordering agrees with the hire flow.

- [NARRATION-v5.md:77](demo/video/NARRATION-v5.md:77), [cards.html:210](demo/video/cards.html:210): S9 discloses plaintext access, but never **says** SubEtha runs every demo party. The footer names only witness and workers, omitting the sponsored requester. Add: “In this demo, I run every party, including the requester.” Explicitly say “sees requests and responses in plain text.” The explanation of why zkTLS remains useful—checking independently of the worker’s word—is otherwise sound.

- [NARRATION-v5.md:69](demo/video/NARRATION-v5.md:69): The demonstrated `cast wallet verify` checks a signature against an address supplied by `hire.json`; it does **not** establish the ENS binding. Say: “Anyone can check this public signature. One command checks it against the recorded signing address.” Independently checking the ENS binding requires historical resolution. Update the Japanese and scene table too.

- [cards.html:224](demo/video/cards.html:224): “Mandate, record and audit — checked before every payment” incorrectly places the audit before payment. Use “Terms checked before payment; records audited afterwards.”

**SHOULD**

- [plan-call.ts:32](agents/requester/src/plan-call.ts:32): “The worker does not” can sound like it never reads plaintext. Replace with “The worker receives no response during execution; it receives the verified plaintext afterwards.”

- [NARRATION-v5.md:33](demo/video/NARRATION-v5.md:33): Split the long S2 sentence: “Your agent hires a worker by ENS name. You set its budget and allowed paid APIs. Afterwards, your agent checks its own record.” S10’s long inventory also needs a sentence break.

- [witness-transport.test.ts:37](tests/requester-remote/witness-transport.test.ts:37): Tests cover transport selection and removal of misleading worker wording, but not disclosure-before-signing ordering. Assert that ordering if the test title promises it.

**NIT**

- [NARRATION-v5.md:59](demo/video/NARRATION-v5.md:59): “署名のたびに、その前に” → “毎回の署名前に”. Glosses otherwise track English; no hiring-related 委任／委譲 found.

Reviewed the requested code, documents, cards, and supporting evidence. CLI flags, MCP arguments, nested task text, and fallback JSON fields match. Spoken numbers have sources. Count confirmed: **396 words; 203.1 seconds + 20 seconds = 3:43.1**. Acronym pronunciation needs a timed read.

Tests could not start: read-only permissions blocked Vitest’s temporary config write. No files changed. Interactive-screen privacy checks and 0.1.2 rehearsal remain pending; the public API could not be independently fetched.

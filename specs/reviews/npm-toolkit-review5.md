APPROVE

- MUST: None under the stated threat-model boundary.
- SHOULD: [delivery.ts:69](packages/toolkit/src/delivery.ts:69) — The normalized lookahead still misses the combined case `@subetha/zktls-delivery-x/../evil` when `@subetha` links to an unnamed scope directory and the package lacks a manifest. Normalization removes the package component before following the scope link. Consider checking the unnormalized view too. Nonblocking exotic variant under your boundary.
- NIT: None.

Reviewed all supplied changed files. Type checking and `git diff --check` passed. Fixture-writing tests were not run in this read-only review.

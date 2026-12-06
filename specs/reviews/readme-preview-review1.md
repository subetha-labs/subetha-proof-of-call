**REQUEST_CHANGES**

The new block matches the supplied facts and default limits. It discloses one host, common operation and exclusion from staged rollout. Remaining contradictions need correction.

Exact replacements in `README.md`:

- Lines 98–99: replace “not deployed” with “available on the preview host only”.
- Lines 136–137: replace “being built; not deployed” with “being built; available on the preview host”.
- Lines 196–197: replace “every recorded run so far” with “the recorded witness-executor runs”.
- Lines 289–292: replace from “Not done yet:” through “offers the mode.” with:  
  “Not done yet: the local real-binary test (WE2), formal timing task (WX2b), body-privacy experiment (WX-4), and staged rollout. The preview runs on arm64 Linux; the main public witness and released toolkit do not offer this mode.”
- Line 405: replace “Not deployed; no worker host; in no released toolkit.” with “Available on the preview host; in no released toolkit.”
- Line 65: replace “local launcher in `live/dev-local/`” with “development launcher in `live/dev-local/`, with the witness containment check replaced by an always-passing check”.

Reviewed: `README.md`, `live/preview/README.md`, `docs/live-run-20261206.md`. No modifications or tests; deployment facts accepted as supplied.

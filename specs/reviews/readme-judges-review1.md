**REQUEST_CHANGES**

1. **README.md:82 — pre-existing code exclusion disappeared from the summary.** “This repository’s code” includes the vendored Router client, whereas `docs/STATUS.md` explicitly excludes it. Replace:
   > This repository's code:

   with:
   > This repository's own code (excluding the pre-existing MIT Router client vendored in `packages/router-client`):

2. **README.md:74–75 — the privacy caveat lost its mode context.** The standalone “has not been demonstrated” sentence can suggest uncertainty about whether SubEtha sees responses in the main demo, although `docs/PROOF-SCOPE.md` explicitly says its executor sees plaintext. Replace these lines with:
   > - In witness-executor mode, SubEtha's executor sees requests and responses in plaintext. In worker-executor mode, whoever operates the worker sees the response; SubEtha operates the preview worker. Full details: [docs/PROOF-SCOPE.md](docs/PROOF-SCOPE.md). For requester-executor and worker-executor modes specifically:  
   >   `<!-- body-privacy:sentence -->Whether SubEtha's Verifier or front can obtain the response body has not been demonstrated.<!-- /body-privacy:sentence -->`

3. **README.md:90 — incorrect contents description.** “Words used” lives in `HOW-IT-WORKS.md`, not `TRY-IT.md`. Replace:
   > the full "Try it" text, words used, "Run it yourself", the FAQ, and

   with:
   > the full "Try it" text, "Run it yourself", the FAQ, and

Otherwise, the Try-it block and two public modes agree with the linked docs. No substantive old statements were lost; proof-scope and worker-executor text survived the move. No assertions were weakened. No broken relative links or anchors were found.

Reviewed all nine changed/new files against HEAD. Body-privacy synchronization passed; targeted tests could not start because Vitest attempted a filesystem write prohibited by the read-only sandbox. Nothing modified.

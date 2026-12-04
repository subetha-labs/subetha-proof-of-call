# Accuracy review, round 2: Verifier wording (subetha-proof-of-call)

You are an independent reviewer. Round 1 of this review returned REVISE with these findings, which the author says
are now applied:

- must: "only the requester decrypts" overclaimed (the worker's TLS client also reads the response). Now: the
  requester decrypts the response from the proof bundle with its own key; "only" removed everywhere.
- must: specs/proof-of-call-requirements.ja.md said the Router reads nothing. Now corrected in Japanese.
- should: docs/ARCHITECTURE.md attributed issuing the payment header to the Verifier. Now: "the Router issued".
- should: docs/ARCHITECTURE.md said the provider sees a request from B's network address. Now: in proxy mode, a
  connection from the Router's network address.
- nit: long sentences split.

The facts in proxy mode, which these runs use:

- The Router's Verifier sees the full GET request, including its payment header, and the TLS metadata.
- The Verifier does not see the undisclosed response body.
- The response is bound to the session and decrypted by the requester with its own key.
- The worker-side executor process (the TLS client) sees request and response plaintext.

Check that the full diff below (against origin/main) is accurate against these facts, that the round-1 findings are
resolved, and that nothing new overclaims or underclaims. You may read the working tree. Answer with a verdict
(APPROVE, APPROVE WITH CHANGES, or REVISE) and findings labelled must / should / nit, each with file:line and the
smallest fix.

## Diff

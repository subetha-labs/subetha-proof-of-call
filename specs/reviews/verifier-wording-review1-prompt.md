# Accuracy review: Verifier wording (subetha-proof-of-call)

You are an independent reviewer. Review the diff appended below for factual accuracy only. It is a documentation
and page-text change; no verdict logic changed.

Several public surfaces claimed that the Router's zkTLS Verifier witnesses the session "without seeing the
plaintext" (or "without being able to read it", "without seeing the request or response"). That overclaims. The
facts in proxy mode, which these runs use:

- The Router's Verifier sees the full GET request, including its payment header, and the TLS metadata.
- The Verifier does not see the undisclosed response body.
- The response is bound to the session and decrypted by the requester with its own key.
- The worker-side executor process (the TLS client) sees request and response plaintext.

Check:
1. Does every changed sentence match these facts? Flag anything that still overclaims or now underclaims.
2. Is any changed sentence inconsistent with other statements in the repository (you may read the working tree,
   e.g. README.md, docs/, specs/, live/, agents/requester/src/) that you can see still overclaim what the Router or
   Verifier sees? Name file and line.
3. Is the wording short and plain?

Answer with a verdict (APPROVE, APPROVE WITH CHANGES, or REVISE) and findings labelled must / should / nit, each with
file:line and the smallest fix.

## Diff

**REVISE**

- **must — docs/ARCHITECTURE.md:16; docs/HACKATHON.md:103; docs/SUBMISSION.md:42; live/public/index.html:92:** “Only [the requester] decrypts” still overclaims when its object is the response body: the worker’s TLS client also decrypts the TLS response. Smallest fix: remove “only.” Alternatively, specify “The requester decrypts the proof bundle with its own key.” The worker-visibility sentence in SUBMISSION is correct but does not resolve this ambiguity.

- **must — specs/proof-of-call-requirements.ja.md:65:** “Router は読まない” still denies visibility of both request and response, contradicting the corrected English version. Replace with: “Router の Verifier は要求全体（支払いヘッダを含む）と TLS メタデータを見るが、応答本文は見ない。”

- **should — docs/ARCHITECTURE.md:16:** “the payment header it issued” attributes issuance to the Verifier. The Router issues it. Replace with “the payment header issued by the Router.”

- **should — docs/ARCHITECTURE.md:15:** The provider allegedly sees “B’s network address,” contradicting the changed proxy-mode description immediately below. Replace with “the Router’s network address in proxy mode.”

- **nit — specs/proof-of-call-requirements.md:50; live/public/index.html:92:** The revised sentences are long. Split the requester’s decryption into a separate sentence.

Otherwise, the changed request/metadata visibility and response-body confidentiality claims match the supplied facts. Reviewed the five changed files and searched surrounding repository text, including README, specs, live, and requester sources. No files changed; no tests run for this text-only review.

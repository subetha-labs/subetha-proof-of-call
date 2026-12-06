**Verdict: REQUEST_CHANGES**

1. **MCP retry behavior is overstated — [README.md:44](README.md:44).** MCP task admission returns a tool error, without an HTTP 429 or retry time: `service.ts:862` drops the retry interval, `agent-tasks.ts:478` drops the status, and `mcp.ts:72` wraps the result as `isError`. Smallest fix: “If a limit stops you, the tool reports the reason; meanwhile, browse the pinned records…”

2. **Linux support needs the glibc qualification — [README.md:47](README.md:47).** The toolkit README supports Linux arm64 **(glibc)**, not all Linux arm64 environments. Smallest fix: add “(glibc)” after “Linux arm64.”

3. **The video claim is unsupported by the supplied local record — [README.md:58](README.md:58).** `docs/live-run-20261206.md` establishes the local runs, but does not establish that the demo video contains them. The checked-in recording instructions still describe the fifth-draft video as pending. Smallest fix: remove “the demo video shows that run” until the final video is confirmed.

4. **The introduction misclassifies item 4 — [README.md:22](README.md:22).** “From least effort to most” presents four runnable paths, although item 4 is a recorded, unavailable mode. Smallest fix: “Three ways to try it, from least effort to most, followed by a local-run record.” The 677-word block is also lengthy for an entry section; moving detailed limits beneath the choices would improve scanning.

Other checks passed: the removed section’s factual content is retained; all 12 same-document fragment links resolve; the added vocabulary follows the requested naming; and item 4 explicitly rules out public access.

Reviewed the README, toolkit README, local-run record, cited evidence, relevant live-service code and video documentation. No files changed, network requests made, or runtime tests run.

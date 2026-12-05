REQUEST_CHANGES

- **MUST — [delivery.ts:81](packages/toolkit/src/delivery.ts:81):** A symlinked scope directory still loses package identity. Example: `/install/node_modules/@subetha → /store/scope`, with `zktls-delivery-darwin-arm64/bin/delivery → /outside/executable` beneath it. Without a matching manifest, the walker returns `false` despite the original package path. Explicit setup can consequently run it unpinned. Preserve package identity from unresolved path components when following links; add this regression.

- **SHOULD — [delivery.ts:54](packages/toolkit/src/delivery.ts:54):** Initial `path.resolve(file)` removes `..` before following symlinks. For `/alias/../delivery`, where `/alias` points into a package’s `bin`, the walker returns `false` although filesystem traversal visits the package. Preserve initial components too. Explicit setup currently normalizes its input consistently, but the helper’s advertised semantics—and raw configured paths—remain affected.

- **NIT:** None.

The specific round-3 chain is fixed. Read-only, in-memory checks passed for relative link targets containing `..`, system links, harmless links, nested global dependencies, and loops; they reproduced both findings above. Type checking passed. Filesystem-writing tests were not run under the read-only constraint. No files changed.

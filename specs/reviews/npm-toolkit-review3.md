REQUEST_CHANGES

- **MUST — [delivery.ts:55](packages/toolkit/src/delivery.ts#L55):** Package identity still disappears in a symlink chain: `/home/me/alias → …/@subetha/zktls-delivery-darwin-arm64/bin/delivery → /home/me/outside`. Both the lexical alias and final resolved path are outside the package, so `--delivery-bin /home/me/alias` accepts and runs the executable without the pin. Check intermediate symlink targets too, and add a regression asserting the executable remains unrun. The direct A example is fixed, but this variant also contradicts [README.md:98](packages/toolkit/README.md#L98).
- **SHOULD / NIT:** None.

B’s reported shortcut and path-hashing problems are fixed: directory protection precedes acceptance, and both callers use descriptor-based verification.

Static review found no regression in first packaged setup, explicit own builds, unchanged reruns, default SRS discovery, or a regular SRS in a protected user-owned build directory.

Reviewed the supplied implementation, package metadata, README, and tests. Type checking and `git diff --check` passed. The 53 targeted tests could not execute successfully because the read-only sandbox blocked temporary-directory creation. No files changed.

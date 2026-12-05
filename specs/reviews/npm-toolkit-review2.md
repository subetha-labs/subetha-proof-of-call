REQUEST_CHANGES

- **MUST — `packages/toolkit/src/delivery.ts:51`, `setup.ts:151`:** Package identity checks discard the original path after `realpath`. If another installation’s `@subetha/zktls-delivery-*/bin/delivery` becomes a symlink to an external executable, explicitly naming that package path (including through a persistent environment variable) classifies it as `own`, bypasses the pin, executes it, and records its digest. Check both lexical and resolved package ancestry; add this regression case.

- **MUST — `packages/toolkit/src/srs.ts:183`:** The already-present shortcut precedes directory safety checks. In a shared writable directory, another user can replace the destination while `sha256File` hashes the original open inode; the command then reports success with unchecked bytes at the final path. Apply directory protection before this shortcut and verify the existing file’s ownership, write permissions, and identity.

- **NIT — `packages/toolkit/README.md:58`:** “Not writable by other users” disagrees with the code’s sticky-directory exception. Document that exception.

The missing-own-build MUST is closed. Static inspection supports first packaged setup, explicit own builds, unchanged reruns, and recovery after npx cache removal. MCP/service qualifications and `package.json` otherwise look consistent.

Reviewed all supplied changed files plus runtime callers and build configuration. `npm run types` passed. Tests were not run because they create files and this review is read-only.

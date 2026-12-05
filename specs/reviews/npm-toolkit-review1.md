REQUEST_CHANGES

- **MUST — `packages/toolkit/src/setup.ts:132`: Packaged binaries can lose pin enforcement.** Configure using npx installation A, then rerun setup from installation B/global. The retained A path differs from `packaged`, so it becomes an “own build.” If A’s binary changed, setup executes it and records its new digest without requiring the pin. Persist binary provenance; require an explicit override to replace previously trusted bytes. Add regression coverage for different installation paths and symlink aliases.

- **MUST — `packages/toolkit/src/srs.ts:126`: Temporary-file replacement can publish unchecked content.** With `--out` in a shared writable, non-sticky directory, another user can replace the visible temporary pathname during download. Hashing continues against incoming bytes while writes target the original descriptor; `chmodSync` and `renameSync` subsequently operate on the replacement, potentially a symlink. Use protected staging and validate destination-directory ownership/permissions, including ancestors. Test pathname replacement during streaming.

- **MUST — `packages/toolkit/src/setup.ts:129`: A missing configured own build is silently replaced.** `existsSync` discards the previous selection and falls back to the package. Preserve the configured choice and fail with recovery instructions unless the user explicitly selects a replacement.

- **SHOULD — `packages/toolkit/README.md:142`: Qualify daemon-mode guarantees.** When a daemon answers, `runMcp` connects without repeating binary/witness checks; therefore the startup refusal claim at line 44 is also unconditional beyond what the code guarantees. Likewise, the restart warning at line 206 applies to standalone MCP, not daemon-backed sessions.

- **NIT — `packages/toolkit/src/srs.ts:151`: “Nothing was kept” is misleading.** A pre-existing invalid destination remains after download failure. Say the downloaded temporary file was removed and the existing destination was unchanged.

Reviewed all supplied files plus build/runtime integration. Type checking and an in-memory production bundle passed; `import.meta.url` survives bundling, and resolution loads no binary-package JavaScript. Package metadata has no additional blocker found. Tests and installation smoke checks were not run because they write files and this review is read-only.

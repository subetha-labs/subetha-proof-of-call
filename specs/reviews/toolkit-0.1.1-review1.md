REQUEST_CHANGES

- **MUST — `packages/toolkit/src/serve-client.ts:23`:** The 107-byte Linux cutoff rejects a working 108-byte pathname. [libuv 1.51](https://github.com/libuv/libuv/blob/v1.51.0/src/unix/pipe.c) passes all 108 bytes; [Linux supplies the terminating zero](https://man7.org/linux/man-pages/man7/unix.7.html#BUGS). These are conservative portability limits, not universal failure boundaries. Adjust the pre-check to preserve working paths.
- **SHOULD — `tests/integration/delegated-serve.test.ts:386`:** Replace the assertion rejecting 108 bytes with a Linux bind/connect boundary regression test; the current test codifies the defect.
- **NIT:** None.

Otherwise: UTF-8 byte counting is correct; toolkit version references are consistent, and binary pins correctly remain `0.1.0`. The diagnostic prints the local path, without reading credentials or dumping error objects. Clients need no mandatory check: MCP falls back to standalone operation, and submit reports the service unavailable.

Reviewed all seven changed files and client call sites. Type checking and `git diff --check` passed. Socket integration tests were not run under read-only constraints.

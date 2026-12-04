REVISE

- **SHOULD — `agents/worker-service/src/service.ts:142,334,378,412`:** Store reads remain outside the error handling. A read failure in any timer still escapes uncaught; `finish()` can still throw synchronously before returning a promise. Route these failures through `failStop()` and ensure `finish()` rejects. Add timer fault-injection tests covering read/write failures, one fatal notification, refused retries, and restart recovery; the new tests cover only acceptance/supply failures.

The previous **MUST** is resolved. Reviewed service, store, main, and tests. `npm run types` passed; runtime tests were not run under the read-only constraint.

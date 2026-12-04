APPROVE

Round 2’s SHOULD is resolved: all three timer store paths are guarded, and `finish()` converts store failures into promise rejections and fail-stops. No new blocking regression found.

- NIT — `tests/worker-service/service.test.ts:441`: Fault injection covers only the wall timer. Add recovery/supply timer and finish-read cases to protect the other corrected paths.

Reviewed `main.ts`, `service.ts`, and `service.test.ts`. Typecheck passed; tests could not start because the read-only sandbox blocked Vitest’s temporary config write.

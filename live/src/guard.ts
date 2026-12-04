/**
 * Last line of defence before bytes leave the service: nothing that goes out may contain a configured secret
 * value or a local absolute path. The run records are built from fixed fields only, so this should never fire;
 * if it does, the response is replaced and the run's page says so, instead of leaking.
 */

export interface OutputGuard {
  /** True when `text` is free of every forbidden value. */
  clean(text: string): boolean;
}

export function outputGuard(forbidden: readonly string[]): OutputGuard {
  // Short values would match by accident (a principal id like "p" in tests); 6 characters is the floor.
  const needles = [...new Set(forbidden.filter((value) => value.length >= 6))];
  return {
    clean(text: string): boolean {
      return !needles.some((needle) => text.includes(needle));
    },
  };
}

/** The secret values (not names) of this process and the local path prefixes that must never be emitted. */
export function forbiddenValuesOf(env: Readonly<Record<string, string | undefined>>, secretNames: readonly string[], localPaths: readonly string[]): string[] {
  const values: string[] = [];
  for (const name of secretNames) {
    const value = env[name];
    if (value !== undefined && value !== "") {
      values.push(value);
      // A key may be configured with or without its 0x prefix.
      if (/^0x[0-9a-fA-F]{64}$/.test(value)) values.push(value.slice(2));
    }
  }
  for (const local of localPaths) if (local !== "" && local !== "/") values.push(local);
  return values;
}

/**
 * A supplementary check before bytes leave the service or are stored as public: nothing may contain a configured
 * secret value, a local absolute path, or a value the tools marked as sensitive during a run.
 *
 * This is detection, not the control. The control is construction: public records are built from named fields with
 * checked shapes, the tools' raw output is never copied, and the worker's free text is cut to one printable line.
 * The guard only catches a whole forbidden value appearing as it is (also in its JSON-escaped and HTML-escaped
 * forms). It cannot notice a value that was split, re-encoded or paraphrased, so "the guard did not fire" is not a
 * proof that nothing leaked.
 */

export interface OutputGuard {
  /** True when `text` is free of every forbidden value. */
  clean(text: string): boolean;
  /** Adds a value seen at run time (a credential or key in a tool's output) to the forbidden set. */
  add(value: string): void;
}

/** Short values would match by accident (a principal id like "p" in tests); 6 characters is the floor. */
const MIN_LENGTH = 6;
/** The dynamic set is bounded: the oldest values go first (their runs' private files are long deleted). */
const MAX_DYNAMIC = 2000;

function htmlEscaped(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The forms a value can take in what the service emits: as it is, inside a JSON string, and HTML-escaped. */
function formsOf(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  return [...new Set([value, json, htmlEscaped(value), htmlEscaped(json)])];
}

export function outputGuard(forbidden: readonly string[]): OutputGuard {
  const fixed = new Set<string>();
  for (const value of forbidden) if (value.length >= MIN_LENGTH) for (const form of formsOf(value)) fixed.add(form);
  const dynamic = new Set<string>();
  return {
    clean(text: string): boolean {
      for (const needle of fixed) if (text.includes(needle)) return false;
      for (const needle of dynamic) if (text.includes(needle)) return false;
      return true;
    },
    add(value: string): void {
      if (typeof value !== "string" || value.length < MIN_LENGTH || value.length > 8192) return;
      for (const form of formsOf(value)) {
        if (fixed.has(form)) continue;
        dynamic.delete(form);
        dynamic.add(form);
      }
      while (dynamic.size > MAX_DYNAMIC) dynamic.delete(dynamic.values().next().value as string);
    },
  };
}

/** A guard that forbids nothing (tests of other parts; never the real entry point). */
export const NO_GUARD: OutputGuard = { clean: () => true, add: () => undefined };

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

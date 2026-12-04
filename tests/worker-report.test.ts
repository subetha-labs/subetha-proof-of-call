import { describe, expect, test } from "vitest";

import { quotedFieldsOf, reportOf } from "../agents/worker/src/work.js";

const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
const report = (value: unknown): string => reportOf("Get the reference value.", "api.test", "/v1/eth/snapshot", bytes(value));
const PREFIX = 'Task "Get the reference value.": https://api.test/v1/eth/snapshot answered ';

describe("the worker's one-line report quotes values of the response as they are (the response is untrusted)", () => {
  test("a snapshot-like object: the first five numbers and short strings, top level and one level down, in the response's own order", () => {
    const snapshot = { markPx: "1557.1", prevDayPx: "1579.9", dayNtlVlm: "2751595061.8120288849", change24h: { absolute: "-22.8", percent: "-1.44" }, assetIndex: 1 };
    expect(report(snapshot)).toBe(`${PREFIX}markPx = 1557.1, prevDayPx = 1579.9, dayNtlVlm = 2751595061.8120288849, change24h.absolute = -22.8, change24h.percent = -1.44.`);
    // The real shape of the Provider's answer: the values are under `data`, next to other objects.
    expect(report({ providerId: "market-data-a", market: { kind: "perpetual" }, data: snapshot })).toBe(report(snapshot));
    // Deterministic.
    expect(report(snapshot)).toBe(report(snapshot));
  });

  test("nothing is computed or reformatted, and only values that are present are quoted", () => {
    expect(quotedFieldsOf({ price: 1.5, note: "ok", missing: null, flag: true })).toEqual(["price = 1.5", "note = ok"]);
    expect(quotedFieldsOf({ big: 1e21, nan: Number.NaN })).toEqual(["big = 1e+21"]);
  });

  test("long strings, arrays and anything deeper than one level are not quoted; with nothing quotable the report names the plain keys", () => {
    const long = "x".repeat(33);
    expect(quotedFieldsOf({ long, nested: { a: 1, deeper: { b: 2 }, list: [3] }, list: [1, 2], ok: "x".repeat(32) })).toEqual(["nested.a = 1", `ok = ${"x".repeat(32)}`]);
    expect(report({ result: { inner: { price: 1 } }, items: [1, 2, 3] })).toBe(`${PREFIX}JSON object with keys result, items.`);
    expect(report([1, 2, 3])).toBe(`${PREFIX}a JSON array of 3 items.`);
    expect(report(42)).toBe(`${PREFIX}a JSON value.`);
  });

  test("hostile keys and values never reach the line: escape sequences, newlines, control characters, non-ASCII, padding", () => {
    const hostile = {
      "\u001b[31mred": 1,
      "key\nnewline": 2,
      "has space": 3,
      ["k".repeat(25)]: 4,
      esc: "\u001b[2J\u001b[H",
      newline: "line1\nline2",
      tab: "a\tb",
      bell: "a\u0007b",
      unicode: "pri‮ce",
      padded: " x ",
      empty: "",
      nested: { "\u001b[1mbold": 5, "in\nner": 6, value: "\u001b[0m" },
      "dotted.key": 7,
      fine: "v1.2-ok",
    };
    expect(quotedFieldsOf(hostile)).toEqual(["fine = v1.2-ok"]);
    const line = report(hostile);
    expect(line).toBe(`${PREFIX}fine = v1.2-ok.`);
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u001f\u007f-￿]/.test(line)).toBe(false);
    // Only hostile keys and nothing quotable: no key is named at all.
    expect(report({ "\u001b[31mred": { a: 1 }, "x\ny": [1] })).toBe(`${PREFIX}a JSON object.`);
  });

  test("at most five fields, so the line stays within two terminal lines", () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`field${index}`, "v".repeat(32)]));
    expect(quotedFieldsOf(many)).toHaveLength(5);
    expect(quotedFieldsOf({ a: Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`n${index}`, index])), b: 1 })).toHaveLength(5);
    expect(report(many).length).toBeLessThanOrEqual(PREFIX.length + 5 * (24 + 3 + 32) + 4 * 2 + 1);
    expect(report(many).length).toBeLessThan(400);
  });

  test("not JSON: the size only, as before", () => {
    expect(report("<html>hello\u001b[31m</html>")).toBe(`${PREFIX}23 bytes (not JSON).`);
  });
});

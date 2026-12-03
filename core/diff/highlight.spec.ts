import assert from "node:assert/strict";
import { test } from "node:test";

import type { DiffLine } from "../types.ts";
import { carriedIn, highlightLine, languageOf } from "./highlight.ts";

const kinds = (line: string, state: "code" | "block" | "template" = "code", language: "script" | "json" = "script") =>
  highlightLine(line, state, language).pieces.map(p => [p.kind, p.text]);

test("keywords, numbers and comments are told apart from plain code", () => {
  assert.deepEqual(kinds("const n = 4 // four"), [
    ["keyword", "const"],
    [null, " n = "],
    ["number", "4"],
    [null, " "],
    ["comment", "// four"],
  ]);
});

test("keywords with only spaces between are one piece, and a property named like a keyword is plain", () => {
  assert.deepEqual(kinds("export const x = a.type"), [
    ["keyword", "export const"],
    [null, " x = a.type"],
  ]);
});

test("strings keep their escapes and a digit inside a name is no number", () => {
  assert.deepEqual(kinds(`f('it\\'s', v2)`), [
    [null, "f("],
    ["string", "'it\\'s'"],
    [null, ", v2)"],
  ]);
});

test("a block comment and a template string carry over to the next line", () => {
  const first = highlightLine("x /* open", "code");
  assert.equal(first.state, "block");
  assert.deepEqual(kinds("still */ return", first.state), [
    ["comment", "still */"],
    [null, " "],
    ["keyword", "return"],
  ]);
  const template = highlightLine("const s = `a", "code");
  assert.equal(template.state, "template");
  assert.deepEqual(highlightLine("b` + 1", "template").pieces[0], { text: "b`", kind: "string" });
});

test("TypeScript and JavaScript share the script rules, JSON has its own, other files are not coloured", () => {
  assert.equal(languageOf("src/a.ts"), "script");
  assert.equal(languageOf("src/App.tsx"), "script");
  assert.equal(languageOf("src/a.js"), "script");
  assert.equal(languageOf("src/App.jsx"), "script");
  assert.equal(languageOf("package.json"), "json");
  assert.equal(languageOf("a.py"), null);
});

test("a JSON key is told from a string value", () => {
  assert.deepEqual(kinds('  "port": 8080, "on": true, "name": "x"', "code", "json"), [
    [null, "  "],
    ["property", '"port"'],
    [null, ": "],
    ["number", "8080"],
    [null, ", "],
    ["property", '"on"'],
    [null, ": "],
    ["keyword", "true"],
    [null, ", "],
    ["property", '"name"'],
    [null, ": "],
    ["string", '"x"'],
  ]);
});

test("outside JSON a string before a colon stays a string", () => {
  assert.deepEqual(kinds("c ? 'a' : 'b'"), [
    [null, "c ? "],
    ["string", "'a'"],
    [null, " : "],
    ["string", "'b'"],
  ]);
});

const add = (content: string): DiffLine => ({ type: "add", content, oldNo: null, newNo: 1 });
const del = (content: string): DiffLine => ({ type: "del", content, oldNo: 1, newNo: null });
const ctx = (content: string): DiffLine => ({ type: "context", content, oldNo: 1, newNo: 1 });

test("carriedIn marks the lines a block comment runs through, up to where it closes", () => {
  const lines = [add("/** One"), add(" * two"), add(" */ const x = 1"), add("const y = 2")];
  assert.deepEqual(carriedIn(lines, "a.ts").new, [null, { opener: "/*", end: 6 }, { opener: "/*", end: 3 }, null]);
  // An added line is on the new side alone.
  assert.deepEqual(carriedIn(lines, "a.ts").old, [null, null, null, null]);
});

test("carriedIn reads each side on its own", () => {
  // The old side opened a comment the new side replaced with code.
  const lines = [del("/* gone"), add("const kept = 1"), ctx(" still here */")];
  const carried = carriedIn(lines, "a.ts");
  assert.deepEqual(carried.old, [null, null, { opener: "/*", end: 14 }]);
  assert.deepEqual(carried.new, [null, null, null]);
});

test("carriedIn carries a template string, and leaves other languages alone", () => {
  const lines = [add("const s = `one"), add("two ${x}"), add("three` + 1")];
  assert.deepEqual(carriedIn(lines, "a.js").new, [null, { opener: "`", end: 8 }, { opener: "`", end: 6 }]);
  assert.deepEqual(carriedIn([add("/* a"), add(" b")], "a.py").new, [null, null]);
});

test("carriedIn reads a hunk that starts inside a doc comment as one", () => {
  const lines = [ctx(" * @returns the receipt"), ctx(" */"), add("export function f() {}")];
  assert.deepEqual(carriedIn(lines, "a.ts").new, [
    { opener: "/*", end: 23 },
    { opener: "/*", end: 3 },
    null,
  ]);
  // A closing star and slash inside a string is not a comment's end.
  assert.deepEqual(carriedIn([ctx('const glob = "**/*.ts"'), add("x()")], "a.ts").new, [null, null]);
});

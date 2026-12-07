import assert from "node:assert/strict";
import { test } from "node:test";

import type { DiffLine, Hunk } from "../types.ts";
import { renderHunkHeader } from "./patchRenderer.ts";
import { fileKey, hunkKey, layoutDiff } from "./layout.ts";
import { cut, scrolledTop, stickyFile, subHunk, topFor } from "./window.ts";
import { CLIENT, sampleDiff } from "../testing/sample.ts";

const ctx = (content: string, oldNo: number, newNo: number): DiffLine => ({ type: "context", content, oldNo, newNo });
const del = (content: string, oldNo: number): DiffLine => ({ type: "del", content, oldNo, newNo: null });
const add = (content: string, newNo: number): DiffLine => ({ type: "add", content, oldNo: null, newNo });

test("a window cuts the pieces it shows, with the rows of the first above its top", () => {
  assert.deepEqual(cut([1, 3, 1, 1], 2, 5), { first: 1, above: 1, end: 3 });
  assert.deepEqual(cut([1, 3, 1, 1], 0, 1), { first: 0, above: 0, end: 1 });
  assert.deepEqual(cut([1, 3, 1, 1], 4, 100), { first: 2, above: 0, end: 4 });
  assert.deepEqual(cut([1, 3, 1, 1], 6, 9), { first: 4, above: 0, end: 4 });
});

test("an empty window shows no piece", () => {
  assert.deepEqual(cut([1, 3, 1, 1], 0, -1), { first: 0, above: 0, end: 0 });
  assert.deepEqual(cut([1, 3, 1, 1], 0, 0), { first: 0, above: 0, end: 0 });
  assert.deepEqual(cut([1, 3, 1, 1], 2, 2), { first: 0, above: 0, end: 0 });
});

test("a slice of a hunk numbers its lines as the whole hunk does", () => {
  const hunk: Hunk = {
    oldStart: 1,
    oldLines: 3,
    newStart: 1,
    newLines: 4,
    header: "f()",
    lines: [ctx("a", 1, 1), del("b", 2), add("B", 2), add("C", 3), ctx("d", 3, 4)],
  };
  assert.equal(renderHunkHeader(subHunk(hunk, 1, 3)), "@@ -2 +2 @@ f()");
  // Only added lines: the old side starts at the last old line before them.
  assert.equal(renderHunkHeader(subHunk(hunk, 2, 4)), "@@ -2,0 +2,2 @@ f()");
  assert.equal(renderHunkHeader(subHunk(hunk, 0, 5)), "@@ -1,3 +1,4 @@ f()");
  const added: Hunk = { oldStart: 1, oldLines: 0, newStart: 1, newLines: 3, header: "", lines: [add("x", 1), add("y", 2), add("z", 3)] };
  assert.equal(renderHunkHeader(subHunk(added, 1, 3)), "@@ -1,0 +2,2 @@");
});

// The sample diff one row a part: client.ts's header at row 0, its hunks at
// 1 (6 rows) and 7 (4 rows), retry.ts from 11, README.md from 16.
const layout = layoutDiff(sampleDiff(), new Set(), 0);
const client = sampleDiff().files.find((f) => f.path === CLIENT)!;

test("the window pins the header of the file its top is in, once that header's first row is above it", () => {
  assert.equal(stickyFile(layout, 0), null);
  assert.equal(stickyFile(layout, 1)?.file.path, CLIENT);
  // Row 10 is client.ts's last; under its pinned header comes retry.ts's header.
  assert.equal(stickyFile(layout, 10)?.file.path, CLIENT);
  assert.equal(stickyFile(layout, 11), null);
  assert.equal(stickyFile(layout, 12)?.file.path, "src/payments/retry.ts");
});

test("a header of two rows stays pinned only while the file has a row under it", () => {
  const tall = layoutDiff(sampleDiff(), new Set(), 0, { fileHeader: () => 2, hunkHeader: () => 1, body: (h) => h.lines.map(() => 1) });
  // client.ts now takes rows 0 to 11: a top of 10 leaves its last row under the header, 11 none.
  assert.equal(stickyFile(tall, 10)?.file.path, CLIENT);
  assert.equal(stickyFile(tall, 11), null);
});

test("a folded file is never pinned", () => {
  // Folded, client.ts is its header alone at row 0, and retry.ts starts at row 1.
  const folded = layoutDiff(sampleDiff(), new Set([client.id]), 0);
  const pinned = Array.from({ length: folded.rows }, (_, top) => stickyFile(folded, top)?.file.path);
  assert.ok(!pinned.includes(CLIENT));
  assert.equal(pinned[1], undefined);
  assert.equal(pinned[2], "src/payments/retry.ts");
});

test("a hunk shows under its file's pinned header; a file and its first hunk show from the header", () => {
  assert.equal(topFor(layout, hunkKey(client.id, 1)), 6);
  assert.equal(topFor(layout, hunkKey(client.id, 0)), 0);
  assert.equal(topFor(layout, fileKey(client.id)), 0);
  assert.equal(topFor(layout, "hunk:nope:0"), undefined);
});

test("a scroll moves the window as asked, a page its own height, Home and End to either end", () => {
  const window = { windowRows: 26, maxTop: 474 };
  const scroll = (by: number) => ({ by, bodyRows: 30, contentRows: 31 });
  assert.equal(scrolledTop(100, scroll(-1), window), 99);
  assert.equal(scrolledTop(100, scroll(3), window), 103);
  assert.equal(scrolledTop(100, scroll(30), window), 126);
  assert.equal(scrolledTop(100, scroll(-30), window), 74);
  assert.equal(scrolledTop(100, scroll(31), window), 474);
  assert.equal(scrolledTop(100, scroll(-31), window), 0);
  // It stays inside the diff, from a top past the end too.
  assert.equal(scrolledTop(470, scroll(30), window), 474);
  assert.equal(scrolledTop(2, scroll(-3), window), 0);
  assert.equal(scrolledTop(600, scroll(-1), window), 473);
});

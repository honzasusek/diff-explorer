import assert from "node:assert/strict";
import { test } from "node:test";

import type { Diff, DiffFile, DiffLine, Hunk } from "../types.ts";
import { layoutDiff } from "./layout.ts";
import type { RowCounts } from "./layout.ts";

function hunk(lines: number): Hunk {
  const body: DiffLine[] = Array.from({ length: lines }, (_, i) => ({ type: "context", content: `l${i}`, oldNo: i + 1, newNo: i + 1 }));
  return { oldStart: 1, oldLines: lines, newStart: 1, newLines: lines, header: "", lines: body };
}

function file(id: string, hunks: Hunk[], binary = false): DiffFile {
  return { id, oldPath: id, newPath: id, path: id, status: "modified", binary, additions: 0, deletions: 0, hunks };
}

const diff: Diff = {
  files: [file("a", [hunk(3), hunk(5)]), file("b", [], true), file("c", [hunk(10)])],
  additions: 0,
  deletions: 0,
};

test("layout counts file headers and hunk rows, one row a part unless measured", () => {
  const layout = layoutDiff(diff);
  assert.deepEqual(
    layout.files.map((f) => [f.key, f.top, f.rows, f.hunks.map((h) => [h.key, h.top, h.rows])]),
    [
      ["file:a", 0, 11, [["hunk:a:0", 1, 4], ["hunk:a:1", 5, 6]]],
      ["file:b", 11, 1, []],
      ["file:c", 12, 12, [["hunk:c:0", 13, 11]]],
    ],
  );
  assert.equal(layout.rows, 24);
});

test("a folded file keeps its header row and nothing else", () => {
  const layout = layoutDiff(diff, ["a"]);
  assert.deepEqual(layout.files.map((f) => [f.top, f.rows]), [[0, 1], [1, 1], [2, 12]]);
  assert.equal(layout.rows, 14);
});

test("rows that wrap grow the headers, the lines and every row after them", () => {
  // A's header takes 2 rows, its first hunk's header 2, and line 1 of every hunk 3.
  const ones = (n: number) => Array.from({ length: n }, (_, i) => (i === 1 ? 3 : 1));
  const wrapping: RowCounts = {
    fileHeader: { a: 2 },
    hunkHeader: { a: [2, 1] },
    body: { a: [ones(3), ones(5)], c: [ones(10)] },
  };
  const layout = layoutDiff(diff, [], wrapping);
  assert.deepEqual(
    layout.files.map((f) => [f.top, f.headerRows, f.hunks.map((h) => [h.top, h.rows, h.headerRows, h.bodyRows])]),
    [
      [0, 2, [[2, 7, 2, [1, 3, 1]], [9, 8, 1, [1, 3, 1, 1, 1]]]],
      [17, 1, []],
      [18, 1, [[19, 13, 1, [1, 3, 1, 1, 1, 1, 1, 1, 1, 1]]]],
    ],
  );
  assert.equal(layout.rows, 32);
  // Folded, a file keeps only its header, at the height measured for it.
  assert.deepEqual(layoutDiff(diff, ["a"], wrapping).files.map((f) => [f.top, f.rows]), [[0, 2], [2, 1], [3, 14]]);
  // A count under one row still takes one.
  assert.equal(layoutDiff(diff, ["a", "c"], { fileHeader: { a: 0 } }).files[0]?.headerRows, 1);
});

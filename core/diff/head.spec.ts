import assert from "node:assert/strict";
import { test } from "node:test";

import type { DiffFile } from "../types.ts";
import { foldCount, packItems } from "./head.ts";

const label = (text: string) => ({ label: text });

test("buttons pack into rows with a divider between two, a wide one on a row of its own", () => {
  const rows = packItems([label("fold all"), label("unfold all"), label("side-by-side: off")], 30);
  assert.deepEqual(rows.map((row) => row.map((item) => item.label)), [["fold all", "unfold all"], ["side-by-side: off"]]);
  assert.deepEqual(packItems([label("a very long label")], 5).length, 1);
  assert.deepEqual(packItems([], 30), []);
});

const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, header: "", lines: [] };
const file = (id: string, hunks = [hunk]): DiffFile => ({
  id,
  oldPath: id,
  newPath: id,
  path: id,
  status: "modified",
  binary: hunks.length === 0,
  additions: 1,
  deletions: 0,
  hunks,
});

test("the fold count counts only files with hunks, and says what fold all and unfold all would change", () => {
  // The sample from head.ts.
  const files = [file("a"), file("b"), file("c"), file("bin", [])];
  assert.deepEqual(foldCount(files, ["b", "bin"]), { folded: 1, foldable: 3, canFold: true, canUnfold: true });
  assert.deepEqual(foldCount(files, []), { folded: 0, foldable: 3, canFold: true, canUnfold: false });
  assert.deepEqual(foldCount(files, ["a", "b", "c"]), { folded: 3, foldable: 3, canFold: false, canUnfold: true });
  assert.deepEqual(foldCount([], []), { folded: 0, foldable: 0, canFold: false, canUnfold: false });
});

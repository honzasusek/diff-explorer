import assert from "node:assert/strict";
import { test } from "node:test";

import type { Diff, DiffFile } from "../types.ts";
import { summariseFiles } from "./fileList.ts";

const file = (path: string, additions: number, deletions: number, extra: Partial<DiffFile> = {}): DiffFile => ({
  id: path,
  oldPath: path,
  newPath: path,
  path,
  status: "modified",
  binary: false,
  additions,
  deletions,
  hunks: [],
  ...extra,
});

// The sample from fileList.ts.
const diff: Diff = { files: [file("a.ts", 2, 1, { dirty: true }), file("big.ts", 1200, 400)], additions: 1202, deletions: 401 };

test("a file past the fold threshold starts folded; the rest of a file comes as it is", () => {
  const files = summariseFiles(diff, null, 1500);
  assert.deepEqual(files[0], { id: "a.ts", path: "a.ts", status: "modified", additions: 2, deletions: 1, binary: false, dirty: true, folded: false });
  assert.equal(files[1]?.folded, true);
  assert.equal(files[1]?.dirty, false);
});

test("a fold the person set survives the next Diff", () => {
  const previous = summariseFiles(diff, null, 1500).map((f) => ({ ...f, folded: !f.folded }));
  assert.deepEqual(summariseFiles(diff, previous, 1500).map((f) => f.folded), [true, false]);
});

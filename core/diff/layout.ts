// The pane's row model. Every element the pane draws takes a known number of
// rows, so the terminal pane, which scrolls its diff itself, knows which rows
// its window shows, draws only those (core/diff/window.ts cuts a hunk to
// them), and can bring a chip's hunk to the window's top.
//
// Rows, top to bottom: per file its header and, unless the file is folded or
// binary, per hunk its header plus its body. The engine draws no `@@` row of
// its own for a diff Code, so the hunk header is the pane's. The body is
// drawn in pieces: one per line in the unified view, one per block in the
// side-by-side view (core/diff/sideBySide.ts). How many rows each part takes
// is the pane's to measure, since it knows its width and its view (RowCounts):
// one a part unless it says more, where it wraps long text (core/diff/wrap.ts).
//
// For a Diff of two files, A with hunks of 3 and 5 lines and B binary, one
// row a part: A's header at row 0, its hunks at rows 1 (4 rows) and 5
// (6 rows), B's header at row 11, 12 rows in all.
import type { Diff, DiffFile, Hunk } from "../types.ts";

export interface HunkSlot {
  key: string;
  file: DiffFile;
  hunk: Hunk;
  index: number;
  /** The first row, 0 at the top of the tree. */
  top: number;
  rows: number;
  /** Rows of the hunk's header. */
  headerRows: number;
  /** Rows of each piece of the body, in order: a line, or a block of the
   * side-by-side view. The gutter button beside a line is as tall as its piece. */
  bodyRows: number[];
}

export interface FileSlot {
  key: string;
  file: DiffFile;
  top: number;
  /** The header and every hunk under it. */
  rows: number;
  headerRows: number;
  hunks: HunkSlot[];
}

/** Rows each part of the tree takes, by file id, as the pane measured them.
 * A part left out takes one row, and so does a count under one. With
 * `{ fileHeader: { a: 2 }, body: { a: [[1, 3, 1]] } }`, file a's header takes
 * two rows and the second line of its first hunk three. */
export interface RowCounts {
  /** Rows of a file's header, as drawn folded or not. */
  fileHeader?: Readonly<Record<string, number>>;
  /** Rows of each hunk's header, by hunk index. */
  hunkHeader?: Readonly<Record<string, readonly number[]>>;
  /** Rows of each piece of each hunk's body, by hunk index: a line, or a
   * block of the side-by-side view. Left out, a hunk takes a row per line. */
  body?: Readonly<Record<string, readonly (readonly number[])[]>>;
}

export interface Layout {
  files: FileSlot[];
  /** Rows of the whole tree. */
  rows: number;
}

export function fileKey(id: string): string {
  return `file:${id}`;
}

export function hunkKey(id: string, index: number): string {
  return `hunk:${id}:${index}`;
}

/** The tree's rows with the files in `folded` (their ids) folded. */
export function layoutDiff(diff: Diff, folded: readonly string[] = [], counts: RowCounts = {}): Layout {
  const isFolded = new Set(folded);
  let top = 0;
  const files = diff.files.map((file): FileSlot => {
    const fileTop = top;
    const fileHeaderRows = Math.max(1, counts.fileHeader?.[file.id] ?? 1);
    top += fileHeaderRows;
    const hunks: HunkSlot[] = [];
    if (!isFolded.has(file.id)) {
      file.hunks.forEach((hunk, index) => {
        const headerRows = Math.max(1, counts.hunkHeader?.[file.id]?.[index] ?? 1);
        const body = counts.body?.[file.id]?.[index] ?? hunk.lines.map(() => 1);
        const bodyRows = body.map((n) => Math.max(1, n));
        const rows = headerRows + bodyRows.reduce((sum, n) => sum + n, 0);
        hunks.push({ key: hunkKey(file.id, index), file, hunk, index, top, rows, headerRows, bodyRows });
        top += rows;
      });
    }
    return { key: fileKey(file.id), file, top: fileTop, rows: top - fileTop, headerRows: fileHeaderRows, hunks };
  });
  return { files, rows: top };
}

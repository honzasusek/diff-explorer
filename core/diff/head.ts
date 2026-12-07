// The pane's head: the fold count beside its text, and in the terminal its
// buttons, packed into rows under the text when they do not fit beside it.
//
// Sample: a Diff of three files with hunks, one of them folded, and a binary
// file, which has nothing to fold. The head reads `1/3 folded`.
import type { DiffFile } from "../types.ts";

/** Cells between two of the head's items: a space, the `|` divider, a space. */
export const DIVIDER = 3;

/** The head's buttons, packed into rows of `width` cells with a divider
 * between two on a row: at 30 cells, `['fold all', 'unfold all',
 * 'side-by-side: off']` packs as `[['fold all', 'unfold all'],
 * ['side-by-side: off']]`. A label wider than a row gets a row of its own. */
export function packItems<T extends { label: string }>(items: readonly T[], width: number): T[][] {
  const rows: T[][] = [];
  let used = 0;
  for (const item of items) {
    const row = rows[rows.length - 1];
    if (row !== undefined && used + DIVIDER + item.label.length <= width) {
      row.push(item);
      used += DIVIDER + item.label.length;
    } else {
      rows.push([item]);
      used = item.label.length;
    }
  }
  return rows;
}

export interface FoldCount {
  /** Files with hunks that are folded. */
  folded: number;
  /** Files with hunks, the ones a fold hides anything of. */
  foldable: number;
  /** Whether `fold all` would change anything; the pane draws it dim when not. */
  canFold: boolean;
  /** Whether `unfold all` would. */
  canUnfold: boolean;
}

/** How many of the files with hunks are folded, the ids in `foldedIds`. The
 * sample gives `{ folded: 1, foldable: 3, canFold: true, canUnfold: true }`. */
export function foldCount(files: readonly DiffFile[], foldedIds: readonly string[]): FoldCount {
  const ids = new Set(foldedIds);
  const foldable = files.filter((file) => file.hunks.length > 0);
  const folded = foldable.filter((file) => ids.has(file.id)).length;
  return { folded, foldable: foldable.length, canFold: folded < foldable.length, canUnfold: folded > 0 };
}

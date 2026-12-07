// The pane's file list: as much of each File Change as the pane and the
// review note need. The mod keeps it in its state, where the Diff itself is
// too large to go (types/index.d.ts mirrors FileSummary as ReviewFile).
//
// Sample: a Diff of `a.ts` (+2 -1) and `big.ts` (+1200 -400), with a fold
// threshold of 1500 changed lines.
import type { Diff, FileStatus } from "../types.ts";

export interface FileSummary {
  /** The Diff's own id for the file, what the pane keys its elements by. */
  id: string;
  path: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  dirty: boolean;
  /** Hunks hidden behind the header: large files start so, a press toggles it. */
  folded: boolean;
}

/** The file list for a Diff just computed. A fold the person set survives
 * from `previous`; a file seen for the first time starts folded when its
 * changed lines pass `foldLines`. The sample gives `a.ts` unfolded and
 * `big.ts` folded, at 1600 changed lines; with `a.ts` folded in `previous`,
 * `a.ts` stays folded. */
export function summariseFiles(diff: Diff, previous: readonly FileSummary[] | null, foldLines: number): FileSummary[] {
  const before = new Map((previous ?? []).map((f) => [f.id, f]));
  return diff.files.map((f) => ({
    id: f.id,
    path: f.path,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    binary: f.binary,
    dirty: f.dirty === true,
    folded: before.get(f.id)?.folded ?? f.additions + f.deletions > foldLines,
  }));
}

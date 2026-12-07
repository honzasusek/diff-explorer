// The note the mod hands Claude about the review open in the pane: what the
// person is reviewing, which files the Diff holds, how a code_ref block reads
// and whether Claude may commit. It rides beside a prompt as context the
// person never sees, and only when the conversation lacks it: the first
// prompt after a review opens, after its files or the commit switch change,
// and after a /clear or a compaction has dropped the last one. So the note
// names paths and statuses and never counts or dirty marks: those change
// with every Edit, and the note would go out again each turn.
//
// It used to be a section of the system prompt. An organization's security
// plugin can keep a person's plugins out of the system prompt, and then the
// section never arrived; a prompt's context is not held back that way.
//
// For the sample review (PR #412 "Retry charges", feature/retry against
// main, base commit base000) the note opens:
//
//   Review note from the diff-explorer pane (it replaces any earlier one):
//
//   The person is reviewing PR #412 "Retry charges" (feature/retry against
//   main) in the diff-explorer pane beside this conversation. ...
//   Files in the diff:
//   - modified src/payments/client.ts
//   - added src/payments/retry.ts
import type { FileStatus } from "../types.ts";

export interface ReviewSummary {
  /** How the transcript names the target: "PR #412", "working tree". */
  label: string;
  title: string | null;
  /** The head branch, or the short head commit. */
  head: string;
  /** The base branch or ref. */
  base: string;
  baseSha: string;
  url: string | null;
  files: readonly { path: string; status: FileStatus }[];
  /** The pane's switch: whether Claude may commit in this checkout. */
  autoCommit: boolean;
}

/** Files named one per line; past this many the rest is a count. */
const MAX_FILES = 150;

const CODE_REF_HELP = [
  "The person's prompts may end with <code_ref> blocks: lines they selected in the pane, quoted as they stood when selected.",
  'Each block names the file, the side ("new" is the version under review, "old" the base version) and the line range on that side.',
  "Each row is the line's number on that side (blank for a line of the other side), a marker (+ added, - deleted, blank unchanged), a bar, then the line.",
  'A block with stale="true" holds lines that have changed since they were selected; read the file before relying on them.',
  "A request that carries code_ref blocks is about those lines: apply it there unless the request itself names a wider scope.",
].join(" ");

/** What a prompt carries once the review the conversation was told of has closed. */
export const NO_REVIEW_NOTE =
  "Review note from the diff-explorer pane: no review is open in the pane now, so the earlier review note no longer applies.";

export function reviewNote(review: ReviewSummary): string {
  const title = review.title === null ? "" : ` "${review.title}"`;
  const url = review.url === null ? "" : ` Its page is ${review.url}.`;
  const shown = review.files.slice(0, MAX_FILES).map((f) => `- ${f.status} ${f.path}`);
  const more = review.files.length - shown.length;
  if (more > 0) shown.push(`- and ${more} more`);
  return [
    "Review note from the diff-explorer pane (it replaces any earlier one):",
    `The person is reviewing ${review.label}${title} (${review.head} against ${review.base}) in the diff-explorer pane beside this conversation.${url}`,
    `The diff is measured from commit ${review.baseSha}: \`git diff ${review.baseSha}\` shows it as it stands now, your own edits included.`,
    review.files.length === 0 ? "The diff holds no files." : ["Files in the diff:", ...shown].join("\n"),
    CODE_REF_HELP,
    review.autoCommit
      ? "This checkout is the person's review. Commits in it are allowed, by the auto-commit switch in the diff pane; do not push or open a pull request unless they ask."
      : "This checkout is the person's review. Do not commit in it: the auto-commit switch in the diff pane is off, and a git commit is refused. Do not push or open a pull request unless they ask.",
  ].join("\n\n");
}

/** What the next prompt carries about the review (`send`, null for nothing),
 * and what the conversation holds once it has (`told`). `told` going in is
 * the last note this conversation was sent, null for none or for the
 * no-review note.
 *
 * `nextNote(pr412, null)` gives `{ send: note, told: note }` with
 * `note = reviewNote(pr412)`. Asked again with that `told` it gives
 * `{ send: null, told: note }`: the conversation holds the note already.
 * Once the review closes, `nextNote(null, note)` gives
 * `{ send: NO_REVIEW_NOTE, told: null }`, so Claude stops acting on it. */
export function nextNote(
  review: ReviewSummary | null,
  told: string | null,
): { send: string | null; told: string | null } {
  if (review === null) return { send: told === null ? null : NO_REVIEW_NOTE, told: null };
  const note = reviewNote(review);
  return { send: note === told ? null : note, told: note };
}

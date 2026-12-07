// What /diff-explore reopens with no argument: the last target opened in a
// repository, kept in the mod's store across sessions as one record keyed by
// the repository's root directory. The record for a session is the one whose
// root is the session's directory or holds it: with `{ "/work/pay": ... }`
// both "/work/pay" and "/work/pay/src" find it and "/work/payroll" does not.
import { parseTarget } from "./target.ts";
import type { Target } from "./target.ts";

export interface Remembered {
  target: Target;
  /** The base ref given on the command line, else null for the default. */
  baseRef: string | null;
  /** The pane's Auto-commit Switch as last set; absent from an older record. */
  autoCommit?: boolean;
}

export type RecentReviews = Record<string, Remembered>;

/** Whether `path` is `dir` or lies under it: "/a/b" is inside "/a" and not inside "/ab". */
export function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

function isTarget(value: unknown): value is Target {
  if (typeof value !== "object" || value === null) return false;
  const t = value as { kind?: unknown; number?: unknown; name?: unknown };
  return (t.kind === "pr" && typeof t.number === "number") || (t.kind === "branch" && typeof t.name === "string") || t.kind === "worktree";
}

/** The store's value read back: a record of well-formed entries, anything
 * else (unset, an older shape) as empty, so a bad store never breaks /diff-explore. */
export function recentReviews(stored: unknown): RecentReviews {
  const out: RecentReviews = {};
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return out;
  for (const [dir, entry] of Object.entries(stored)) {
    if (typeof entry !== "object" || entry === null) continue;
    // Up to 0.2.24 the switch was stored as `commits`.
    const e = entry as { target?: unknown; baseRef?: unknown; autoCommit?: unknown; commits?: unknown };
    const autoCommit = e.autoCommit ?? e.commits;
    if (!isTarget(e.target) || (e.baseRef !== null && typeof e.baseRef !== "string")) continue;
    out[dir] = { target: e.target, baseRef: e.baseRef, ...(typeof autoCommit === "boolean" ? { autoCommit } : {}) };
  }
  return out;
}

/** The record of the repository holding `cwd`: the longest root that is `cwd` or above it. */
export function recentFor(recent: RecentReviews, cwd: string): Remembered | undefined {
  let best: string | undefined;
  for (const dir of Object.keys(recent)) {
    if (isInside(cwd, dir) && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best === undefined ? undefined : recent[best];
}

export function remember(recent: RecentReviews, dir: string, entry: Remembered): RecentReviews {
  return { ...recent, [dir]: entry };
}

/** Whether two targets name the same thing to review. A PR typed as `412`
 * and as `acme/pay#412` count as two, because only gh knows whether acme/pay
 * is this repository; the cost of guessing wrong is a switch back at its
 * default. */
function sameTarget(a: Target, b: Target): boolean {
  if (a.kind === "pr" && b.kind === "pr") {
    const repoOf = (t: typeof a) => `${t.owner ?? ""}/${t.repo ?? ""}`.toLowerCase();
    return a.number === b.number && repoOf(a) === repoOf(b);
  }
  if (a.kind === "branch" && b.kind === "branch") return a.name === b.name;
  return a.kind === b.kind;
}

/** The auto-commit switch's first setting for `target`, given the
 * repository's record. The record's switch counts only when the record is
 * for the same target. Otherwise the switch starts off for a PR, whose branch
 * is someone else's, and on for the person's own tree or branch. With a
 * record of the working tree at `autoCommit: true`, `autoCommitFor(record, { kind:
 * "pr", number: 412 })` is false. */
export function autoCommitFor(last: Remembered | undefined, target: Target): boolean {
  if (last?.autoCommit !== undefined && sameTarget(last.target, target)) return last.autoCommit;
  return target.kind !== "pr";
}

/** What `/diff-explore <args>` asks to open: the target the first word names
 * and the base ref after it, or, with nothing typed, the last target of this
 * repository with its base ref. `"412 main"` gives PR 412 against main;
 * `""` gives the record's target, or `nothing-to-reopen` with no record;
 * a first word that names no target is `unusable`. */
export function exploreRequest(
  args: string,
  last: Remembered | undefined,
): { target: Target; baseRef: string | null } | { refused: "nothing-to-reopen" | "unusable" } {
  const [first = "", typedBase] = args.trim().split(/\s+/);
  if (first === "") return last === undefined ? { refused: "nothing-to-reopen" } : { target: last.target, baseRef: last.baseRef };
  const target = parseTarget(first);
  return target === undefined ? { refused: "unusable" } : { target, baseRef: typedBase ?? null };
}

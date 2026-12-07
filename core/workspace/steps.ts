// What the status line says while /diff-explore opens a target: the step
// the Workspace is on, read from the command it is about to run. The Runner
// is core's only way out (ADR-0004), so the hook wraps its Runner and asks
// this function about each command, and the Workspace reports nothing.
//
// `gh pr view 412 --json ...` and `git fetch origin main` are "fetching",
// `gh pr checkout 412` and `git checkout feature` are "checking out",
// `git merge-base ...` and `git diff ...` are "diffing". Any other command,
// such as `git rev-parse HEAD`, is null: the step before it goes on.

export type OpenStep = "fetching" | "checking out" | "diffing";

/** git's options that take a value in the next word, as the Workspace passes them. */
const WITH_VALUE = new Set(["-c", "-C"]);

/** The first two words after the tool's own options: `pr view`, `fetch origin`. */
function subcommand(argv: readonly string[]): string[] {
  const words: string[] = [];
  for (let i = 1; i < argv.length && words.length < 2; i++) {
    const word = argv[i] ?? "";
    if (WITH_VALUE.has(word)) i += 1;
    else if (!word.startsWith("-")) words.push(word);
  }
  return words;
}

export function stepOf(argv: readonly string[]): OpenStep | null {
  const [first, second] = subcommand(argv);
  if (argv[0] === "gh") {
    if (first === "pr" && second === "view") return "fetching";
    if (first === "pr" && second === "checkout") return "checking out";
    return null;
  }
  if (argv[0] !== "git") return null;
  switch (first) {
    case "fetch":
      return "fetching";
    case "checkout":
      return "checking out";
    case "merge-base":
    case "diff":
      return "diffing";
    default:
      return null;
  }
}

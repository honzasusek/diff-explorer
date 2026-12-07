// Whether a shell command Claude is about to run makes a git commit, for the
// guard that refuses commits while the pane's switch is off. It catches
// slips, not someone working around it: a script that commits gets through.
//
// Quotes are dropped first, so `bash -c "git commit"` reads as the words
// `bash -c git commit`. The command is then cut into segments at `&&`, `||`,
// `&`, `;`, `|`, newlines, parentheses, braces and backticks. A segment
// commits when its command is git, named as `git` or by a path like
// `/usr/bin/git`, and the word after git's own options is `commit`.
//
// The command is the first word that does not only set up the run: a
// variable (`GIT_AUTHOR_NAME=x`), an option, a number, or a word in RUNS_NEXT
// (`sudo`, `env`, `bash`). So `cd pkg && git -c user.name=x commit`,
// `sudo git commit` and `bash -c "git commit"` are commits;
// `git log --grep commit`, `echo git commit` and `grep "git commit" .` are not.

/** Words that run the words after them as a command. */
const RUNS_NEXT = new Set(["sudo", "env", "command", "exec", "time", "nohup", "nice", "timeout", "xargs", "eval", "sh", "bash", "zsh", "dash"]);

/** git's options that take a value in the next word. */
const WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"]);

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** Whether a word only sets up the command that follows it. */
function setsUp(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || word.startsWith("-") || /^\d+$/.test(word) || RUNS_NEXT.has(basename(word));
}

function isCommitSegment(segment: string): boolean {
  const words = segment.trim().split(/\s+/).filter((w) => w !== "");
  const at = words.findIndex((w) => !setsUp(w));
  if (at < 0 || basename(words[at] ?? "") !== "git") return false;
  for (let i = at + 1; i < words.length; i++) {
    const word = words[i] ?? "";
    if (WITH_VALUE.has(word)) {
      i += 1;
      continue;
    }
    if (word.startsWith("-")) continue;
    return word === "commit";
  }
  return false;
}

export function isGitCommit(command: string): boolean {
  return command
    .replace(/["']/g, "")
    .split(/&&|\|\||[&;|\n(){}`]/)
    .some(isCommitSegment);
}

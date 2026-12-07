import assert from "node:assert/strict";
import { test } from "node:test";

import { isGitCommit } from "./gitCommand.ts";

test("a git commit is found behind options and in a chain", () => {
  for (const command of [
    "git commit -m x",
    "git commit --amend --no-edit",
    "cd pkg && git -c user.name=x commit -m y",
    "git -C /repo commit",
    "git --git-dir .git commit",
    "git add -A; git commit -m 'all'",
    "git add -A\ngit commit -m all",
  ]) {
    assert.equal(isGitCommit(command), true, command);
  }
});

test("a git commit is found by path, through a shell or a wrapper, and in a subshell", () => {
  for (const command of [
    "/usr/bin/git commit -m x",
    'bash -c "git commit -m x"',
    "sh -c 'cd pkg && git commit'",
    "GIT_AUTHOR_NAME=x git commit",
    "sudo git commit",
    "env -i git commit",
    "timeout 30 git commit",
    "(cd pkg && git commit)",
    "echo $(git commit -m x)",
    "echo `git commit -m x`",
    "{ git commit; }",
    "git add -A & git commit",
  ]) {
    assert.equal(isGitCommit(command), true, command);
  }
});

test("other git commands and other programs are not commits", () => {
  for (const command of ["git log --grep commit", "git show HEAD", "git status", "echo commit", "gh pr view", "npm run commit", "git -c x=y"]) {
    assert.equal(isGitCommit(command), false, command);
  }
});

test("words git and commit as another program's arguments are not commits", () => {
  for (const command of ['grep -rn "git commit" .', "echo git commit", 'rg "git commit -m"', "git log --grep 'git commit'"]) {
    assert.equal(isGitCommit(command), false, command);
  }
});

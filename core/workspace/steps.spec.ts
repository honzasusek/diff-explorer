import assert from "node:assert/strict";
import { test } from "node:test";

import { stepOf } from "./steps.ts";

test("the step is read from the command the Workspace runs, past git's own options", () => {
  assert.equal(stepOf(["gh", "pr", "view", "412", "--json", "number"]), "fetching");
  assert.equal(stepOf(["git", "-c", "core.quotePath=false", "fetch", "--quiet", "origin", "main"]), "fetching");
  assert.equal(stepOf(["gh", "pr", "checkout", "412", "--repo", "acme/pay"]), "checking out");
  assert.equal(stepOf(["git", "-c", "core.quotePath=false", "checkout", "--quiet", "feature"]), "checking out");
  assert.equal(stepOf(["git", "-c", "core.quotePath=false", "merge-base", "origin/main", "HEAD"]), "diffing");
  assert.equal(stepOf(["git", "-c", "core.quotePath=false", "diff", "--no-color", "base000"]), "diffing");
});

test("a command that is no step of its own keeps the step before it", () => {
  for (const argv of [["git", "-c", "core.quotePath=false", "rev-parse", "HEAD"], ["git", "status", "--porcelain=v1"], ["gh", "auth", "status"], ["git"], []]) {
    assert.equal(stepOf(argv), null, argv.join(" "));
  }
});

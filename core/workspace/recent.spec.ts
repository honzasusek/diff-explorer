import assert from "node:assert/strict";
import { test } from "node:test";

import { autoCommitFor, exploreRequest, isInside, recentFor, recentReviews, remember } from "./recent.ts";

const pay = { target: { kind: "pr" as const, number: 412 }, baseRef: null };
const web = { target: { kind: "worktree" as const }, baseRef: "main", autoCommit: false };

test("isInside takes the directory itself and what lies under it, not a sibling with the same prefix", () => {
  assert.equal(isInside("/a", "/a"), true);
  assert.equal(isInside("/a/b", "/a"), true);
  assert.equal(isInside("/a/b", "/a/"), true);
  assert.equal(isInside("/ab", "/a"), false);
  assert.equal(isInside("/", "/a"), false);
});

test("recentFor picks the record of the repository holding the directory, the deepest when nested", () => {
  const recent = remember(remember({}, "/work/pay", pay), "/work/pay/web", web);
  assert.deepEqual(recentFor(recent, "/work/pay"), pay);
  assert.deepEqual(recentFor(recent, "/work/pay/src"), pay);
  assert.deepEqual(recentFor(recent, "/work/pay/web/app"), web);
  assert.equal(recentFor(recent, "/work/payroll"), undefined);
  assert.equal(recentFor({}, "/work/pay"), undefined);
});

test("recentReviews reads back only well-formed entries", () => {
  const stored = JSON.parse(JSON.stringify({ "/work/pay": pay, "/bad": { target: { kind: "pr" } }, "/worse": 3 }));
  assert.deepEqual(recentReviews(stored), { "/work/pay": pay });
  assert.deepEqual(recentReviews({ "/w": { ...web, autoCommit: "yes" } }), { "/w": { target: web.target, baseRef: "main" } });
  // Up to 0.2.24 the switch was stored as `commits`.
  assert.deepEqual(recentReviews({ "/w": { target: web.target, baseRef: "main", commits: true } }), { "/w": { target: web.target, baseRef: "main", autoCommit: true } });
  assert.deepEqual(recentReviews({ "/w": web }), { "/w": web });
  assert.deepEqual(recentReviews(undefined), {});
  assert.deepEqual(recentReviews([pay]), {});
});

test("autoCommitFor takes the remembered switch only for the same target, else off for a PR and on otherwise", () => {
  const pr412 = { kind: "pr" as const, number: 412 };
  const worktree = { kind: "worktree" as const };
  const onTree = { target: worktree, baseRef: null, autoCommit: true };
  // A PR opened right after the person's own tree starts off, not on.
  assert.equal(autoCommitFor(onTree, pr412), false);
  assert.equal(autoCommitFor(onTree, worktree), true);
  // The switch a PR was left at comes back with that PR, not with another.
  const onPr = { target: pr412, baseRef: null, autoCommit: true };
  assert.equal(autoCommitFor(onPr, pr412), true);
  assert.equal(autoCommitFor(onPr, { kind: "pr", number: 413 }), false);
  assert.equal(autoCommitFor(onPr, { kind: "pr", number: 412, owner: "acme", repo: "pay" }), false);
  const offBranch = { target: { kind: "branch" as const, name: "feature/retry" }, baseRef: null, autoCommit: false };
  assert.equal(autoCommitFor(offBranch, { kind: "branch", name: "feature/retry" }), false);
  assert.equal(autoCommitFor(offBranch, { kind: "branch", name: "main" }), true);
  // Nothing remembered, or an older record without the switch: the default.
  assert.equal(autoCommitFor(undefined, pr412), false);
  assert.equal(autoCommitFor(undefined, worktree), true);
  assert.equal(autoCommitFor({ target: pr412, baseRef: null }, pr412), false);
});

test("exploreRequest reads a target and a base ref, else reopens the last target here", () => {
  const last = { target: { kind: "branch" as const, name: "feature" }, baseRef: "develop" };
  assert.deepEqual(exploreRequest("412 main", last), { target: { kind: "pr", number: 412 }, baseRef: "main" });
  assert.deepEqual(exploreRequest("  .  ", last), { target: { kind: "worktree" }, baseRef: null });
  assert.deepEqual(exploreRequest("", last), { target: last.target, baseRef: "develop" });
  assert.deepEqual(exploreRequest("", undefined), { refused: "nothing-to-reopen" });
  assert.deepEqual(exploreRequest("what?", last), { refused: "unusable" });
});

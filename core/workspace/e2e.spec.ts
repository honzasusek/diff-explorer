// The one test that runs real gh and git against GitHub, opt-in because it
// needs the network and a `gh auth login`: DIFF_EXPLORER_E2E=1 npm test.
// The other Workspace tests answer gh from canned JSON, so only this one
// notices when gh's answers or its checkout change shape.
//
// It clones octocat/Hello-World, GitHub's own sample repository, and opens
// its pull request #6: merged long ago, from a fork, one file changed, so
// what it shows does not move.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeRunner } from "../../node/runner.ts";
import { createWorkspace } from "./workspace.ts";

const E2E = process.env["DIFF_EXPLORER_E2E"] === "1";
const PR = 6;

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function sh(cwd: string, ...argv: string[]): Promise<string> {
  const res = await nodeRunner.run(argv, { cwd, timeoutMs: 120_000 });
  if (res.exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

test(`a pull request of octocat/Hello-World opens with real gh, and reopens as owner/repo#n`, { skip: !E2E && "set DIFF_EXPLORER_E2E=1 to run it" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "diff-explorer-e2e-"));
  dirs.push(dir);
  const work = join(dir, "Hello-World");
  await sh(dir, "git", "clone", "--quiet", "https://github.com/octocat/Hello-World.git", work);
  const expected = JSON.parse(await sh(work, "gh", "pr", "view", String(PR), "--json", "headRefOid,baseRefName,files")) as {
    headRefOid: string;
    baseRefName: string;
    files: { path: string }[];
  };

  const ws = createWorkspace(nodeRunner, work);
  const info = await ws.open({ kind: "pr", number: PR });
  assert.equal(info.kind, "pr");
  assert.equal(info.pr?.number, PR);
  assert.equal(info.pr?.baseRefName, expected.baseRefName);
  assert.equal(info.headSha, expected.headRefOid);
  const diff = await ws.diff();
  assert.deepEqual(diff.files.map((f) => f.path).sort(), expected.files.map((f) => f.path).sort());

  const again = await createWorkspace(nodeRunner, work).open({ kind: "pr", number: PR, owner: "octocat", repo: "Hello-World" });
  assert.equal(again.headSha, expected.headRefOid);
});

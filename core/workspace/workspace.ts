// The Workspace: the session's checkout, a Base to diff against, and the
// Diff of the working tree against it. Everything git and gh is hidden here
// and reaches the outside only through the Runner port.
import type { Diff, DiffFile, FileStatus, PRMeta, WorkspaceInfo } from "../types.ts";
import type { Runner, RunResult } from "./runner.ts";
import type { Target } from "./target.ts";
import { WorkspaceError, messageOf } from "./errors.ts";
import { buildDiff, fileId, parseUnifiedDiff } from "../diff/parser.ts";

export interface OpenOptions {
  /** The ref to measure the Diff from; default origin/HEAD, then main, then master. For PRs, origin/<base branch>. */
  baseRef?: string;
}

export interface Workspace {
  /** Checks the target out in place (PRs and branches) and resolves Base and Head. Idempotent. */
  open(target: Target, opts?: OpenOptions): Promise<WorkspaceInfo>;
  /** The working tree against Base: never cached, Dirty Files flagged, untracked files included as added. */
  diff(): Promise<Diff>;
  /** Restores a Dirty File to the committed Head, or deletes it when untracked. */
  revert(path: string): Promise<void>;
  /** The file of the Diff with every line of it in its hunks, not just three
   * around each change: one hunk from line 1 to the end. An added or deleted
   * file is whole already, and so is a binary one with no lines; a patch too
   * large for the Runner gives null. */
  wholeFile(file: DiffFile): Promise<DiffFile | null>;
}

const GIT = ["git", "-c", "core.quotePath=false"];
/** The patch as the parser wants it: no colour, no external driver, renames detected, three context lines. */
const DIFF_ARGS = ["diff", "--no-color", "--no-ext-diff", "-M", "-U3"];
const SLOW_MS = 600_000;
const DIFF_MS = 120_000;
/** Context lines that cover any file: git's largest count. */
const ALL_CONTEXT = 2_147_483_647;
const PR_FIELDS = "number,title,body,author,url,baseRefName,baseRefOid,headRefName,headRefOid,state,isDraft,additions,deletions,changedFiles";
const BASE_CANDIDATES = ["origin/HEAD", "main", "master"];

interface StatusEntry {
  x: string;
  y: string;
  path: string;
  /** The original path of a rename or copy. */
  from: string | null;
}

/** How the Workspace runs one command: the Runner's options, and the exit
 * codes that are not failures. */
interface CommandOptions {
  cwd?: string;
  /** Exit codes that are not failures. */
  ok?: number[];
  timeoutMs?: number;
}

/** One changed file as `git diff --name-status -z` lists it: a rename or copy names the old path, then the new. */
interface Listed {
  status: FileStatus;
  paths: string[];
}

const STATUS_OF: Record<string, FileStatus> = { A: "added", D: "deleted", R: "renamed", C: "copied" };

/** `git diff --name-status -z -M`: "M NUL path NUL" per file, "R100 NUL old NUL new NUL" for a rename. */
function parseNameStatus(out: string): Listed[] {
  const parts = out.split("\0");
  const listed: Listed[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const letter = parts[i]?.[0] ?? "";
    const status = STATUS_OF[letter] ?? "modified";
    const two = letter === "R" || letter === "C";
    const paths = two ? [parts[i + 1] ?? "", parts[i + 2] ?? ""] : [parts[i + 1] ?? ""];
    if (paths.every((p) => p !== "")) listed.push({ status, paths });
    i += two ? 3 : 2;
  }
  return listed;
}

/** The counts of `git diff --numstat -z` for one file: "add TAB del TAB path NUL", "- TAB -" for a binary file. */
function parseNumstat(out: string): { additions: number; deletions: number; binary: boolean } {
  const [a = "", d = ""] = out.split("\t");
  const binary = a === "-";
  return { additions: binary ? 0 : Number(a) || 0, deletions: binary ? 0 : Number(d) || 0, binary };
}

function firstLine(text: string): string {
  return text.split("\n")[0] ?? "";
}

function failure(argv: readonly string[], res: RunResult): WorkspaceError {
  const text = (res.stderr || res.stdout).trim();
  const cmd = argv
    .filter((a) => a !== "-c" && a !== "core.quotePath=false")
    .slice(0, 3)
    .join(" ");
  if (argv[0] === "gh") {
    if (res.exitCode === 4 || /not logged in|gh auth login|authentication/i.test(text)) {
      return new WorkspaceError("GhNotAuthenticated", "gh is not logged in: run `gh auth login`", text);
    }
    if (/no git remotes|none of the git remotes|not a git repository/i.test(text)) {
      return new WorkspaceError("NoGitHubRemote", "this repository has no GitHub remote", text);
    }
    if (/could not resolve|no pull requests found|not found|could not find/i.test(text)) {
      return new WorkspaceError("TargetNotFound", "no such pull request", text);
    }
    return new WorkspaceError("GitFailed", `${cmd} failed: ${firstLine(text)}`, text);
  }
  if (/not a git repository/i.test(text)) {
    return new WorkspaceError("NotAGitRepo", "not inside a git repository", text);
  }
  return new WorkspaceError("GitFailed", `${cmd} failed: ${firstLine(text)}`, text);
}

/** `git status --porcelain=v1 -z`: "XY path" entries, renames followed by their source. */
function parseStatus(out: string): StatusEntry[] {
  const parts = out.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (part.length < 4) continue;
    const x = part[0] ?? " ";
    const y = part[1] ?? " ";
    const path = part.slice(3);
    let from: string | null = null;
    if (x === "R" || x === "C" || y === "R" || y === "C") from = parts[++i] ?? null;
    entries.push({ x, y, path, from });
  }
  return entries;
}

function str(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === "string" ? v : "";
}

function num(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  return typeof v === "number" ? v : 0;
}

function toPrMeta(raw: unknown): PRMeta {
  if (typeof raw !== "object" || raw === null) throw new WorkspaceError("GitFailed", "gh returned no pull request");
  const o = raw as Record<string, unknown>;
  const url = str(o, "url");
  const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  const author = o["author"];
  return {
    owner: m?.[1] ?? "",
    repo: m?.[2] ?? "",
    number: num(o, "number") || Number(m?.[3] ?? 0),
    title: str(o, "title"),
    body: str(o, "body"),
    author: typeof author === "object" && author !== null ? str(author as Record<string, unknown>, "login") : "",
    url,
    baseRefName: str(o, "baseRefName"),
    baseRefOid: str(o, "baseRefOid"),
    headRefName: str(o, "headRefName"),
    headRefOid: str(o, "headRefOid"),
    state: str(o, "state"),
    isDraft: o["isDraft"] === true,
    additions: num(o, "additions"),
    deletions: num(o, "deletions"),
    changedFiles: num(o, "changedFiles"),
  };
}

/** The `owner/repo` of each remote in `git remote -v` output, lower-cased,
 * whatever the URL's form: `git@github.com:Acme/Pay.git`,
 * `https://github.com/acme/pay` and `ssh://git@github.com/acme/pay.git` all
 * give `acme/pay`. A remote that is a local path gives its last two folders;
 * those match a GitHub repository's name only by a rare accident, so the
 * parse does not tell hosts and paths apart. */
function remoteRepos(out: string): Set<string> {
  const repos = new Set<string>();
  for (const line of out.split("\n")) {
    const url = line.split(/\s+/)[1] ?? "";
    const m = /[:/]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
    if (m) repos.add(`${m[1]}/${m[2]}`.toLowerCase());
  }
  return repos;
}

function repoFlag(target: Target & { kind: "pr" }): string[] {
  return target.owner && target.repo ? ["--repo", `${target.owner}/${target.repo}`] : [];
}

function byPath(a: DiffFile, b: DiffFile): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

export function createWorkspace(runner: Runner, cwd: string, opened?: WorkspaceInfo): Workspace {
  let info: WorkspaceInfo | undefined = opened;
  let root: string | undefined = opened?.dir;

  async function run(argv: string[], opts: CommandOptions = {}): Promise<RunResult> {
    let res: RunResult;
    try {
      res = await runner.run(argv, { cwd: opts.cwd ?? root ?? cwd, timeoutMs: opts.timeoutMs });
    } catch (err) {
      const tool = argv[0] ?? "command";
      throw new WorkspaceError(tool === "gh" ? "GhNotInstalled" : "GitFailed", `${tool} could not run: ${messageOf(err)}`);
    }
    if (res.exitCode !== 0 && !(opts.ok ?? []).includes(res.exitCode)) throw failure(argv, res);
    return res;
  }

  const git = (args: string[], opts?: CommandOptions): Promise<RunResult> => run([...GIT, ...args], opts);
  const out = async (args: string[], opts?: CommandOptions): Promise<string> => (await git(args, opts)).stdout.trim();

  async function status(): Promise<StatusEntry[]> {
    return parseStatus((await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"])).stdout);
  }

  /** Refuses to leave a dirty tree for another branch. The tree is already
   * on the target when HEAD is on `branch`, or, for a merged pull request
   * whose branch is gone, when HEAD is detached at its head commit `sha`:
   * checkoutPr leaves it there, so that is the PR checked out before. A named
   * branch at that commit does not count, because its edits may be the
   * person's own. */
  async function ensureCleanFor(branch: string, sha = ""): Promise<void> {
    const current = await out(["rev-parse", "--abbrev-ref", "HEAD"]);
    if (current === branch) return;
    if (current === "HEAD" && sha !== "" && (await out(["rev-parse", "HEAD"])) === sha) return;
    if ((await status()).length > 0) {
      throw new WorkspaceError(
        "DirtyCheckout",
        `the working tree on ${current} has uncommitted changes; commit or stash them first, or run /diff-explore . to review the working tree`,
      );
    }
  }

  async function defaultBase(): Promise<string> {
    for (const ref of BASE_CANDIDATES) {
      const res = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { ok: [1] });
      if (res.exitCode === 0) return ref;
    }
    throw new WorkspaceError("GitFailed", `no base ref found (tried ${BASE_CANDIDATES.join(", ")}); pass one`);
  }

  async function mergeBase(baseRef: string): Promise<string> {
    const res = await git(["merge-base", baseRef, "HEAD"], { ok: [1, 128] });
    if (res.exitCode !== 0) {
      throw new WorkspaceError("TargetNotFound", `no merge base between ${baseRef} and HEAD`, res.stderr.trim());
    }
    return res.stdout.trim();
  }

  async function viewPr(target: Target & { kind: "pr" }): Promise<PRMeta> {
    const res = await run(["gh", "pr", "view", String(target.number), "--json", PR_FIELDS, ...repoFlag(target)], {
      timeoutMs: DIFF_MS,
    });
    let raw: unknown;
    try {
      raw = JSON.parse(res.stdout);
    } catch {
      throw new WorkspaceError("GitFailed", "gh pr view returned something that is not JSON", res.stdout);
    }
    return toPrMeta(raw);
  }

  /** Checks the PR's head out. `gh pr checkout` wants the head branch, which is
   * gone once a merged PR's branch is deleted; GitHub still serves
   * `refs/pull/N/head`, so that case fetches it and checks it out detached. */
  async function checkoutPr(target: Target & { kind: "pr" }, pr: PRMeta): Promise<void> {
    const argv = ["gh", "pr", "checkout", String(pr.number), ...repoFlag(target)];
    const res = await run(argv, { timeoutMs: SLOW_MS, ok: [1] });
    if (res.exitCode === 0) return;
    if (!/couldn't find remote ref/i.test(res.stderr)) throw failure(argv, res);
    const remote = target.owner === undefined ? "origin" : `https://github.com/${pr.owner}/${pr.repo}.git`;
    await git(["fetch", "--quiet", remote, `refs/pull/${pr.number}/head`], { timeoutMs: SLOW_MS });
    await git(["checkout", "--quiet", "--detach", "FETCH_HEAD"]);
  }

  /** Where a merged PR is measured from: the base commit it was merged onto.
   * Once merged, its head is part of the base branch, so the merge-base with
   * that branch today is the head itself and the Diff would be empty. GitHub
   * keeps that commit as baseRefOid. Undefined for a PR that is not merged,
   * or when this checkout lacks the commit (a base branch pushed over since),
   * and the base branch as it is now serves. */
  async function mergedBase(pr: PRMeta): Promise<string | undefined> {
    if (pr.state !== "MERGED" || pr.baseRefOid === "") return undefined;
    const res = await git(["rev-parse", "--verify", "--quiet", `${pr.baseRefOid}^{commit}`], { ok: [1] });
    return res.exitCode === 0 ? pr.baseRefOid : undefined;
  }

  async function open(target: Target, opts: OpenOptions = {}): Promise<WorkspaceInfo> {
    root = await out(["rev-parse", "--show-toplevel"], { cwd });
    let kind: WorkspaceInfo["kind"];
    let key: string;
    let baseRef: string;
    let pr: PRMeta | undefined;
    let mergedOnto: string | undefined;
    if (target.kind === "pr") {
      // A PR named with its repository must be of a repository this checkout
      // has as a remote: `gh pr checkout --repo` would otherwise check another
      // repository's branch out here.
      if (target.owner && target.repo) {
        const named = `${target.owner}/${target.repo}`;
        if (!remoteRepos(await out(["remote", "-v"])).has(named.toLowerCase())) {
          throw new WorkspaceError(
            "OtherRepository",
            `${named} is not a remote of this repository, and /diff-explore reviews only the repository the session is in`,
          );
        }
      }
      pr = await viewPr(target);
      await ensureCleanFor(pr.headRefName, pr.headRefOid);
      await checkoutPr(target, pr);
      await git(["fetch", "--quiet", "origin", pr.baseRefName], { timeoutMs: SLOW_MS });
      baseRef = opts.baseRef ?? `origin/${pr.baseRefName}`;
      if (opts.baseRef === undefined) mergedOnto = await mergedBase(pr);
      kind = "pr";
      key = `pr:${pr.owner}/${pr.repo}#${pr.number}`;
    } else {
      if (target.kind === "branch") {
        await ensureCleanFor(target.name);
        await git(["checkout", "--quiet", target.name]);
      }
      baseRef = opts.baseRef ?? (await defaultBase());
      kind = "local";
      key = `local:${root}`;
    }
    const baseSha = await mergeBase(mergedOnto ?? baseRef);
    const headSha = await out(["rev-parse", "HEAD"]);
    info = { key, kind, dir: root, baseRef, baseSha, headSha, ...(pr ? { pr } : {}) };
    return info;
  }

  /** A file whose own patch the Runner cut: its counts from numstat, no
   * hunks, marked so the pane can say it is too large to draw. */
  async function tooLarge(baseSha: string, listed: Listed): Promise<DiffFile> {
    const res = await git(["diff", "--numstat", "-z", "-M", baseSha, "--", ...listed.paths], { timeoutMs: DIFF_MS });
    const counts = parseNumstat(res.stdout);
    const oldPath = listed.status === "added" ? null : (listed.paths[0] ?? null);
    const newPath = listed.status === "deleted" ? null : (listed.paths[listed.paths.length - 1] ?? null);
    const path = newPath ?? oldPath ?? "";
    return { id: fileId(path), oldPath, newPath, path, status: listed.status, hunks: [], truncated: true, ...counts };
  }

  /** The Diff one file at a time, for a patch the Runner cut at its cap
   * (the engine keeps 4 MiB of a stream): the changed files from
   * `git diff --name-status`, each diffed alone. */
  async function diffPerFile(baseSha: string): Promise<DiffFile[]> {
    const listed = await git(["diff", "--name-status", "-z", "-M", baseSha], { timeoutMs: DIFF_MS });
    const files: DiffFile[] = [];
    for (const entry of parseNameStatus(listed.stdout)) {
      const res = await git([...DIFF_ARGS, baseSha, "--", ...entry.paths], { timeoutMs: DIFF_MS });
      if (res.isStdoutTruncated === true) files.push(await tooLarge(baseSha, entry));
      else files.push(...parseUnifiedDiff(res.stdout));
    }
    return files;
  }

  async function diff(): Promise<Diff> {
    if (!info) throw new WorkspaceError("GitFailed", "no target is open");
    const patch = await git([...DIFF_ARGS, info.baseSha], { timeoutMs: DIFF_MS });
    const files = patch.isStdoutTruncated === true ? await diffPerFile(info.baseSha) : parseUnifiedDiff(patch.stdout);
    const entries = await status();
    const dirty = new Set<string>();
    for (const e of entries) {
      dirty.add(e.path);
      if (e.from) dirty.add(e.from);
    }
    for (const e of entries) {
      if (e.x !== "?") continue;
      const res = await git(["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", e.path], { ok: [1] });
      const file: DiffFile = parseUnifiedDiff(res.stdout)[0] ?? {
        id: fileId(e.path),
        oldPath: null,
        newPath: e.path,
        path: e.path,
        status: "added",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      file.status = "added";
      file.oldPath = null;
      if (res.isStdoutTruncated === true) {
        file.hunks = [];
        file.truncated = true;
      }
      files.push(file);
    }
    for (const f of files) {
      if (dirty.has(f.path) || (f.oldPath !== null && dirty.has(f.oldPath))) f.dirty = true;
    }
    files.sort(byPath);
    return buildDiff(files);
  }

  async function revert(path: string): Promise<void> {
    if (!root) root = await out(["rev-parse", "--show-toplevel"], { cwd });
    const entry = (await status()).find((e) => e.path === path || e.from === path);
    if (!entry) throw new WorkspaceError("NotDirty", `${path} has no uncommitted changes`);
    if (entry.x === "?") {
      await git(["clean", "--force", "-d", "--quiet", "--", entry.path]);
      return;
    }
    if (entry.from !== null) {
      await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", entry.from]);
      await git(["rm", "--force", "--quiet", "--", entry.path]);
      return;
    }
    if (entry.x === "A") {
      await git(["rm", "--force", "--quiet", "--", entry.path]);
      return;
    }
    await git(["restore", "--source=HEAD", "--staged", "--worktree", "--", entry.path]);
  }

  async function wholeFile(file: DiffFile): Promise<DiffFile | null> {
    if (!info) throw new WorkspaceError("GitFailed", "no target is open");
    if (file.binary || file.status === "added" || file.status === "deleted") return file;
    const paths = file.oldPath !== null && file.oldPath !== file.path ? [file.oldPath, file.path] : [file.path];
    const args = ["diff", "--no-color", "--no-ext-diff", "-M", `-U${ALL_CONTEXT}`, info.baseSha, "--", ...paths];
    const res = await git(args, { timeoutMs: DIFF_MS });
    if (res.isStdoutTruncated === true) return null;
    const whole = parseUnifiedDiff(res.stdout).find((f) => f.path === file.path);
    // No patch: the file matches Base again, and its own hunks are all there is.
    return whole === undefined ? file : { ...whole, dirty: file.dirty };
  }

  return { open, diff, revert, wholeFile };
}

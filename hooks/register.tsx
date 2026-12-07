import { atom, read, update } from 'claude-code'
import type { Args, EngineInterface, EventResult, Next, Register } from 'claude-code'

import type { DiffView, Review, ReviewInfo } from '../types'
import type { CodeRef, Diff, DiffFile, HunkRow, WorkspaceInfo } from '../core/types.ts'
import { basketReducer, markStale } from '../core/basket/basketReducer.ts'
import { readConfig } from '../core/config.ts'
import type { Config } from '../core/config.ts'
import { summariseFiles } from '../core/diff/fileList.ts'
import { fileKey, hunkKey } from '../core/diff/layout.ts'
import { scrolledTop, topFor } from '../core/diff/window.ts'
import { hunkOfRef, promptWithRefs, refLabel, refsInText, suggestRefs } from '../core/diff/refs.ts'
import { captureFile, captureHunk, captureRows, gutterPress } from '../core/diff/selection.ts'
import { nextNote } from '../core/prompt/reviewNote.ts'
import type { ReviewSummary } from '../core/prompt/reviewNote.ts'
import { isGitCommit } from '../core/workspace/gitCommand.ts'
import { autoCommitFor, exploreRequest, isInside, recentFor, recentReviews, remember } from '../core/workspace/recent.ts'
import type { Remembered } from '../core/workspace/recent.ts'
import { explainError, messageOf } from '../core/workspace/errors.ts'
import { describeTarget } from '../core/workspace/target.ts'
import { createWorkspace } from '../core/workspace/workspace.ts'
import type { Workspace } from '../core/workspace/workspace.ts'
import { renderBand } from './band.tsx'
import type { BandActions } from './band.tsx'
import { runAdd, runRef, runRefs, runRevert } from './commands.ts'
import type { Outcome } from './commands.ts'
import { plural, renderPane } from './pane.tsx'
import { renderRichPane } from './paneRich.tsx'
import type { PaneActions } from './pane.tsx'
import { engineRunner, reportingRunner } from './runner.ts'
import { PANE, cachedDiff, diffCache, paneWindow } from './state.ts'

// Bump the tag when Review's fields change: a reload keeps what the previous
// version stored, and a different tag reads as the initial value instead.
// The atom stays in this file: the validator reads every update's source here.
const review = atom({ plugin: 'diff-explorer', key: 'review' } as const, null, {
  shape: 'review-5',
})
/** The Basket: the Code Refs the next prompt carries. */
const basket = atom({ plugin: 'diff-explorer', key: 'basket' } as const, [], { shape: 'basket-1' })
/** The gutter row of the first press, until the second completes the range. */
const anchor = atom({ plugin: 'diff-explorer', key: 'anchor' } as const, null, { shape: 'anchor-1' })
/** How the pane draws hunks: one column, or the old side beside the new. */
const view = atom({ plugin: 'diff-explorer', key: 'view' } as const, 'unified', { shape: 'view-2' })
/** The hunk the desktop pane draws for picking lines, `src-a-ts:2`, or null.
 * The desktop draws a hunk as one block of text, which fits a whole diff in
 * one drawing but has no line to press; the hunk named here is drawn a line
 * per row instead, each with its numbers as a button. */
const picking = atom({ plugin: 'diff-explorer', key: 'picking' } as const, null, { shape: 'picking-1' })
/** The diff row at the top of the terminal pane's window, 0 at the first
 * file's header. The terminal pane scrolls its diff itself under a head that
 * stays put (pane.tsx), so the scroll position is the mod's to keep. */
const top = atom({ plugin: 'diff-explorer', key: 'top' } as const, 0, { shape: 'top-1' })
/** The review note this conversation was last sent (core/prompt/reviewNote.ts),
 * the session it went to and the row it went out with (heldNote). Null
 * before any note and once the conversation is told no review is open. */
const told = atom({ plugin: 'diff-explorer', key: 'told' } as const, null, { shape: 'told-3' })

/** Body columns to ask the dock for; the engine caps a dock at 45% of the terminal. */
const PANE_COLUMNS = 80

/** The store key of the last target per repository (core/workspace/recent.ts). */
const RECENT_KEY = 'recent'

/** The store key of the pane's view: a habit of the person's, the same in every repository. */
const VIEW_KEY = 'view'

const EXPLORE_USAGE = 'Usage: /diff-explore <number | url | owner/repo#n | branch | .> [base ref]'

const COMMITS_OFF = 'Commits are off for this review: the "auto-commit" switch in the diff pane turns them on.'

/** What the store keeps of the open review: the target and the switch. */
function remembered(current: Review): Remembered {
  return { target: current.target, baseRef: current.baseRef, autoCommit: current.autoCommit }
}

/** The record of the repository the session is in, or nothing: a store that
 * cannot be read must not keep /diff-explore from opening. */
async function lastReview($: EngineInterface): Promise<Remembered | undefined> {
  try {
    return recentFor(recentReviews(await $.store.get(RECENT_KEY)), await $.session.cwd())
  } catch (err) {
    $.ui.log(`diff-explorer: could not read the store: ${messageOf(err)}`)

    return undefined
  }
}

async function rememberReview($: EngineInterface, current: Review, dir: string): Promise<void> {
  try {
    const recent = recentReviews(await $.store.get(RECENT_KEY))
    await $.store.set(RECENT_KEY, remember(recent, dir, remembered(current)))
  } catch (err) {
    $.ui.log(`diff-explorer: could not remember ${current.label}: ${messageOf(err)}`)
  }
}

function toInfo(info: WorkspaceInfo): ReviewInfo {
  return {
    key: info.key,
    kind: info.kind,
    dir: info.dir,
    baseRef: info.baseRef,
    baseSha: info.baseSha,
    headSha: info.headSha,
    title: info.pr?.title ?? null,
    headRefName: info.pr?.headRefName ?? null,
    baseRefName: info.pr?.baseRefName ?? null,
    url: info.pr?.url ?? null,
  }
}

function toWorkspaceInfo(info: ReviewInfo): WorkspaceInfo {
  return {
    key: info.key,
    kind: info.kind,
    dir: info.dir,
    baseRef: info.baseRef,
    baseSha: info.baseSha,
    headSha: info.headSha,
  }
}

/** The Workspace of a review already open, resumed from what the state keeps
 * of it, for a refresh, a revert or a whole file. */
async function openedWorkspace($: EngineInterface, info: ReviewInfo): Promise<Workspace> {
  return createWorkspace(engineRunner($), await $.session.cwd(), toWorkspaceInfo(info))
}

/** What the review note says of the review in the pane; null while none has
 * opened. A review whose refresh failed keeps its note: the pane still shows
 * it and its switch, so Claude is still told whether it may commit. */
function summaryOf(current: Review | null): ReviewSummary | null {
  if (current === null || current.info === null || current.files === null) return null
  const info = current.info

  return {
    label: current.label,
    title: info.title,
    head: info.headRefName ?? info.headSha.slice(0, 7),
    base: info.baseRefName ?? info.baseRef,
    baseSha: info.baseSha,
    url: info.url,
    files: current.files.map(f => ({ path: f.path, status: f.status })),
    autoCommit: current.autoCommit,
  }
}

/** Opens or retitles the pane. The rows are for the inline seat above the
 * prompt; the dock takes its own width from `columns`. */
function openPane($: EngineInterface, config: Config): Promise<unknown> {
  return $.ui.open({
    id: PANE,
    title: 'diff',
    columns: PANE_COLUMNS,
    ...(config.inlineRows === null ? {} : { rows: config.inlineRows }),
  })
}

/** Says why a Workspace call failed, in a toast with the hint, and logs the tool's own words. */
function reportFailure($: EngineInterface, what: string, err: unknown): string {
  const explained = explainError(err)
  $.ui.toast(`${what}: ${explained}`, { timeoutMs: 8000 })
  const detail = err instanceof Error && 'detail' in err && typeof err.detail === 'string' ? err.detail : ''
  if (detail !== '') $.ui.log(`diff-explorer: ${what}: ${detail}`)

  return explained
}

/** The Diff of the open review, or null while none is open or loaded. */
async function openDiff($: EngineInterface): Promise<Diff | null> {
  return cachedDiff((await read($, review))?.info?.key)
}

/** The review note this conversation still holds, or null when it holds none.
 * It holds none when no note went out, when a /clear began another session
 * id, or when the row the note went out with was rewound or folded into a
 * compaction's summary: reading on from that row is then refused. The mod
 * learns of a compaction this way, by asking, because an organization's
 * security plugin can send the compaction event past a person's plugins. */
async function heldNote($: EngineInterface): Promise<string | null> {
  const last = await read($, told)
  if (last === null || last.session !== (await $.session.id())) return null
  if (last.newestRow === null) return last.note
  const after = await $.session.messages({ after: last.newestRow })

  return Array.isArray(after) ? last.note : null
}

/** The newest row of the conversation, which the note that just went out is
 * filed under; null when the session gave none. A prompt that waits behind a
 * running turn has no row yet, so the note is filed under the row before it.
 * A compaction that drops that row may not have dropped the note, and the
 * note goes again: once too often rather than never. */
async function newestRow($: EngineInterface): Promise<string | null> {
  const rows = await $.session.messages({ last: 1 })
  const row = Array.isArray(rows) ? rows[rows.length - 1] : undefined

  return row !== undefined && 'uuid' in row && typeof row.uuid === 'string' ? row.uuid : null
}

/** The ids of the refs whose lines the open Diff no longer holds as captured. */
async function staleIds($: EngineInterface, refs: CodeRef[]): Promise<Set<string>> {
  const diff = await openDiff($)

  return diff === null ? new Set() : new Set(markStale(refs, diff))
}

/** Puts a ref in the Basket and says whether it was new there. */
async function addRef($: EngineInterface, ref: CodeRef): Promise<Outcome> {
  let outcome: Outcome = 'present'
  await update($, basket, b => {
    const next = basketReducer(b, { type: 'add', ref })
    outcome = next === b ? 'present' : 'added'

    return next
  })

  return outcome
}

/** A press in the pane that captured something: adds it and says so in a toast. */
async function addCaptured($: EngineInterface, ref: CodeRef | undefined): Promise<void> {
  if (ref === undefined) return
  const outcome = await addRef($, ref)
  const label = ref.whole === true ? `${refLabel(ref)}, the whole file,` : refLabel(ref)
  $.ui.toast(outcome === 'added' ? `Added ${label} to the refs` : `${label} is already in the refs`)
}

/** `+file`: every line of the file as it stands, changed or not. A file too
 * large to fetch whole falls back to its changed hunks, and the toast says so. */
async function addWholeFile($: EngineInterface, file: DiffFile): Promise<void> {
  const info = (await read($, review))?.info ?? null
  if (info === null) return
  const ws = await openedWorkspace($, info)
  const whole = await ws.wholeFile(file)
  if (whole === null) {
    $.ui.toast(`${file.path} is too large to add whole; adding its changed hunks`)
    await addCaptured($, captureFile(file))

    return
  }
  await addCaptured($, captureFile(whole, { whole: true }))
}

/** The gutter gesture (core/diff/selection.ts): the anchor moves, or the
 * completed range of rows, one row when it was pressed twice, becomes a ref. */
async function gutterPressed($: EngineInterface, row: HunkRow): Promise<void> {
  const press = gutterPress(await read($, anchor), row)
  await update($, anchor, () => (press.kind === 'anchor' ? press.anchor : null))
  if (press.kind !== 'range') return
  const file = diffCache.current?.diff.files.find(f => f.path === press.file)
  if (file !== undefined) await addCaptured($, captureRows(file, press.hunk, press.from, press.to))
}

/** Scrolls the pane to where a ref's lines are now: its hunk, or the file
 * header when the file is folded or the line is gone. */
async function showRef($: EngineInterface, ref: CodeRef): Promise<void> {
  const diff = await openDiff($)
  const at = diff === null ? undefined : hunkOfRef(diff, ref)
  if (at === undefined) {
    $.ui.toast(`${refLabel(ref)} is not in the diff any more`)

    return
  }
  const current = await read($, review)
  const folded = current?.files?.find(f => f.id === at.file.id)?.folded === true
  const key = at.hunk === null || folded ? fileKey(at.file.id) : hunkKey(at.file.id, at.hunk)
  // The terminal pane scrolls itself: its window starts where the part
  // shows at its top, a hunk under its file's pinned header.
  const window = paneWindow.current
  if (window !== null) {
    const row = topFor(window.layout, key)
    if (row !== undefined) await update($, top, () => Math.min(row, window.maxTop))

    return
  }
  const scrolled = await $.ui.scroll({ in: PANE, to: { key }, block: 'start' }).catch(err => ({ deny: messageOf(err) }))
  if (scrolled.deny !== undefined) $.ui.log(`diff-explorer: could not scroll to ${key}: ${scrolled.deny}`)
}

function bandActions($: EngineInterface): BandActions {
  const log = (what: string) => (err: unknown) => $.ui.log(`diff-explorer: ${what} failed: ${messageOf(err)}`)

  return {
    show: ref => void showRef($, ref).catch(log('chip')),
    remove: id => void update($, basket, b => basketReducer(b, { type: 'remove', id })).catch(log('[x]')),
    clear: () => void update($, basket, () => []).catch(log('[clear]')),
  }
}

function paneActions($: EngineInterface): PaneActions {
  const log = (what: string) => (err: unknown) => $.ui.log(`diff-explorer: ${what} failed: ${messageOf(err)}`)

  return {
    toggleFold: (id, at) => {
      void update($, review, r =>
        r === null || r.files === null
          ? r
          : { ...r, files: r.files.map(f => (f.id === id ? { ...f, folded: !f.folded } : f)) },
      ).catch(log('fold'))
      if (at !== undefined) void update($, top, () => at).catch(log('fold'))
    },
    pressGutter: row => void gutterPressed($, row).catch(log('gutter press')),
    toggleAutoCommit: () => void toggleAutoCommit($).catch(log('auto-commit switch')),
    toggleView: () => void toggleView($).catch(log('view switch')),
    addHunk: (file: DiffFile, index: number) => void addCaptured($, captureHunk(file, index)).catch(log('+hunk')),
    addFile: (file: DiffFile) => void addWholeFile($, file).catch(log('+file')),
    pick: (key: string | null) => void update($, picking, () => key).catch(log('pick lines')),
    refPath: (file: DiffFile) => void refPath($, file).catch(log('ref path')),
    foldAll: (folded: boolean) =>
      void update($, review, r => (r === null || r.files === null ? r : { ...r, files: r.files.map(f => ({ ...f, folded })) })).catch(
        log(folded ? 'fold all' : 'unfold all'),
      ),
  }
}

/** A press on a file's path: adds the file's changed lines to the refs
 * above the prompt as one chip, as a hunk or a line range is added, and says
 * so in a toast: `Added client.ts:40-83 to the refs`. `+file` is the one that
 * adds the whole file, unchanged lines too. A file with no lines to quote (a
 * binary one) says that instead. */
async function refPath($: EngineInterface, file: DiffFile): Promise<void> {
  const ref = captureFile(file)
  if (ref === undefined) {
    $.ui.toast(`${file.path} has no lines to quote`)
    return
  }
  await addCaptured($, ref)
}

/** Flips the Auto-commit Switch and remembers it for the repository. */
async function toggleAutoCommit($: EngineInterface): Promise<void> {
  const current = await read($, review)
  if (current === null) return
  const autoCommit = !current.autoCommit
  await update($, review, r => (r === null ? r : { ...r, autoCommit }))
  if (current.info !== null) await rememberReview($, { ...current, autoCommit }, current.info.dir)
}

/** Flips the pane between unified and side by side and remembers it for
 * every later session. A store that cannot be written only loses the memory. */
async function toggleView($: EngineInterface): Promise<void> {
  const next: DiffView = (await read($, view)) === 'side-by-side' ? 'unified' : 'side-by-side'
  await update($, view, () => next)
  try {
    await $.store.set(VIEW_KEY, next)
  } catch (err) {
    $.ui.log(`diff-explorer: could not remember the view: ${messageOf(err)}`)
  }
}

/** The view the store remembers, else unified. Up to 0.2.24 the store said
 * 'split' for side by side, so that still reads as side by side. */
async function storedView($: EngineInterface): Promise<DiffView> {
  try {
    const stored = await $.store.get(VIEW_KEY)

    return stored === 'side-by-side' || stored === 'split' ? 'side-by-side' : 'unified'
  } catch {
    return 'unified'
  }
}

/** Opens the target the state names and fills in the Diff; the pane redraws as the state changes. */
async function openCurrent($: EngineInterface, current: Review, config: Config): Promise<string> {
  const sameOpen = (r: Review | null): boolean => r !== null && r.openedAt === current.openedAt
  $.ui.status(`diff-explorer: opening ${current.label}`)
  try {
    const ws = createWorkspace(reportingRunner($, current.label), await $.session.cwd())
    // A typed base ref wins, then the configured one for the person's own
    // tree or branch; a pull request knows its base branch.
    const baseRef = current.baseRef ?? (current.target.kind === 'pr' ? null : config.baseRef)
    const info = await ws.open(current.target, baseRef === null ? {} : { baseRef })
    const diff = await ws.diff()
    diffCache.current = { key: info.key, diff }
    const opened: Review = {
      ...current,
      phase: 'open',
      info: toInfo(info),
      files: summariseFiles(diff, null, config.foldLines),
      additions: diff.additions,
      deletions: diff.deletions,
      error: null,
    }
    await update($, review, r => (sameOpen(r) ? opened : r))
    await rememberReview($, opened, info.dir)
    const base = info.pr?.baseRefName ?? info.baseRef

    return `Opened ${current.label}: ${plural(diff.files.length, 'file')}, +${diff.additions} −${diff.deletions} against ${base}.`
  } catch (err) {
    const failed: Review = { ...current, phase: 'failed', error: explainError(err) }
    await update($, review, r => (sameOpen(r) ? failed : r))

    return `Could not open ${current.label}: ${failed.error}`
  } finally {
    $.ui.status(undefined)
  }
}

/** Recomputes the Diff of an already open target, after a reload, an Edit or
 * a revert. The gutter anchor goes too: its row may have moved. A failure is
 * toasted: no command answers in the transcript for these. */
async function refresh($: EngineInterface, config: Config): Promise<void> {
  const current = await read($, review)
  if (current === null || current.info === null) return
  try {
    const ws = await openedWorkspace($, current.info)
    const diff = await ws.diff()
    // Most Bash calls change nothing: keep the anchor and skip the redraw.
    const cached = diffCache.current
    const unchanged =
      current.phase === 'open' &&
      cached !== null &&
      cached.key === current.info.key &&
      JSON.stringify(cached.diff) === JSON.stringify(diff)
    if (unchanged) return
    await update($, anchor, () => null)
    diffCache.current = { key: current.info.key, diff }
    const refreshed = (r: Review): Review => ({
      ...r,
      phase: 'open',
      files: summariseFiles(diff, r.files, config.foldLines),
      additions: diff.additions,
      deletions: diff.deletions,
      error: null,
    })
    await update($, review, r => (r !== null && r.info !== null ? refreshed(r) : r))
  } catch (err) {
    const message = reportFailure($, 'Could not refresh the diff', err)
    const failed = (r: Review): Review => ({ ...r, phase: 'failed', error: message })
    await update($, review, r => (r !== null ? failed(r) : r))
  }
}

/** The slash commands, registered at every session start. */
async function registerCommands($: EngineInterface): Promise<void> {
  await $.command.register({
    name: 'diff-explore',
    description: 'Open a pull request or branch diff in a pane beside the chat',
    argumentHint: '<number | url | owner/repo#n | branch | .> [base ref]',
  })
  await $.command.register({
    name: 'diff-add',
    description: 'Add the lines selected in the diff pane to the refs for the next prompt',
  })
  await $.command.register({
    name: 'diff-ref',
    description: 'Add a typed line range of the diff to the refs for the next prompt',
    argumentHint: 'path:from-to [old]',
  })
  await $.command.register({
    name: 'diff-refs',
    description: 'List the refs waiting for the next prompt, or clear them',
    argumentHint: '[clear]',
  })
  await $.command.register({
    name: 'diff-revert',
    description: 'Restore a file Claude edited to its committed version, after a confirmation',
    argumentHint: '<path>',
  })
}

/** Puts `next` in the pane, or no review, and drops what belonged to the one
 * before: the cached Diff, the Basket and the gutter anchor. */
async function replaceReview($: EngineInterface, next: Review | null): Promise<void> {
  diffCache.current = null
  await update($, review, () => next)
  await update($, basket, () => [])
  await update($, anchor, () => null)
}

/** A session's start: the commands, the remembered view, and a review kept
 * from before a reload, which comes back unless the session now runs outside
 * its checkout. This build raises no event for a directory change, so the
 * start is where it shows. */
async function startSession($: EngineInterface, cwd: string, config: Config): Promise<void> {
  await registerCommands($)
  const remembered = await storedView($)
  await update($, view, () => remembered)
  const current = await read($, review)
  if (current !== null && current.info !== null && !isInside(cwd, current.info.dir)) {
    await replaceReview($, null)
  } else if (current !== null) {
    void openPane($, config)
    void refresh($, config)
  }
}

/** /diff-explore: opens what its arguments name (core/workspace/recent.ts),
 * in a pane with a fresh Basket and its window at the top, and says how it
 * went. */
async function explore($: EngineInterface, args: string, config: Config): Promise<string> {
  const last = await lastReview($)
  const asked = exploreRequest(args, last)
  if ('refused' in asked) return asked.refused === 'nothing-to-reopen' ? `Nothing to reopen here. ${EXPLORE_USAGE}` : EXPLORE_USAGE
  const opening: Review = {
    target: asked.target,
    baseRef: asked.baseRef,
    autoCommit: autoCommitFor(last, asked.target),
    label: describeTarget(asked.target),
    openedAt: await $.clock.now(),
    phase: 'opening',
    info: null,
    files: null,
    additions: 0,
    deletions: 0,
    error: null,
  }
  await replaceReview($, opening)
  await update($, top, () => 0)
  await openPane($, config)

  return openCurrent($, opening, config)
}

/** A prompt as it enters. The refs ride along as code_ref blocks after the
 * prompt's own words and a lead-in saying they are what the request is about,
 * the Basket's first and then those typed as #path:from-to tokens, and the
 * Basket empties once the prompt has entered. The review note
 * (core/prompt/reviewNote.ts) rides beside the prompt as context the person
 * never sees, whenever the conversation lacks the current one. A slash
 * command's line and a hidden prompt take neither, so they pass untouched. */
async function submitPrompt(
  $: EngineInterface,
  e: Args<'prompt.submit'>,
  next: Next<'prompt.submit'>,
): Promise<EventResult<'prompt.submit'>> {
  if (e.command !== undefined || e.isMeta === true) return next(e)
  const diff = await openDiff($)
  const typed = diff === null ? { refs: [], errors: [] } : refsInText(diff, e.text)
  for (const error of typed.errors) $.ui.toast(error)
  const refs = typed.refs.reduce((all, ref) => basketReducer(all, { type: 'add', ref }), await read($, basket))
  const note = nextNote(summaryOf(await read($, review)), await heldNote($))
  if (refs.length === 0 && note.send === null) return next(e)
  const text = refs.length === 0 ? e.text : promptWithRefs(e.text, refs, await staleIds($, refs))
  const result = await next(note.send === null ? { ...e, text } : { ...e, text, context: [...(e.context ?? []), note.send] })
  if (result.drop === undefined) {
    if (refs.length > 0) await update($, basket, () => [])
    if (note.send !== null) {
      const sent = note.told === null ? null : { session: await $.session.id(), note: note.told, newestRow: await newestRow($) }
      await update($, told, () => sent)
    }
  }

  return result
}

export const register: Register = (on, options) => {
  const config = readConfig(options)

  on('session.start', async ($, e, next) => {
    await startSession($, e.cwd, config)

    return next(e)
  })

  on('command.run', { command: 'diff-explore' }, async ($, e) => ({ text: await explore($, e.args, config) }))

  on('command.run', { command: 'diff-add' }, async $ => ({
    text: await runAdd($, await openDiff($), ref => addRef($, ref)),
  }))

  on('command.run', { command: 'diff-ref' }, async ($, e) => ({
    text: await runRef(e.args, await openDiff($), ref => addRef($, ref)),
  }))

  on('command.run', { command: 'diff-refs' }, async ($, e) => ({
    text: await runRefs(e.args, await read($, basket), () => update($, basket, () => []).then(() => undefined)),
  }))

  on('command.run', { command: 'diff-revert' }, async ($, e) => {
    const current = await read($, review)
    const info = current?.info ?? null

    return {
      text: await runRevert(e.args, current?.files ?? null, {
        confirm: path =>
          $.ui
            .ask(`Revert ${path}? Its uncommitted changes are lost; a file not yet committed is deleted.`, ['Revert', 'Keep'])
            .then(
              answer => answer === 'Revert',
              () => false,
            ),
        revert: async path => {
          if (info === null) throw new Error('nothing is open')
          await (await openedWorkspace($, info)).revert(path)
          await refresh($, config)
        },
      }),
    }
  })

  // With the switch off, a git commit Claude runs is refused and the model
  // reads why. It holds in every phase, opening and failed too, because the
  // pane shows the switch in every phase. The handler keeps the refusal when
  // the hook itself fails.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (isGitCommit(e.command)) {
      const current = await read($, review)
      if (current !== null && !current.autoCommit) return { deny: COMMITS_OFF }
    }

    return next(e)
  }).catch(($, e, next) => (next.called ? next(e) : { deny: COMMITS_OFF }))

  // A Bash command can change the checkout in ways no Edit does: `rm`,
  // `git rm`, `mv`, a formatter. Claude deletes files this way, so after
  // every Bash call that ran, the Diff is recomputed; refresh leaves the
  // pane alone when nothing changed.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    try {
      const current = await read($, review)
      if (current?.info !== null && current?.info !== undefined && result.deny === undefined) await refresh($, config)
    } catch (err) {
      $.ui.log(`diff-explorer: refresh after Bash failed: ${messageOf(err)}`)
    }

    return result
  })

  // After Claude edits a file of the checkout the Diff is recomputed: the
  // file gets its dirty mark in the pane and a ref whose lines changed its
  // stale mark. A denied or failed call changed nothing, and a file outside
  // the checkout cannot change the Diff.
  on('tool.call', { tool: ['Edit', 'Write', 'NotebookEdit'] }, async ($, e, next) => {
    const result = await next(e)
    try {
      const current = await read($, review)
      const path = e.tool === 'NotebookEdit' ? e.notebook_path : e.file_path
      if (
        current?.info !== null &&
        current?.info !== undefined &&
        result.deny === undefined &&
        result.isError !== true &&
        isInside(path, current.info.dir)
      ) {
        await refresh($, config)
      }
    } catch (err) {
      $.ui.log(`diff-explorer: refresh after ${e.tool} failed: ${messageOf(err)}`)
    }

    return result
  })

  // A prompt takes the refs and the review note along (submitPrompt).
  on('prompt.submit', ($, e, next) => submitPrompt($, e, next))

  // The terminal draws in character rows, which pane.tsx counts; every other
  // surface draws in pixels, where paneRich.tsx gives each diff line a row.
  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const [current, mark, shown] = [await read($, review), await read($, anchor), await read($, view)]
    if (e.surface === 'terminal') return renderPane($, e, current, mark, paneActions($), shown, await read($, top))

    return renderRichPane($, e, current, mark, paneActions($), shown, await read($, picking))
  })

  // The terminal pane's tree is its head, a window the room's height and one
  // spare row (pane.tsx): a wheel tick or a scroll key moves the window over
  // the diff instead of the engine's, which stays put. A taller tree is
  // another surface's, which scrolls as the engine does.
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e, next) => {
    const window = paneWindow.current
    if (window === null || e.contentRows > e.bodyRows + 1) return next(e)
    const now = await read($, top)
    const moved = scrolledTop(now, e, window)
    if (moved !== now) await update($, top, () => moved)

    return {}
  })

  // Typeahead for a #path:from-to token: the diff's paths, then one file's hunks.
  on('prompt.autocomplete', { token: /^#/ }, async ($, e, next) => {
    const diff = await openDiff($)
    const below = await next(e)
    if (diff === null) return below

    return { suggestions: [...suggestRefs(diff, e.token).map(text => ({ text })), ...below.suggestions] }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const current = await read($, review)
    if (e.props.hasSurvey || current === null || current.phase !== 'open') {
      return next(e)
    }

    const refs = await read($, basket)

    return renderBand($, e, refs, await staleIds($, refs), bandActions($))
  })
}

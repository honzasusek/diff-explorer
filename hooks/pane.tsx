import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { DiffView, Review, ReviewFile } from '../types'
import type { DiffFile, DiffLine, Hunk, HunkRow, Side } from '../core/types.ts'
import type { Anchor } from '../core/diff/selection.ts'
import { layoutDiff } from '../core/diff/layout.ts'
import { cut, stickyFile, subHunk } from '../core/diff/window.ts'
import type { FileSlot, HunkSlot, RowMeasure } from '../core/diff/layout.ts'
import { renderHunk, renderHunkHeader } from '../core/diff/patchRenderer.ts'
import { sideBySideBlocks, sideDigits, sideNumber, sideSource } from '../core/diff/sideBySide.ts'
import type { SideBySideBlock } from '../core/diff/sideBySide.ts'
import { codeRowTexts, codeRows, markRows, wrapWords } from '../core/diff/wrap.ts'
import { carriedIn } from '../core/diff/highlight.ts'
import type { Carry } from '../core/diff/highlight.ts'
import { diffCache, paneWindow } from './state.ts'

// The diff pane. Top to bottom: a head line with the fold count, fold all
// and unfold all, and two switches, the side-by-side view and auto-commit
// (whether Claude may commit in this checkout), a status line, then every file's header and its hunks, each
// hunk a diff Code under a header, with a column of line-number buttons
// beside the Code: the gutter, where two presses pick a range. Side by side,
// a hunk is drawn as blocks (core/diff/sideBySide.ts), each side of a block its
// own Code with its own gutter.
//
// The pane scrolls the diff itself, so the head never moves. The tree is the
// head, then a window as tall as the room left under it, which shows the diff
// from row `top` (core/diff/layout.ts counts the rows). The engine's own
// window never moves: register.tsx answers each wheel tick or scroll key by
// moving `top`. With 30 body rows, a head of 3 and `top` 100, the window
// shows diff rows 100 to 126.
//
// Only what the window shows is drawn, so a drawing stays far under the
// engine's 100,000 characters. A hunk the window's top cuts through is drawn
// from the first line it shows, as a hunk of its own (subHunk), so the engine
// numbers its lines as before; a wrapped line cut through is pulled up by its
// rows above the window, which the window clips.
//
// Long text wraps and the row count stays exact. A code line is wrapped by
// the engine, and core/diff/wrap.ts counts its rows by the same rule, so
// each gutter button is as tall as its line. A header is broken into rows
// here, one Text per row, so nothing is left to guess.
//
// This file only draws. The state lives in register.tsx, which hands the
// Review and the gutter anchor in and takes the presses back through
// PaneActions.

export interface PaneActions {
  /** Hides or shows a file's hunks; with `top`, the window moves to that row
   * too, as when the pinned header folds its file. */
  toggleFold(fileId: string, top?: number): void
  /** A press on a line number: the first anchors, the second adds the range. */
  pressGutter(row: HunkRow): void
  addHunk(file: DiffFile, hunkIndex: number): void
  addFile(file: DiffFile): void
  /** The head row's switch: whether Claude may commit in this checkout. */
  toggleCommits(): void
  /** The head row's other switch: unified or side by side. */
  toggleView(): void
  /** The desktop pane's pick mode: draw this hunk (`src-a-ts:2`) a line per row, or none. */
  pick(key: string | null): void
  /** A press on the path in a file's header: adds the file's changed lines
   * to the refs above the prompt. */
  refPath(file: DiffFile): void
  /** The head's `fold all` (true) and `unfold all` (false): every file at once. */
  foldAll(folded: boolean): void
}

/** Lines a hunk's slice may run on under the window to reach a line number
 * as wide as the hunk's widest: at about 50 characters a line, 500 lines
 * keep a drawing far under the engine's 100,000 characters. */
const WIDE_REACH = 500

/** Cells the head's text keeps beside its buttons before they move under it. */
const HEAD_ROOM = 20

/** Cells between two of the head's items: a space, the `|` divider, a space. */
const DIVIDER = 3

/** The head's buttons, packed into rows of `width` cells with a divider
 * between two on a row: at 30 cells, `['fold all', 'unfold all',
 * 'side-by-side: off']` packs as `[['fold all', 'unfold all'],
 * ['side-by-side: off']]`. A label wider than a row gets a row of its own. */
export function packItems<T extends { label: string }>(items: readonly T[], width: number): T[][] {
  const rows: T[][] = []
  let used = 0
  for (const item of items) {
    const row = rows[rows.length - 1]
    if (row !== undefined && used + DIVIDER + item.label.length <= width) {
      row.push(item)
      used += DIVIDER + item.label.length
    } else {
      rows.push([item])
      used = item.label.length
    }
  }

  return rows
}

/** What fold all and unfold all would change: a button that would change
 * nothing is drawn dim. */
export function foldState(folded: number, foldable: number): { canFold: boolean; canUnfold: boolean } {
  return { canFold: folded < foldable, canUnfold: folded > 0 }
}

const BADGES: Record<ReviewFile['status'], string> = {
  added: 'A',
  deleted: 'D',
  modified: 'M',
  renamed: 'R',
  copied: 'C',
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function counts(f: { binary: boolean; additions: number; deletions: number }): string {
  return f.binary ? 'binary' : `+${f.additions} −${f.deletions}`
}

export function fileHeader(f: DiffFile): string {
  const from = f.oldPath !== null && f.oldPath !== f.path ? ` ← ${f.oldPath}` : ''
  const note = f.truncated === true ? ' · too large to draw' : ''

  return `${BADGES[f.status]} ${f.path}${from}  ${counts(f)}${note}${f.dirty === true ? ' ●' : ''}`
}

/** The colors of the head and of each file header, drawn as bands across
 * the pane so they stand out from the diff under them. The fill is the
 * theme's text color and the words its inverse: black on white in a dark
 * theme, white on black in a light one. Buttons and the fold count are
 * `subtle`, a gray that reads well on either fill. A head button that would
 * change nothing, and the `|` dividers, are `inactive`, a gray closer to the
 * fill, so they recede. */
const BAND = { fill: 'text', words: 'inverseText', buttons: 'subtle', faint: 'inactive' } as const

/** Where the path sits in `fileHeader(f)`, which the pane makes pressable:
 * for `M src/a.ts  +2 -1`, from 2 to 10. The header opens with the
 * one-letter badge and a space, then the path. */
export function pathAt(f: DiffFile): { start: number; end: number } {
  return { start: 2, end: 2 + f.path.length }
}

/** The head's text: the target, then its head and base, as
 * `#412 . fix-retry -> main`, where the pane draws a middle dot for the `.`
 * and an arrow for the `->`. */
export function headLine(current: Review): string {
  const info = current.info

  return info === null
    ? current.label
    : `${current.label} · ${info.headRefName ?? info.headSha.slice(0, 7)} → ${info.baseRefName ?? info.baseRef}`
}

export function statusLine(current: Review): string {
  if (current.phase === 'opening') return 'Opening…'
  if (current.phase === 'failed') return `Error: ${current.error ?? 'unknown'}`
  const summary = `${plural((current.files ?? []).length, 'file')} · +${current.additions} −${current.deletions}`
  const title = current.info?.title

  return title ? `${title} · ${summary}` : summary
}

/** The number a gutter row shows: the old one on a deleted line, else the new one. */
function rowNumber(line: DiffLine): number | null {
  return line.type === 'del' ? line.oldNo : line.newNo
}

const DIGITS = new WeakMap<Hunk, number>()

/** Digits of the hunk's widest line number: the width of both its gutters,
 * the pane's buttons and the engine's own numbers in the Code. */
function hunkDigits(hunk: Hunk): number {
  let digits = DIGITS.get(hunk)
  if (digits === undefined) {
    digits = Math.max(1, ...hunk.lines.map(line => String(rowNumber(line) ?? '').length))
    DIGITS.set(hunk, digits)
  }

  return digits
}

/** Cells a plain Button and the gap before it take: its label, one more. */
function beside(...labels: string[]): number {
  return labels.reduce((cells, label) => cells + label.length + 1, 0)
}

export const foldLabel = (folded: boolean) => (folded ? 'unfold' : 'fold')

/** The cells left for a file header's text beside its buttons. */
function fileHeaderRoom(file: DiffFile, folded: boolean, columns: number): number {
  return file.hunks.length > 0 ? columns - beside('+file', foldLabel(folded)) : columns
}

const LINE_ROWS = new WeakMap<Hunk, { columns: number; rows: number[] }>()

/** Rows of each line of a hunk at `columns` cells. The Diff's hunks stay the
 * same objects from draw to draw, so the count is kept per hunk until the
 * width changes: a scroll redraws without counting 13,000 lines again. */
function lineRows(hunk: Hunk, columns: number): number[] {
  const kept = LINE_ROWS.get(hunk)
  if (kept !== undefined && kept.columns === columns) return kept.rows
  // The pane's gutter is digits + 1 wide; the engine's own prefix in the
  // Code is digits + 3 (research note, "Wrapping in the pane").
  const digits = hunkDigits(hunk)
  const rows = hunk.lines.map(line => codeRows(line.content, columns - (digits + 1) - (digits + 3)))
  LINE_ROWS.set(hunk, { columns, rows })

  return rows
}

/** Cells of each side in the side-by-side view: half the room, less the
 * one cell between the sides. Both sides get the same width, so a context
 * line wraps alike on both. */
function sideWidth(columns: number): number {
  return Math.floor((columns - 1) / 2)
}

/** One side of a block as drawn: the Code's source and each line's rows. */
interface DrawnSide {
  indexes: number[]
  source: string
  /** Cells of the gutter's number. The engine pads its own numbers to the
   * block's widest, so a block of 9s beside a block of 10s would start its
   * code a cell further left; the gutter takes up that cell instead. */
  labelDigits: number
  lineRows: number[]
  rows: number
}

interface DrawnBlock {
  block: SideBySideBlock
  old: DrawnSide
  new: DrawnSide
}

interface SideBySideHunk {
  pieces: DrawnBlock[]
  /** Each side's widest number in the whole hunk. */
  digits: { old: number; new: number }
}

const SIDE_BY_SIDE = new WeakMap<Hunk, { columns: number; drawn: SideBySideHunk }>()

/** The hunk side by side at `columns` cells, kept per hunk like lineRows. A
 * side's code room is its width less its gutter (label + 1) and the engine's
 * prefix in its Code (that block's digits + 3): with the label padded as
 * DrawnSide says, 2 * digits + 4 on every block. */
function sideBySideAt(hunk: Hunk, columns: number): SideBySideHunk {
  const kept = SIDE_BY_SIDE.get(hunk)
  if (kept !== undefined && kept.columns === columns) return kept.drawn
  const blocks = sideBySideBlocks(hunk)
  const all = (side: Side) => blocks.flatMap(block => block[side])
  // Each side's widest number in the whole hunk.
  const digits = { old: sideDigits(hunk, all('old'), 'old'), new: sideDigits(hunk, all('new'), 'new') }
  const width = sideWidth(columns)
  const side = (indexes: number[], which: Side): DrawnSide => {
    const labelDigits = 2 * digits[which] - sideDigits(hunk, indexes, which)
    const room = width - 2 * digits[which] - 4
    const lineRows = indexes.map(i => codeRows(hunk.lines[i]?.content ?? '', room))
    const rows = lineRows.reduce((a, n) => a + n, 0)

    return { indexes, source: sideSource(hunk, indexes, which), labelDigits, lineRows, rows }
  }
  const pieces = blocks.map(block => ({ block, old: side(block.old, 'old'), new: side(block.new, 'new') }))
  const drawn = { pieces, digits }
  SIDE_BY_SIDE.set(hunk, { columns, drawn })

  return drawn
}

const CARRIED = new WeakMap<Hunk, ReturnType<typeof carriedIn>>()

/** What each line of a hunk carries in from the lines above it (a block
 * comment or a template string), kept per hunk like lineRows. */
function carriedOf(hunk: Hunk, path: string): ReturnType<typeof carriedIn> {
  let carried = CARRIED.get(hunk)
  if (carried === undefined) {
    carried = carriedIn(hunk.lines, path)
    CARRIED.set(hunk, carried)
  }

  return carried
}

/** A one-line hunk numbered 1 of each kind of line, as the engine reads it;
 * its prefix (a space, the number, a space, the marker) is 4 cells. */
const ONE_LINE = { add: '@@ -0,0 +1,1 @@\n+', del: '@@ -1,1 +0,0 @@\n-', context: '@@ -1,1 +1,1 @@\n ' } as const
const ONE_LINE_PREFIX = 4

/** The rows each part takes at `columns` cells, by the rules the drawing follows. */
function measureAt(columns: number, view: DiffView): RowMeasure {
  return {
    fileHeader: (file, folded) => wrapWords(fileHeader(file), fileHeaderRoom(file, folded, columns)).length,
    hunkHeader: (_, hunk) => wrapWords(renderHunkHeader(hunk), columns - beside('+hunk')).length,
    body: hunk =>
      view === 'side-by-side'
        ? sideBySideAt(hunk, columns).pieces.map(piece => Math.max(piece.old.rows, piece.new.rows))
        : lineRows(hunk, columns),
  }
}

/** The gutter label, one row: a mark on the anchored row, then the number
 * right-aligned to the widest. `>42` and ` 41`, where the pane draws a small
 * triangle for the `>`. */
function gutterLabel(number: number | null, digits: number, anchored: boolean): string {
  return `${anchored ? '▸' : ' '}${String(number ?? '').padStart(digits)}`
}

export function renderPane(
  $: EngineInterface,
  e: RenderInput<'Pane'>,
  current: Review | null,
  anchor: Anchor,
  actions: PaneActions,
  view: DiffView = 'unified',
  top = 0,
) {
  const { Box, Text, Button, Code } = $.ui.resolve(e)

  if (current === null) {
    paneWindow.current = null

    return (
      <Box flexDirection="column">
        <Text dimColor>Nothing open. Run /diff-explore {'<pr number>'}.</Text>
      </Box>
    )
  }

  const info = current.info
  const files = current.files ?? []
  const columns = e.props.bodyColumns
  const head = headLine(current)
  const switchLabel = `auto-commit: ${current.commits ? 'on' : 'off'}`
  const viewLabel = `side-by-side: ${view === 'side-by-side' ? 'on' : 'off'}`
  const cached = diffCache.current
  const diff = info !== null && cached !== null && cached.key === info.key ? cached.diff : null
  const folded = new Set(files.filter(f => f.folded).map(f => f.id))
  // Of the files that have hunks to fold, how many are folded: `1/3 folded`.
  // Empty until the diff has loaded.
  const foldable = diff === null ? [] : diff.files.filter(file => file.hunks.length > 0)
  const foldedNow = foldable.filter(file => folded.has(file.id)).length
  const foldedCount = diff === null ? '' : `${foldedNow}/${foldable.length} folded`
  // The head reads `working tree . a1b2c3d -> main | 1/3 folded | fold all |
  // unfold all | side-by-side: off | auto-commit: on` (a middle dot and an
  // arrow in the pane), a divider between two items. The buttons sit on the head's row while its text keeps HEAD_ROOM
  // cells; in a narrower pane they move under it, packed into as many rows
  // as they need. The fold count stays beside the head either way. The fold
  // buttons wait for the diff, which says what there is to fold. The head's
  // rows are a band (BAND); the status line under them is not, so the head
  // and the first file's band stay apart.
  const { canFold, canUnfold } = foldState(foldedNow, foldable.length)
  const buttons = [
    ...(foldable.length > 0
      ? [
          { key: 'fold-all', label: 'fold all', dim: !canFold, press: () => actions.foldAll(true) },
          { key: 'unfold-all', label: 'unfold all', dim: !canUnfold, press: () => actions.foldAll(false) },
        ]
      : []),
    { key: 'view', label: viewLabel, dim: false, press: () => actions.toggleView() },
    { key: 'commits', label: switchLabel, dim: false, press: () => actions.toggleCommits() },
  ]
  const countCells = foldedCount === '' ? 0 : DIVIDER + foldedCount.length
  const buttonCells = buttons.reduce((cells, button) => cells + DIVIDER + button.label.length, 0)
  const buttonsBeside = columns - countCells - buttonCells >= HEAD_ROOM
  const buttonRows = buttonsBeside ? [] : packItems(buttons, columns)
  const headRows = wrapWords(head, columns - countCells - (buttonsBeside ? buttonCells : 0))
  const statusRows = wrapWords(statusLine(current), columns)

  const sections = []
  const loading = current.phase === 'open' && diff === null
  // The diff's room under the head, at least a row, and the window over it:
  // `offset` is `top` kept inside the diff, `shown` the rows the window takes,
  // fewer than the room when the whole diff fits.
  const windowRows = Math.max(1, e.props.scroll.bodyRows - headRows.length - buttonRows.length - statusRows.length - (loading ? 1 : 0))
  let offset = 0
  let shown = 0
  // One blank row under the window while the diff is longer than it, so the
  // engine has a row to scroll and raises the arrow keys and Home and End
  // (register.tsx); the engine's window never moves, so it stays out of sight.
  let spare = false
  // The header of the file the window's top is in, once it has scrolled
  // above the window: drawn under the status line, the window under it.
  let pinnedHeader: RenderElement | null = null
  let pinnedRows = 0
  paneWindow.current = null
  if (diff !== null) {
    const layout = layoutDiff(diff, folded, 0, measureAt(columns, view))
    const maxTop = Math.max(0, layout.rows - windowRows)
    offset = Math.min(Math.max(0, top), maxTop)
    shown = Math.min(windowRows, layout.rows)
    spare = layout.rows > windowRows
    // The pinned header covers the window's first rows (core/diff/window.ts),
    // so the window draws the tree from `from`, under it. It is pinned only
    // with a row of the window left under it.
    const pinned = stickyFile(layout, offset)
    pinnedRows = pinned !== null && pinned.headerRows < windowRows ? pinned.headerRows : 0
    const from = offset + pinnedRows
    paneWindow.current = { layout, windowRows: windowRows - pinnedRows, maxTop }
    // Only what the window shows is drawn, each part cut at the window's top.
    // A wrapped line the top cuts through is pulled up by the rows above it,
    // at most the head's rows: the terminal drops a drawing pushed above the
    // screen's first row, and the head's rows are known to be on screen.
    const end = offset + windowRows
    const lift = headRows.length + buttonRows.length + statusRows.length

    /** A file's header from its row `firstRow` on, or null when none is
     * left; `fold` is its fold button's press. */
    function drawFileHeader(slot: FileSlot, firstRow: number, fold: () => void): RenderElement | null {
      const file = slot.file
      const isFolded = folded.has(file.id)
      // The header's rows, each split around the path, which is drawn in a
      // Button of its own (one per row a long path is cut over) that adds the
      // file's changed lines to the refs. The header is a band (BAND) only while
      // the file's hunks show under it; folded, or with nothing to show (a
      // binary file), it is plain bold words with dim buttons.
      const isBand = !isFolded && file.hunks.length > 0
      const words = isBand ? BAND.words : undefined
      const headerButton = (key: string, label: string, press: () => void) =>
        isBand ? (
          <Button key={key} plain label={label} onPress={press}>
            <Text color={BAND.buttons}>{label}</Text>
          </Button>
        ) : (
          <Button key={key} plain dimColor label={label} onPress={press} />
        )
      const header = fileHeader(file)
      const path = pathAt(file)
      const headerRows = markRows(wrapWords(header, fileHeaderRoom(file, isFolded, columns)), header, path.start, path.end).slice(firstRow)
      if (headerRows.length === 0) return null

      return (
        <Box key={`fh:${file.id}`} flexDirection="row" gap={1} backgroundColor={isBand ? BAND.fill : undefined}>
          <Box flexDirection="column" flexGrow={1} flexShrink={1}>
            {headerRows.map((pieces, i) => (
              <Box key={`fh:${file.id}:${firstRow + i}`} flexDirection="row">
                {pieces.map((piece, j) =>
                  piece.marked ? (
                    <Button key={`path:${file.id}:${firstRow + i}`} plain onPress={() => actions.refPath(file)}>
                      <Text bold color={words}>
                        {piece.text}
                      </Text>
                    </Button>
                  ) : (
                    <Text key={`fh:${file.id}:${firstRow + i}:${j}`} bold color={words}>
                      {piece.text}
                    </Text>
                  ),
                )}
              </Box>
            ))}
          </Box>
          {file.hunks.length > 0 && headerButton(`file+:${file.id}`, '+file', () => actions.addFile(file))}
          {file.hunks.length > 0 && headerButton(`fold:${file.id}`, foldLabel(isFolded), fold)}
        </Box>
      )
    }

    if (pinned !== null && pinnedRows > 0) {
      // Folding the file from its pinned header brings the window back to
      // that header, where the folded file now is.
      pinnedHeader = drawFileHeader(pinned, 0, () => actions.toggleFold(pinned.file.id, pinned.top))
    }
    for (const slot of layout.files) {
      if (slot.top + slot.rows <= from) continue
      if (slot.top >= end) break
      const file = slot.file
      const parts = []
      const header = drawFileHeader(slot, Math.max(0, from - slot.top), () => actions.toggleFold(file.id))
      if (header !== null) parts.push(header)
      for (const hunkSlot of slot.hunks) {
        if (hunkSlot.top + hunkSlot.rows <= from) continue
        if (hunkSlot.top >= end) break
        parts.push(drawHunk(file, hunkSlot, from - hunkSlot.top, end - hunkSlot.top))
      }
      // A section keeps its rows: the window clips what runs past its
      // bottom, where a shrinking section would squeeze the ones above.
      sections.push(
        <Box key={slot.key} flexDirection="column" flexShrink={0}>
          {parts}
        </Box>,
      )
    }

    /** The rows of lines that start inside a block comment or a template
     * string, drawn over the engine's own. The engine colours every line by
     * itself, so a doc comment's ` * The first call counts` comes out as code.
     * Each such row is drawn by the engine once more, as a one-line hunk with
     * the opener in front (`+/* * The first call counts`), and clipped to the
     * row's text: the comment's colour and the row's background stay the
     * engine's own, in any theme. Rows past where the comment closes are left
     * as they are. `left` is where the text starts in the Code (its prefix's
     * cells) and `room` the cells the text wraps in. */
    function carryRows(path: string, lines: { row: number; line: DiffLine; carry: Carry | null; top: number }[], left: number, room: number) {
      return lines.flatMap(({ row, line, carry, top }) => {
        if (carry === null) return []
        const hidden = ONE_LINE_PREFIX + carry.opener.length

        return codeRowTexts(line.content, room)
          .filter(piece => piece.start < carry.end)
          .map((piece, k) => (
            <Box key={`carry:${row}:${k}`} position="absolute" top={top + k} left={left} width={room} height={1} overflow="hidden">
              <Box position="absolute" top={0} left={-hidden} width={hidden + room + 1}>
                <Code format="diff" source={ONE_LINE[line.type] + carry.opener + piece.text} path={path} wrap="truncate-end" />
              </Box>
            </Box>
          ))
      })
    }

    /** One hunk's rows from `from` to `to`, counted from its header's first row. */
    function drawHunk(file: DiffFile, hunkSlot: HunkSlot, from: number, to: number) {
      const hunk = hunkSlot.hunk
      const header = renderHunkHeader(hunk)
      const headerRows = wrapWords(header, columns - beside('+hunk')).slice(Math.max(0, from))
      const anchoredRow = anchor !== null && anchor.file === file.path && anchor.hunk === hunkSlot.index ? anchor.row : -1
      const bodyTo = to - hunkSlot.headerRows
      const body = cut(hunkSlot.bodyRows, Math.max(0, from - hunkSlot.headerRows), bodyTo)
      const gutter = (key: string, row: number, rows: number, label: string) => (
        <Box key={`gutter:${key}`} height={rows}>
          <Button
            key={`line:${key}`}
            plain
            dimColor={row === anchoredRow ? undefined : true}
            label={label}
            onPress={() => actions.pressGutter({ file: file.path, hunk: hunkSlot.index, row })}
          />
        </Box>
      )
      // Rows clipped to `height`, the first `pulled` of them above its top.
      const clipped = (key: string, height: number, pulled: number, width: number, inner: RenderElement[]) => (
        <Box key={key} height={height} width={width} flexShrink={0} overflow="hidden">
          <Box position="absolute" top={-pulled} left={0} width={width} flexDirection="row">
            {inner}
          </Box>
        </Box>
      )
      const rowsOf = (from: number, end: number) => hunkSlot.bodyRows.slice(from, end).reduce((a, n) => a + n, 0)
      const carried = carriedOf(hunk, file.path)

      let drawnBody: RenderElement | RenderElement[] = []
      if (body.first < body.end && view === 'side-by-side') {
        const drawn = sideBySideAt(hunk, columns)
        drawnBody = drawn.pieces.slice(body.first, body.end).map((piece, i) => {
          const b = body.first + i
          // The window may start inside the first block: each side from its
          // line at that row, that line's rows above it pulled out of sight,
          // and up to the row where the window ends.
          const into = i === 0 ? body.above : 0
          const blockTop = rowsOf(0, b)
          const height = Math.min((hunkSlot.bodyRows[b] ?? 1) - into, bodyTo - blockTop - into)

          return (
            <Box key={`block:${hunkSlot.key}:${b}`} flexDirection="row" gap={1} height={height}>
              {(['old', 'new'] as const).map(which => {
                const side = piece[which]
                const at = cut(side.lineRows, into, into + height)
                const indexes = side.indexes.slice(at.first, at.end)
                const source = sideSource(hunk, indexes, which)
                // The engine pads its numbers to the widest it draws; the label
                // takes up what a narrower piece leaves, so the code stays put.
                const labelDigits = 2 * drawn.digits[which] - sideDigits(hunk, indexes, which)
                const width = sideWidth(columns)

                return clipped(
                  `side:${which}:${hunkSlot.key}:${b}`,
                  height,
                  Math.min(at.above, lift),
                  width,
                  [
                    <Box key="gutter" flexDirection="column" flexShrink={0}>
                      {indexes.map((row, k) =>
                        gutter(
                          `${which}:${file.id}:${hunkSlot.index}:${row}`,
                          row,
                          side.lineRows[at.first + k] ?? 1,
                          gutterLabel(hunk.lines[row] === undefined ? null : sideNumber(hunk.lines[row], which), labelDigits, row === anchoredRow),
                        ),
                      )}
                    </Box>,
                    ...(source === ''
                      ? []
                      : [
                          <Box key="code" flexGrow={1} flexShrink={1}>
                            <Code format="diff" source={source} path={file.path} wrap="wrap" />
                            {carryRows(
                              file.path,
                              indexes.flatMap((row, k) => {
                                const line = hunk.lines[row]
                                const top = side.lineRows.slice(at.first, at.first + k).reduce((a, n) => a + n, 0)

                                return line === undefined ? [] : [{ row, line, carry: carried[which][row] ?? null, top }]
                              }),
                              sideDigits(hunk, indexes, which) + 3,
                              width - 2 * drawn.digits[which] - 4,
                            )}
                          </Box>,
                        ]),
                  ],
                )
              })}
            </Box>
          )
        })
      } else if (body.first < body.end) {
        // The engine pads its numbers to the widest it draws, so a slice of
        // narrower numbers than the hunk's would shift them a cell. The slice
        // runs on, out of sight under the window, to a line as wide as the
        // hunk's widest, while that is near; past that the label takes up
        // the cells the engine's numbers leave, so the code stays put.
        const widest = hunkDigits(hunk)
        let end = body.end
        if (hunkDigits(subHunk(hunk, body.first, end)) < widest) {
          const wide = hunk.lines.findIndex((line, i) => i >= end && String(rowNumber(line) ?? '').length >= widest)
          if (wide !== -1 && wide - end < WIDE_REACH) end = wide + 1
        }
        const sub = subHunk(hunk, body.first, end)
        const labelDigits = 2 * widest - hunkDigits(sub)
        const pulled = Math.min(body.above, lift)
        drawnBody = clipped(
          `body:${hunkSlot.key}`,
          rowsOf(body.first, end) - pulled,
          pulled,
          columns,
          [
            <Box key="gutter" flexDirection="column" flexShrink={0}>
              {sub.lines.map((line, k) => {
                const row = body.first + k

                return gutter(
                  `${file.id}:${hunkSlot.index}:${row}`,
                  row,
                  hunkSlot.bodyRows[row] ?? 1,
                  gutterLabel(rowNumber(line), labelDigits, row === anchoredRow),
                )
              })}
            </Box>,
            <Box key="code" flexGrow={1} flexShrink={1}>
              <Code format="diff" source={renderHunk(sub, { noNewlineNote: false })} path={file.path} wrap="wrap" />
              {carryRows(
                file.path,
                hunk.lines.slice(body.first, body.end).map((line, k) => {
                  const row = body.first + k

                  return { row, line, carry: (line.type === 'del' ? carried.old[row] : carried.new[row]) ?? null, top: rowsOf(body.first, row) }
                }),
                hunkDigits(sub) + 3,
                columns - 2 * widest - 4,
              )}
            </Box>,
          ],
        )
      }

      return (
        <Box key={hunkSlot.key} flexDirection="column">
          {headerRows.length > 0 && (
            <Box key={`hh:${hunkSlot.key}`} flexDirection="row" gap={1}>
              <Box flexDirection="column" flexGrow={1} flexShrink={1}>
                {headerRows.map((row, i) => (
                  <Text key={`hh:${hunkSlot.key}:${i}`} dimColor wrap="truncate-end">
                    {row}
                  </Text>
                ))}
              </Box>
              <Button key={`hunk+:${file.id}:${hunkSlot.index}`} plain dimColor label="+hunk" onPress={() => actions.addHunk(file, hunkSlot.index)} />
            </Box>
          )}
          {drawnBody}
        </Box>
      )
    }
  }

  const divider = (key: string) => (
    <Text key={`|${key}`} color={BAND.faint}>
      |
    </Text>
  )
  // Each button with the divider before it, but for the first on a row.
  const drawButtons = (row: typeof buttons, first: boolean) =>
    row.flatMap((button, i) => [
      ...(i > 0 || !first ? [divider(button.key)] : []),
      <Button key={button.key} plain label={button.label} onPress={button.press}>
        <Text color={button.dim ? BAND.faint : BAND.buttons}>{button.label}</Text>
      </Button>,
    ])
  const headText = (
    <Box flexDirection="column" flexShrink={1}>
      {headRows.map((row, i) => (
        <Text key={`head:${i}`} bold color={BAND.words} wrap="truncate-end">
          {row}
        </Text>
      ))}
    </Box>
  )

  return (
    <Box flexDirection="column">
      <Box key="head" flexDirection="column" backgroundColor={BAND.fill}>
        <Box flexDirection="row" gap={1}>
          {headText}
          {foldedCount !== '' && divider('count')}
          {foldedCount !== '' && <Text color={BAND.buttons}>{foldedCount}</Text>}
          {buttonsBeside && drawButtons(buttons, false)}
        </Box>
        {buttonRows.map((row, i) => (
          <Box key={`buttons:${i}`} flexDirection="row" gap={1}>
            {drawButtons(row, true)}
          </Box>
        ))}
      </Box>
      {statusRows.map((row, i) => (
        <Text key={`status:${i}`} dimColor wrap="truncate-end">
          {row}
        </Text>
      ))}
      {loading && <Text dimColor>Loading the diff…</Text>}
      {pinnedHeader !== null && (
        <Box key="pinned" flexDirection="column" flexShrink={0}>
          {pinnedHeader}
        </Box>
      )}
      {diff !== null && (
        <Box key="window" height={shown - pinnedRows} flexShrink={0} overflow="hidden" flexDirection="column">
          {sections}
        </Box>
      )}
      {spare && <Box key="spare" height={1} flexShrink={0} />}
    </Box>
  )
}

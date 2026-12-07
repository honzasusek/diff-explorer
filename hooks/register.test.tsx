import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { SAMPLE_PATCH } from '../core/testing/sample.ts'

const RUN = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: true, columns: 160 },
} as const

const PANE = {
  plugin: 'diff-explorer',
  component: 'Pane',
  requestId: 'explore',
  props: {
    title: 'diff',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    // Tall enough that the sample diff fits whole: the pane draws only what its window shows.
    scroll: { offset: 0, bodyRows: 80 },
    view: {},
  },
} as const

const PATCH = [
  'diff --git a/src/client.ts b/src/client.ts',
  'index 1111111..2222222 100644',
  '--- a/src/client.ts',
  '+++ b/src/client.ts',
  '@@ -40,3 +40,4 @@ export async function charge(',
  '   const res = await fetch(url, opts);',
  '-  if (!res.ok) throw new Error(res.status);',
  '+  if (!res.ok && retryable(res)) {',
  '+    return retry(() => charge(url, opts));',
  '   return res.json();',
  '',
].join('\n')

/** client.ts with every line as context, as `git diff -U<all>` prints it,
 * shortened to a file of five lines. */
const WHOLE_CLIENT = [
  'diff --git a/src/payments/client.ts b/src/payments/client.ts',
  '--- a/src/payments/client.ts',
  '+++ b/src/payments/client.ts',
  '@@ -1,4 +1,5 @@',
  " import { fetch } from './net';",
  '   const res = await fetch(url, opts);',
  '-  if (!res.ok) throw new Error(res.status);',
  '+  if (!res.ok && retryable(res)) {',
  '+    return retry(() => charge(url, opts));',
  '   return res.json();',
  '',
].join('\n')

type Answer = { exitCode: number; stdout: string; stderr: string }

/** Canned git for a working tree whose diff against the base is `patch` and
 * whose `git status --porcelain -z` says `status` (empty: clean). */
function gitAnswer(argv: readonly string[], patch = PATCH, status = ''): Answer {
  const line = argv.join(' ')
  const ok = (stdout: string): Answer => ({ exitCode: 0, stdout, stderr: '' })
  if (line.includes('rev-parse --show-toplevel')) return ok('/repo\n')
  if (line.includes('rev-parse --verify --quiet origin/HEAD^{commit}')) return ok('abc\n')
  if (/merge-base \S+ HEAD$/.test(line)) return ok('base000\n')
  if (line.includes('rev-parse HEAD')) return ok('head000\n')
  if (line.includes('diff --no-color --no-ext-diff -M -U3 base000')) return ok(patch)
  if (line.includes('status --porcelain=v1 -z')) return ok(status)
  if (line.includes('diff --name-status -z -M base000')) return ok('M\0src/client.ts\0')
  if (line.includes('diff --numstat -z -M base000 -- src/client.ts')) return ok('2\t1\tsrc/client.ts\0')
  if (line.includes('-U2147483647 base000 -- src/payments/client.ts')) return ok(WHOLE_CLIENT)
  if (line.includes('restore --source=HEAD') || line.includes('clean --force')) return ok('')

  return { exitCode: 1, stdout: '', stderr: `unexpected: ${line}` }
}

const value = (a: Answer, isStdoutTruncated = false) => ({ value: { ...a, isStdoutTruncated, isStderrTruncated: false } })

/** The answer as the engine gives it past its cap: cut at `cap` bytes and flagged. */
const cut = (a: Answer, cap: number) => (a.stdout.length > cap ? value({ ...a, stdout: a.stdout.slice(0, cap) }, true) : value(a))

test('/diff-explore . opens the working tree and the pane shows its files', async ($, on) => {
  mock.clock(on, { now: 1_700_000_000_000 })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => value(gitAnswer(e.argv)))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: '.' })
  expect(ran.text).toBe('Opened working tree: 1 file, +2 −1 against origin/HEAD.')

  for (const surface of ['terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /working tree/ })).toBeDefined()
    expect(await ui.find({ type: 'Box', text: /^M src\/client\.ts\s+\+2 −1$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^@@ -40,3 \+40,4 @@/ })).toBeDefined()
    const code = await ui.find({ type: 'Code' })
    expect(code?.props).toMatchObject({ format: 'diff', path: 'src/client.ts', wrap: 'wrap' })
    expect(String(code?.props.source).startsWith('@@ -40,3 +40,4 @@ export async function charge(\n')).toBe(true)
    await ui.unmount()
  }
})

test('/diff-explore . <base> measures from the given ref', async ($, on) => {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  const seen: string[] = []
  on('process.run', (_, e) => {
    seen.push(e.argv.join(' '))

    return value(gitAnswer(e.argv))
  })

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: '. main' })
  expect(ran.text).toBe('Opened working tree: 1 file, +2 −1 against main.')
  expect(seen.some(line => line.includes('rev-parse --verify'))).toBe(false)
})

test('/diff-explore of a pull request shows each step in the status line, then clears it', async ($, on) => {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  const statuses: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    statuses.push(e.text)

    return { value: undefined }
  })
  const pr = {
    number: 412,
    title: 'Retry failed charges',
    url: 'https://github.com/acme/pay/pull/412',
    baseRefName: 'main',
    headRefName: 'feature/retry',
    headRefOid: 'head000',
    state: 'OPEN',
  }
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    const ok = (stdout: string) => value({ exitCode: 0, stdout, stderr: '' })
    if (line.startsWith('gh pr view 412')) return ok(JSON.stringify(pr))
    if (line.includes('rev-parse --abbrev-ref HEAD')) return ok('feature/retry\n')
    if (line.startsWith('gh pr checkout 412') || line.includes(' fetch --quiet origin main')) return ok('')

    return value(gitAnswer(e.argv))
  })

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: '412' })
  expect(ran.text).toBe('Opened PR #412: 1 file, +2 −1 against main.')
  expect(statuses).toEqual([
    'diff-explorer: opening PR #412',
    'diff-explorer: fetching PR #412',
    'diff-explorer: checking out PR #412',
    'diff-explorer: fetching PR #412',
    'diff-explorer: diffing PR #412',
    undefined,
  ])
})

test('/diff-explore reports a workspace error in the transcript and the pane', async ($, on) => {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/elsewhere' }))
  on('process.run', () => value({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' }))

  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: '412' })
  expect(ran.text).toBe('Could not open PR #412: not inside a git repository. Start Claude Code inside the repository.')

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Error: not inside a git repository/ })).toBeDefined()
  await ui.unmount()
})

test('/diff-explore without a usable target explains itself', async ($, on) => {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: 'a..b' })
  expect(ran.text).toMatch(/^Usage: \/diff-explore/)
})

/** One file, three hunks of 600 added lines: 1,800 changed lines, over the fold threshold.
 * The counts must be right: the engine draws a hunk whose counts do not match its lines as plain code. */
const BIG_PATCH = [
  'diff --git a/big.ts b/big.ts',
  'index 1111111..2222222 100644',
  '--- a/big.ts',
  '+++ b/big.ts',
  ...[1, 1000, 2000].flatMap(start => [
    `@@ -${start},0 +${start},600 @@`,
    ...Array.from({ length: 600 }, (_, i) => `+line ${start + i}`),
  ]),
  '',
].join('\n')

async function openBig($: Engine, on: On) {
  mock.clock(on)
  on('ui.status', () => ({ value: undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => value(gitAnswer(e.argv, BIG_PATCH)))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: '.' })
  expect(ran.text).toBe('Opened working tree: 1 file, +1800 −0 against origin/HEAD.')
}

test('the terminal pane scrolls the diff under a head that stays, drawing only its window', async ($, on) => {
  // Beneath the mod the test stands for the engine and notes each scroll it gets.
  const engineMoves: number[] = []
  on('ui.scroll', (_, e) => (engineMoves.push(e.by), {}))
  await openBig($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, scroll: { offset: 0, bodyRows: 20 } } })
  expect(await ui.find({ type: 'Box', text: /^M big\.ts\s+\+1800 −0$/ })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'fold:big-ts' }))?.text).toBe('unfold')
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)

  await ui.press({ key: 'fold:big-ts' })
  expect((await ui.find({ type: 'Button', key: 'fold:big-ts' }))?.text).toBe('fold')
  // Diff rows: the file header 0, then hunks of 601 rows at 1, 602 and 1203,
  // 1804 in all. The head takes 3 of the 20 body rows (its text, the buttons
  // under it, the status line), so the window shows 17: the file header, the
  // first hunk's header and its first 15 lines, drawn as a hunk of their own.
  // That slice runs on unseen to line 100, the first as wide as the hunk's
  // widest number, so the engine pads its numbers as for the whole hunk.
  const codes = async () => (await ui.findAll({ type: 'Code' })).map(code => String(code.props.source).split('\n')[0])
  const hunkHeader = async () => (await ui.find({ type: 'Text', text: /^@@ -1,0 \+1,600 @@/ })) !== undefined
  expect(await codes()).toEqual(['@@ -1,0 +1,100 @@'])
  expect((await ui.find({ key: 'window' }))?.props.height).toBe(17)
  // One spare row under the window gives the engine a row to scroll, so it raises the keys.
  expect(await ui.find({ key: 'spare' })).toBeDefined()

  // The tree is 21 rows over a body of 20. A scroll moves the diff under the
  // head and never reaches the engine: its window stays put.
  const scroll = (by: number, contentRows = 21) =>
    $.ui.scroll({ component: 'Pane', requestId: 'explore', offset: 0, by, bodyRows: 20, contentRows, origin: { kind: 'person' } })
  const pinned = async () => (await ui.find({ key: 'pinned' }))?.text
  expect(await pinned()).toBeUndefined()
  // Once big.ts's header scrolls above the window it is pinned under the
  // head, still a band, and the window under it shrinks to 16 rows. The
  // pinned header covers the row that scrolled to the top, the hunk's
  // header, so the diff goes on from the hunk's first line.
  expect(await scroll(1)).toEqual({})
  expect(await pinned()).toMatch(/^M big\.ts\s+\+1800 −0/)
  // Pinned, big.ts's header is drawn there alone, so its key finds it.
  expect((await ui.find({ key: 'fh:big-ts' }))?.props.backgroundColor).toBe('text')
  expect((await ui.find({ key: 'window' }))?.props.height).toBe(16)
  expect(await hunkHeader()).toBe(false)
  expect(await codes()).toEqual(['@@ -1,0 +1,100 @@'])
  await scroll(1)
  expect(await codes()).toEqual(['@@ -1,0 +2,99 @@'])
  // A page key asks for the whole body; the window moves the 16 rows it
  // shows, so the page starts at the first line that was out of sight.
  await scroll(20)
  expect(await codes()).toEqual(['@@ -1,0 +18,83 @@'])
  // End asks for the whole tree; the window goes to the diff's last rows.
  await scroll(21)
  expect(await codes()).toEqual(['@@ -2000,0 +2584,16 @@'])
  expect(await pinned()).toMatch(/^M big\.ts/)
  await scroll(-21)
  expect(await codes()).toEqual(['@@ -1,0 +1,100 @@'])
  expect(await pinned()).toBeUndefined()
  // The head stays drawn at the top all along, its fold count and buttons with it.
  expect(await ui.find({ type: 'Text', text: '0/1 folded' })).toBeDefined()
  expect((await ui.find({ type: 'Button', key: 'view' }))?.text).toBe('side-by-side: off')

  // A chip brings its hunk to the window's top, under the pinned header:
  // the second hunk, at row 602, its header in sight.
  await run($, 'diff-ref', 'big.ts:1000')
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await band.press({ key: 'ref:big.ts:new:1000-1000' })
  expect(await pinned()).toMatch(/^M big\.ts/)
  expect(await ui.find({ type: 'Text', text: /^@@ -1000,0 \+1000,600 @@/ })).toBeDefined()
  expect(await codes()).toEqual(['@@ -1000,0 +1000,15 @@'])
  await band.unmount()

  // Side by side the 600 added lines are one block; the window cuts into it
  // the same way, the right side from line 1001 on, the left side empty.
  await scroll(1)
  await ui.press({ key: 'view' })
  expect(await codes()).toEqual(['@@ -1000,0 +1000,16 @@'])
  await scroll(1)
  // A side's own hunk (core/diff/sideBySide.ts) starts both numbers at its first line.
  expect(await codes()).toEqual(['@@ -1001,0 +1001,16 @@'])
  await ui.press({ key: 'view' })

  // A tree taller than the window is not this pane's own: it is left to the engine.
  expect(engineMoves).toEqual([])
  await scroll(5, 100)
  expect(engineMoves).toEqual([5])
  expect(await codes()).toEqual(['@@ -1000,0 +1001,16 @@'])

  // fold on the pinned header folds big.ts and brings the window back to
  // its header, the whole diff now.
  await ui.press({ key: 'fold:big-ts' })
  expect(await pinned()).toBeUndefined()
  expect((await ui.find({ key: 'window' }))?.props.height).toBe(1)
  expect(await ui.find({ type: 'Box', text: /^M big\.ts/ })).toBeDefined()
  await ui.press({ key: 'fold:big-ts' })
  expect(await codes()).toEqual(['@@ -1,0 +1,100 @@'])

  // Folded, the diff is one row: the window shrinks to it, with no spare row.
  await scroll(-21)
  await ui.press({ key: 'fold:big-ts' })
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
  expect((await ui.find({ key: 'window' }))?.props.height).toBe(1)
  expect(await ui.find({ key: 'spare' })).toBeUndefined()
  await ui.unmount()
})

/** The repository as git answers for it, changeable between commands; `calls`
 * collects every argv line, `onCall` sees each before it is answered, and
 * while `fail` is set every git call fails with it as stderr. */
type Repo = { patch: string; status: string; calls: string[]; onCall?: (line: string) => void; fail?: string }

type TalkRow = { uuid: string; text: string }

/** The main conversation as a test keeps it: a row per prompt that entered.
 * A compaction or a rewind is a test setting `rows` to fewer. */
type Talk = { rows: TalkRow[]; count: number }

const newTalk = (): Talk => ({ rows: [], count: 0 })

const sampleRepo = (): Repo => ({ patch: SAMPLE_PATCH, status: '', calls: [] })

/** Opens the sample diff of core/testing/sample.ts. `selected` is what
 * $.ui.selection answers, changeable between commands; `toasts` collects
 * what the mod toasted and `opened` what it asked $.ui.open for; `against`
 * is the base the transcript line names. A test that answers the store
 * itself passes `withStore: false`. `session.id` is what $.session.id
 * answers, changeable to stand for a /clear; `talk` the rows
 * $.session.messages reads. */
async function openSample(
  $: Engine,
  on: On,
  {
    selected = {},
    toasts = [],
    repo = sampleRepo(),
    withStore = true,
    opened = [],
    against = 'origin/HEAD',
    session = { id: 'session-1' },
    talk = newTalk(),
  }: {
    selected?: { text?: string }
    toasts?: string[]
    repo?: Repo
    withStore?: boolean
    opened?: Record<string, unknown>[]
    against?: string
    session?: { id: string }
    talk?: Talk
  } = {},
) {
  on('session.id', () => ({ value: session.id }))
  on('session.messages', (_, e) => {
    const rows = (from: TalkRow[]) => from.map(row => ({ role: 'user' as const, text: row.text, toolUses: [], uuid: row.uuid }))
    if ('after' in e && e.after !== undefined) {
      const at = talk.rows.findIndex(row => row.uuid === e.after)

      return { value: at < 0 ? { deny: `${e.after} was left behind` } : rows(talk.rows.slice(at + 1)) }
    }

    return { value: rows(talk.rows.slice(-('last' in e && e.last !== undefined ? e.last : 4096))) }
  })
  mock.clock(on)
  if (withStore) mock.store(on)
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  on('ui.selection', () => ({ value: selected.text === undefined ? undefined : { text: selected.text } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', (_, e) => {
    opened.push({ ...e })

    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    const line = e.argv.join(' ')
    repo.calls.push(line)
    repo.onCall?.(line)
    if (repo.fail !== undefined) return value({ exitCode: 128, stdout: '', stderr: repo.fail })

    return value(gitAnswer(e.argv, repo.patch, repo.status))
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ran = await $.command.run({ ...RUN, command: 'diff-explore', args: '.' })
  expect(ran.text).toBe(`Opened working tree: 4 files, +7 −5 against ${against}.`)
}

const add = ($: Engine) => $.command.run({ ...RUN, command: 'diff-add', args: '' }).then(r => r.text)

test('/diff-add puts the selected lines in the refs once, and explains a miss', async ($, on) => {
  const selected: { text?: string } = { text: '  if (!res.ok && retryable(res)) {\n    return retry(() => charge(url, opts));\n' }
  await openSample($, on, { selected })
  expect(await add($)).toBe('Added client.ts:41-42.')
  expect(await add($)).toBe('client.ts:41-42 is already in the refs.')
  selected.text = '  return res.json();'
  expect(await add($)).toBe(
    'The selection is in several places: README.md:2 (old), src/payments/client.ts:43. Add one with /diff-ref path:from-to.',
  )
  selected.text = 'nothing like this'
  expect(await add($)).toBe('The selected text is not in the diff.')
  selected.text = undefined
  expect(await add($)).toBe('Select lines in the diff pane, then run /diff-add.')
})

test('/diff-add before /diff-explore says so', async ($, on) => {
  mock.clock(on)
  on('ui.selection', () => ({ value: { text: 'x' } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(await add($)).toBe('Nothing is open. Run /diff-explore first.')
})

test('the pane adds a hunk, a file, and a gutter range on the second press', async ($, on) => {
  const toasts: string[] = []
  await openSample($, on, { toasts })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const gutter = async (row: number) => (await ui.find({ key: `line:src-payments-client-ts:0:${row}` }))?.text

  await ui.press({ key: 'hunk+:src-payments-client-ts:1' })
  expect(toasts).toEqual(['Added client.ts:81-83 to the refs'])
  await ui.press({ key: 'file+:src-payments-retry-ts' })
  expect(toasts[1]).toBe('Added retry.ts:1-3, the whole file, to the refs')

  // The first press anchors and marks the row; the second, in either
  // order, adds the rows between and clears the mark.
  expect(await gutter(3)).toBe(' 42')
  await ui.press({ key: 'line:src-payments-client-ts:0:3' })
  expect(toasts).toHaveLength(2)
  expect(await gutter(3)).toBe('▸42')
  expect(await gutter(1)).toBe(' 41')
  await ui.press({ key: 'line:src-payments-client-ts:0:1' })
  expect(toasts[2]).toBe('Added client.ts:41-42 to the refs')
  expect(await gutter(3)).toBe(' 42')

  // Pressing the marked row again picks that one line.
  await ui.press({ key: 'line:src-payments-client-ts:0:1' })
  expect(await gutter(1)).toBe('▸41')
  await ui.press({ key: 'line:src-payments-client-ts:0:1' })
  expect(toasts[3]).toBe('Added client.ts:41 (old) to the refs')
  expect(await gutter(1)).toBe(' 41')

  await ui.press({ key: 'hunk+:src-payments-client-ts:1' })
  expect(toasts[4]).toBe('client.ts:81-83 is already in the refs')
  await ui.unmount()
})

test('the head folds and unfolds every file at once; the button that would change nothing is dim', async ($, on) => {
  await openSample($, on)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    const count = async () => (await ui.find({ type: 'Text', text: /folded$/ }))?.text
    // The terminal draws a dim button in the band's faint gray; the desktop dims it.
    const isDim = async (key: string, label: string) =>
      surface === 'terminal'
        ? (await ui.find({ type: 'Text', text: label }))?.props.color === 'inactive'
        : (await ui.find({ key }))?.props.dimColor
    const dim = async () => [await isDim('fold-all', 'fold all'), await isDim('unfold-all', 'unfold all')]
    expect(await count()).toBe('0/4 folded')
    expect(await dim()).toEqual([false, true])

    // On the terminal a file header is a band only while its hunks show.
    const band = async () => (await ui.find({ key: 'fh:src-payments-client-ts' }))?.props.backgroundColor
    if (surface === 'terminal') expect(await band()).toBe('text')

    await ui.press({ key: 'fold-all' })
    expect(await count()).toBe('4/4 folded')
    expect(await dim()).toEqual([true, false])
    expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
    if (surface === 'terminal') expect(await band()).toBeUndefined()

    await ui.press({ key: 'unfold-all' })
    expect(await count()).toBe('0/4 folded')
    expect(await dim()).toEqual([false, true])
    if (surface === 'terminal') expect(await band()).toBe('text')
    await ui.unmount()
  }
})

test('a press on the path adds the file\'s changed lines to the refs as a chip, on the terminal and the desktop', async ($, on) => {
  const toasts: string[] = []
  await openSample($, on, { toasts })

  const terminal = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const path = await terminal.find({ key: 'path:src-payments-client-ts:0' })
  expect(path?.text).toBe('src/payments/client.ts')
  // Bold on the header's band, not underlined.
  expect(path?.children).toEqual([{ type: 'Text', props: { bold: true, color: 'inverseText' }, children: ['src/payments/client.ts'] }])
  await terminal.press({ key: 'path:src-payments-client-ts:0' })
  expect(toasts).toEqual(['Added client.ts:40-83 to the refs'])
  await terminal.press({ key: 'path:src-payments-client-ts:0' })
  expect(toasts[1]).toBe('client.ts:40-83 is already in the refs')
  await terminal.unmount()

  const desktop = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await desktop.find({ key: 'path:src-payments-retry-ts' }))?.text).toBe('src/payments/retry.ts')
  await desktop.press({ key: 'path:src-payments-retry-ts' })
  expect(toasts[2]).toBe('Added retry.ts:1-3 to the refs')
  await desktop.unmount()

  // Both are chips in the band above the prompt.
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.findAll({ type: 'Button' })).map(b => b.text).filter(text => text.includes('.ts'))).toEqual(['client.ts:40-83', 'retry.ts:1-3'])
  await band.unmount()
})

test('the desktop draws each hunk as one text block with its numbers, and picks lines in a mode', async ($, on) => {
  const toasts: string[] = []
  await openSample($, on, { toasts })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // No Code card: its padding and header would leave a gutter beside it out of line.
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
  expect(await ui.find({ type: 'Text', text: /^working tree/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '0/4 folded' })).toBeDefined()

  // client.ts hunk 0 (file 2): context 40/40, -41, +41, +42, context 42/43,
  // the numbers written into the lines, the changed runs on their tints.
  const hunk = await ui.find({ key: 't2.0' })
  expect(hunk?.text).toBe(
    [
      '40 40    const res = await fetch(url, opts);',
      '41    -  if (!res.ok) throw new Error(res.status);',
      '   41 +  if (!res.ok && retryable(res)) {',
      '   42 +    return retry(() => charge(url, opts));',
      '42 43    return res.json();',
    ].join('\n'),
  )
  // The changed runs are nested Texts on their tints, and TypeScript is
  // coloured inside them: nested Texts the kit's find does not reach.
  type Node = { props?: { backgroundColor?: string; color?: string; dimColor?: boolean }; children?: Array<Node | string> }
  const flat = (node: Node | string): string => (typeof node === 'string' ? node : (node.children ?? []).map(flat).join(''))
  const runs = ((hunk as unknown as Node).children?.[0] as Node).children ?? []
  const tints = runs.flatMap(run => (typeof run === 'string' || run.props?.backgroundColor === undefined ? [] : [[run.props.backgroundColor, flat(run)]]))
  expect(tints).toEqual([
    ['rgb(255, 206, 203)', '41    -  if (!res.ok) throw new Error(res.status);'],
    ['rgb(218, 251, 225)', '   41 +  if (!res.ok && retryable(res)) {\n   42 +    return retry(() => charge(url, opts));'],
  ])
  const spans = (nodes: Array<Node | string>): Array<[string | undefined, string]> =>
    nodes.flatMap(node =>
      typeof node === 'string'
        ? []
        : node.props?.color !== undefined && node.props.backgroundColor === undefined
          ? [[node.props.color, flat(node)]]
          : spans(node.children ?? []),
    )
  expect(spans(runs)).toEqual([
    ['#a855f7', 'const'],
    ['#a855f7', 'await'],
    ['#a855f7', 'if'],
    ['#a855f7', 'throw new'],
    ['#a855f7', 'if'],
    ['#a855f7', 'return'],
    ['#a855f7', 'return'],
  ])

  // Pick mode draws that hunk a line per row; two presses add the range and end it.
  await ui.press({ key: 'pick:src-payments-client-ts:0' })
  expect(await ui.find({ key: 't2.0' })).toBeUndefined()
  const gutter = async (row: number) => (await ui.find({ key: `pick:src-payments-client-ts:0:${row}` }))?.text
  expect(await gutter(3)).toBe('    42 ')
  await ui.press({ key: 'pick:src-payments-client-ts:0:3' })
  expect(await gutter(3)).toBe('▸   42 ')
  await ui.press({ key: 'pick:src-payments-client-ts:0:2' })
  expect(toasts).toEqual(['Added client.ts:41-42 to the refs'])
  expect(await ui.find({ key: 't2.0' })).toBeDefined()

  // Side by side, each block is a row of two blocks: the deletion beside the
  // two additions, the shorter side padded.
  await ui.press({ key: 'view' })
  expect((await ui.find({ key: 't2.0.o1' }))?.text).toBe('41 -  if (!res.ok) throw new Error(res.status);\n ')
  expect((await ui.find({ key: 't2.0.n1' }))?.text).toBe('41 +  if (!res.ok && retryable(res)) {\n42 +    return retry(() => charge(url, opts));')
  expect((await ui.find({ key: 't2.0.n2' }))?.text).toBe('43    return res.json();')
  await ui.press({ key: 'view' })
  await ui.unmount()
})

/** A drawing's size as the app receives it: its JSON without the kit's own
 * `text` summaries, and its elements. The app refuses one over 100,000
 * characters or 20,000 elements and keeps its last drawing instead. */
function wireSize(root: unknown): { chars: number; nodes: number } {
  let nodes = 0
  const json = JSON.stringify(root, (key, value) => {
    if (key === 'text') return undefined
    if (value !== null && typeof value === 'object' && 'type' in value) nodes += 1

    return value
  })

  return { chars: json.length, nodes }
}

test('the desktop draws a large diff whole, under the app\'s cap', async ($, on) => {
  await openBig($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'fold:big-ts' })
  const size = wireSize((await ui.findAll({ type: 'Box' }))[0])
  expect(size.chars).toBeLessThan(100_000)
  expect(size.nodes).toBeLessThan(20_000)
  // All three hunks of 600 lines are drawn, none left out.
  for (const index of [0, 1, 2]) expect(await ui.find({ key: `t0.${index}` })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /not drawn/ })).toBeUndefined()
  // Colours spend what is left: the first hunk's 600 numbers fit, the second's
  // would pass the cap, so it and the third stay plain.
  const colours = async (index: number) => (JSON.stringify(await ui.find({ key: `t0.${index}` })).match(/"color":"#(?!1f2328)/g) ?? []).length
  expect([await colours(0), await colours(1), await colours(2)]).toEqual([600, 0, 0])

  // Picking from a 600-line hunk draws its first lines as rows and says how to reach the rest.
  await ui.press({ key: 'pick:big-ts:0' })
  expect(await ui.find({ key: 'pick:big-ts:0:0' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /more lines: type #big\.ts:from-to/ })).toBeDefined()
  expect(wireSize((await ui.findAll({ type: 'Box' }))[0]).chars).toBeLessThan(100_000)
  await ui.unmount()
})

const BAND = {
  plugin: 'diff-explorer',
  component: 'AbovePrompt',
  requestId: 'above-prompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 9 },
    view: {},
  },
} as const

/** A prompt as the person's Enter submits it. */
const PROMPT = { wait: false, origin: { kind: 'composer' } } as const

const run = ($: Engine, command: string, args = '') => $.command.run({ ...RUN, command, args }).then(r => r.text)

test('/diff-ref adds a typed range; /diff-refs lists the basket and clears it', async ($, on) => {
  await openSample($, on)
  expect(await run($, 'diff-ref')).toBe('Usage: /diff-ref path:from-to [old]')
  expect(await run($, 'diff-ref', 'client.ts:41-43 sideways')).toBe('Usage: /diff-ref path:from-to [old]')
  expect(await run($, 'diff-ref', 'nope.ts:1')).toBe('No file in the diff matches nope.ts')
  expect(await run($, 'diff-refs')).toBe('No refs. Select lines in the diff pane and run /diff-add, or /diff-ref path:from-to.')
  expect(await run($, 'diff-ref', 'client.ts:41-43')).toBe('Added client.ts:41-43.')
  expect(await run($, 'diff-ref', 'README.md:1-2 old')).toBe('Added README.md:1-2 (old).')
  expect(await run($, 'diff-ref', 'client.ts:41-43')).toBe('client.ts:41-43 is already in the refs.')
  expect(await run($, 'diff-refs')).toBe(
    '2 refs for the next prompt:\nr1  src/payments/client.ts:41-43  (3 lines)\nr2  README.md:1-2 (old)  (2 lines)',
  )
  expect(await run($, 'diff-refs', 'clear')).toBe('Refs cleared.')
  expect(await run($, 'diff-refs', 'clear')).toBe('No refs to clear.')
  expect(await run($, 'diff-refs', 'x')).toBe('Usage: /diff-refs [clear]')
})

test('the band shows the basket as chips; a chip scrolls, [x] and [clear] act on it', async ($, on) => {
  const toasts: string[] = []
  const logged: string[] = []
  on('ui.log', (_, e) => {
    logged.push(e.text)

    return { value: undefined }
  })
  await openSample($, on, { toasts })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^refs: none$/ })).toBeDefined()
  expect(await ui.find({ key: 'clear-refs' })).toBeUndefined()
  expect(await ui.find({ key: 'add-selection' })).toBeUndefined()

  await run($, 'diff-ref', 'client.ts:82')
  await ui.redraw()
  const chip = 'ref:src/payments/client.ts:new:82-82'
  expect((await ui.find({ key: chip }))?.text).toBe('client.ts:82')
  // The kit lays nothing out, so the scroll is refused; the refusal names
  // the key, which shows the press asked for the right hunk.
  await ui.press({ key: chip })
  expect(logged.some(line => line.includes('could not scroll to hunk:src-payments-client-ts:1'))).toBe(true)

  await run($, 'diff-ref', 'retry.ts:2')
  await ui.redraw()
  expect(await ui.find({ key: 'ref:src/payments/retry.ts:new:2-2' })).toBeDefined()
  await ui.press({ key: 'drop:src/payments/client.ts:new:82-82' })
  expect(await ui.find({ key: chip })).toBeUndefined()
  expect(await ui.find({ key: 'clear-refs' })).toBeDefined()
  await ui.press({ key: 'clear-refs' })
  expect(await ui.find({ type: 'Text', text: /^refs: none$/ })).toBeDefined()
  await ui.unmount()

  // The same band on the desktop surface.
  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await desktop.find({ type: 'Text', text: /^refs: none$/ })).toBeDefined()
  await run($, 'diff-ref', 'client.ts:82')
  await desktop.redraw()
  expect((await desktop.find({ key: chip }))?.text).toBe('client.ts:82')
  await desktop.press({ key: 'drop:src/payments/client.ts:new:82-82' })
  expect(await desktop.find({ key: chip })).toBeUndefined()
  await desktop.unmount()
})

test('a prompt carries the basket and the typed refs as code_ref blocks, then the basket is empty', async ($, on) => {
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await openSample($, on)
  await run($, 'diff-ref', 'client.ts:41-43')
  const sent = await $.prompt.submit({ ...PROMPT, text: 'why is this retry safe? also #retry.ts:1-2' })
  expect(sent.drop).toBeUndefined()
  expect(sent.text).toBe(
    [
      'why is this retry safe? also #retry.ts:1-2',
      '',
      'Selected in the diff pane, the lines this request is about:',
      '',
      '<code_ref id="r1" file="src/payments/client.ts" side="new" lines="41-43">',
      '41 +|   if (!res.ok && retryable(res)) {',
      '42 +|     return retry(() => charge(url, opts));',
      '43  |   return res.json();',
      '</code_ref>',
      '',
      '<code_ref id="r2" file="src/payments/retry.ts" side="new" lines="1-2">',
      '1 +| export function retry<T>(fn: () => Promise<T>): Promise<T> {',
      '2 +|   return fn();',
      '</code_ref>',
    ].join('\n'),
  )
  expect(await run($, 'diff-refs')).toBe('No refs. Select lines in the diff pane and run /diff-add, or /diff-ref path:from-to.')
  expect((await $.prompt.submit({ ...PROMPT, text: 'and now?' })).text).toBe('and now?')
})

/** The kit's bottom for a prompt: it enters as it arrives, context and all,
 * as a new row of `talk`. */
const promptEnters = (on: On, talk: Talk = newTalk()) =>
  on('prompt.submit', (_, e) => {
    talk.rows.push({ uuid: `row-${++talk.count}`, text: e.text })

    return e.context === undefined ? { text: e.text } : { text: e.text, context: e.context }
  })

/** The context a prompt of `text` goes out with, [] for none. */
const contextOf = async ($: Engine, text = 'go on') => (await $.prompt.submit({ ...PROMPT, text })).context ?? []

test('a review note goes out beside the first prompt, and again only once the conversation lacks it', async ($, on) => {
  const session = { id: 'session-1' }
  const talk: Talk = { rows: [{ uuid: 'row-0', text: 'a question from before the review' }], count: 0 }
  promptEnters(on, talk)
  await openSample($, on, { session, talk })

  // The first prompt carries the note as context; its own words stay as typed.
  const first = await $.prompt.submit({ ...PROMPT, text: 'what changed?' })
  expect(first.text).toBe('what changed?')
  expect(first.context).toHaveLength(1)
  const note = first.context?.[0] ?? ''
  expect(note).toContain('The person is reviewing working tree (head000 against origin/HEAD) in the diff-explorer pane')
  expect(note).toContain('`git diff base000`')
  expect(note).toContain('Files in the diff:\n- deleted LICENSE\n- modified README.md\n- modified src/payments/client.ts\n- added src/payments/retry.ts')

  // The conversation holds it now.
  expect(await contextOf($)).toEqual([])

  // A compaction that folds only the rows before the note keeps it.
  talk.rows = [{ uuid: 'summary-1', text: 'The summary.' }, ...talk.rows.slice(1)]
  expect(await contextOf($)).toEqual([])

  // One that folds the row the note went with into its summary drops it,
  // and so does a /clear, which goes on under a new id.
  talk.rows = [{ uuid: 'summary-2', text: 'The summary.' }]
  expect(await contextOf($)).toEqual([note])
  expect(await contextOf($)).toEqual([])
  session.id = 'session-2'
  expect(await contextOf($)).toEqual([note])
  expect(await contextOf($)).toEqual([])

  // Once the review is gone the conversation is told so, once.
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  expect(await contextOf($)).toEqual([
    'Review note from the diff-explorer pane: no review is open in the pane now, so the earlier review note no longer applies.',
  ])
  expect(await contextOf($)).toEqual([])
})

test('a prompt carries no note while nothing is open', async ($, on) => {
  promptEnters(on)
  on('session.id', () => ({ value: 'session-1' }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(await $.prompt.submit({ ...PROMPT, text: 'hello' })).toEqual({ text: 'hello' })
})

test('a prompt dropped beneath the mod leaves the note unsent', async ($, on) => {
  let drop = true
  on('prompt.submit', (_, e) => (drop ? { drop: 'not now' } : { text: e.text, context: e.context }))
  await openSample($, on)
  expect((await $.prompt.submit({ ...PROMPT, text: 'first' })).drop).toBe('not now')
  drop = false
  expect(await contextOf($)).toHaveLength(1)
})

/** The Edit tool's own record, as the kit's bottom answers an Edit the test raises. */
const edited = (e: { file_path: string; old_string: string; new_string: string }) => ({
  result: {
    filePath: e.file_path,
    oldString: e.old_string,
    newString: e.new_string,
    originalFile: null,
    structuredPatch: [],
    userModified: false,
    replaceAll: false,
  },
})

test('an Edit in the checkout refreshes the diff: a dirty mark on the file, a stale mark on its chip and in the prompt', async ($, on) => {
  const repo = sampleRepo()
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', { tool: 'Edit' }, (_, e) => edited(e))
  await openSample($, on, { repo })
  await run($, 'diff-ref', 'client.ts:41-42')
  await run($, 'diff-ref', 'retry.ts:1-3')

  // An edit elsewhere leaves the review alone, whatever git would now say.
  repo.status = ' M src/payments/client.ts\0'
  await $.tool.call({ tool: 'Edit', file_path: '/elsewhere/notes.md', old_string: 'a', new_string: 'b' })
  let pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Box', text: /^M src\/payments\/client\.ts\s+\+3 −1$/ })).toBeDefined()
  await pane.unmount()

  // Claude changes line 41 of client.ts: the file is dirty and the ref's lines are gone.
  repo.patch = SAMPLE_PATCH.replace('+  if (!res.ok && retryable(res)) {', '+  if (!res.ok && canRetry(res)) {')
  const called = await $.tool.call({
    tool: 'Edit',
    file_path: '/repo/src/payments/client.ts',
    old_string: 'retryable',
    new_string: 'canRetry',
  })
  expect(called.deny).toBeUndefined()
  pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Box', text: /^M src\/payments\/client\.ts\s+\+3 −1 ●$/ })).toBeDefined()
  await pane.unmount()
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ key: 'ref:src/payments/client.ts:new:41-42' }))?.text).toBe('client.ts:41-42 (stale)')
  expect((await band.find({ key: 'ref:src/payments/retry.ts:new:1-3' }))?.text).toBe('retry.ts:1-3')
  await band.unmount()
  const sent = await $.prompt.submit({ ...PROMPT, text: 'still fine?' })
  expect(sent.text).toContain('<code_ref id="r1" file="src/payments/client.ts" side="new" lines="41-42" stale="true">')
  expect(sent.text).toContain('<code_ref id="r2" file="src/payments/retry.ts" side="new" lines="1-3">')
})

test('a Bash command that deletes a file refreshes the diff: the file leaves the pane and the prompt', async ($, on) => {
  const repo = sampleRepo()
  let bash = 0
  on('tool.call', { tool: 'Bash' }, () => {
    bash++

    return { result: { stdout: '', stderr: '', interrupted: false } }
  })
  promptEnters(on)
  await openSample($, on, { repo })
  let pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Box', text: /^A src\/payments\/retry\.ts/ })).toBeDefined()
  await pane.unmount()

  // Claude removes the file it added: git no longer lists it.
  repo.patch = SAMPLE_PATCH.slice(0, SAMPLE_PATCH.indexOf('diff --git a/src/payments/retry.ts')) +
    SAMPLE_PATCH.slice(SAMPLE_PATCH.indexOf('diff --git a/README.md'))
  const called = await $.tool.call({ tool: 'Bash', command: 'rm src/payments/retry.ts' })
  expect(called.deny).toBeUndefined()
  expect(bash).toBe(1)
  pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Box', text: /^A src\/payments\/retry\.ts/ })).toBeUndefined()
  expect(await pane.find({ type: 'Text', text: /^3 files · \+4 −5$/ })).toBeDefined()
  await pane.unmount()
  const note = (await contextOf($)).join('\n')
  expect(note).toContain('Files in the diff:')
  expect(note).not.toContain('retry.ts')
})

test('/diff-revert restores a dirty file once the person confirms, and explains every other case', async ($, on) => {
  const repo = sampleRepo()
  repo.status = ' M src/payments/client.ts\0'
  // The restore leaves the tree clean, as git would.
  repo.onCall = line => {
    if (line.includes('restore --source=HEAD')) repo.status = ''
  }
  const asked: string[] = []
  let answer = 'Keep'
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const question = e.questions[0]?.question ?? ''
    asked.push(question)

    return { result: { questions: e.questions, answers: { [question]: answer } } }
  })
  await openSample($, on, { repo })
  expect(await run($, 'diff-revert')).toBe('Usage: /diff-revert <path>')
  expect(await run($, 'diff-revert', 'nope.ts')).toBe('nope.ts is not in the diff.')
  expect(await run($, 'diff-revert', 'README.md')).toBe('README.md has no uncommitted changes.')
  expect(await run($, 'diff-revert', 'src/payments/client.ts')).toBe('Kept src/payments/client.ts.')
  expect(asked).toEqual(['Revert src/payments/client.ts? Its uncommitted changes are lost; a file not yet committed is deleted.'])
  answer = 'Revert'
  expect(await run($, 'diff-revert', 'src/payments/client.ts')).toBe('Reverted src/payments/client.ts.')
  expect(repo.calls.some(line => line.endsWith('restore --source=HEAD --staged --worktree -- src/payments/client.ts'))).toBe(true)
  expect(await run($, 'diff-revert', 'src/payments/client.ts')).toBe('src/payments/client.ts has no uncommitted changes.')
})

test('/diff-revert before /diff-explore says so', async ($, on) => {
  mock.clock(on)
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(await run($, 'diff-revert', 'x.ts')).toBe('Nothing is open. Run /diff-explore first.')
})

test('/diff-explore with no argument reopens the last target of this repository, kept in the store', async ($, on) => {
  const stored = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: stored.get(e.key) }))
  on('store.set', (_, e) => {
    stored.set(e.key, e.value)

    return { value: undefined }
  })
  await openSample($, on, { withStore: false })
  expect(stored.get('recent')).toEqual({ '/repo': { target: { kind: 'worktree' }, baseRef: null, autoCommit: true } })
  expect(await run($, 'diff-explore')).toBe('Opened working tree: 4 files, +7 −5 against origin/HEAD.')
})

test('/diff-explore with no argument and nothing remembered here says so', async ($, on) => {
  mock.clock(on)
  mock.store(on, { recent: { '/work/pay': { target: { kind: 'pr', number: 412 }, baseRef: null } } })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/elsewhere' }))
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  expect(await run($, 'diff-explore')).toBe('Nothing to reopen here. Usage: /diff-explore <number | url | owner/repo#n | branch | .> [base ref]')
})

test('a session that starts outside the checkout drops the review it kept', async ($, on) => {
  await openSample($, on)
  await run($, 'diff-ref', 'client.ts:41-42')
  await $.session.start({ cwd: '/elsewhere', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Nothing open/ })).toBeDefined()
  await ui.unmount()
  expect(await run($, 'diff-refs')).toBe('No refs. Select lines in the diff pane and run /diff-add, or /diff-ref path:from-to.')
})

/** A Bash run as the kit's bottom answers one the test raises. */
const ran = () => ({ result: { stdout: '', stderr: '', interrupted: false } })

test('the head row switch turns commits off and on: the note changes and a git commit is refused while off', async ($, on) => {
  const stored = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: stored.get(e.key) }))
  on('store.set', (_, e) => {
    stored.set(e.key, e.value)

    return { value: undefined }
  })
  promptEnters(on)
  on('tool.call', { tool: 'Bash' }, () => ran())
  await openSample($, on, { withStore: false })
  const commit = () => $.tool.call({ tool: 'Bash', command: 'git commit -m x' })
  const section = async () => (await contextOf($)).join('\n')

  // The person's own tree starts with commits on.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'auto-commit' }))?.text).toBe('auto-commit: on')
  expect(await section()).toContain('Commits in it are allowed')
  expect((await commit()).deny).toBeUndefined()

  await ui.press({ key: 'auto-commit' })
  expect((await ui.find({ key: 'auto-commit' }))?.text).toBe('auto-commit: off')
  expect(await section()).toContain('Do not commit in it: the auto-commit switch in the diff pane is off')
  expect((await commit()).deny).toBe('Commits are off for this review: the "auto-commit" switch in the diff pane turns them on.')
  expect((await $.tool.call({ tool: 'Bash', command: 'git status' })).deny).toBeUndefined()
  expect(stored.get('recent')).toEqual({ '/repo': { target: { kind: 'worktree' }, baseRef: null, autoCommit: false } })

  // The setting comes back with the repository.
  expect(await run($, 'diff-explore', '.')).toBe('Opened working tree: 4 files, +7 −5 against origin/HEAD.')
  await ui.redraw()
  expect((await ui.find({ key: 'auto-commit' }))?.text).toBe('auto-commit: off')
  await ui.press({ key: 'auto-commit' })
  expect((await commit()).deny).toBeUndefined()
  await ui.unmount()
})

test(
  'the options set the base ref of a local target, the fold threshold and the inline rows',
  { options: { baseRef: 'develop', foldLines: 2, inlineRows: 12 } },
  async ($, on) => {
    const repo = sampleRepo()
    const opened: Record<string, unknown>[] = []
    await openSample($, on, { repo, opened, against: 'develop' })
    expect(repo.calls.some(line => line.endsWith('merge-base develop HEAD'))).toBe(true)
    expect(repo.calls.some(line => line.includes('rev-parse --verify'))).toBe(false)
    expect(opened[0]).toMatchObject({ id: 'explore', title: 'diff', rows: 12 })

    // Over two changed lines a file starts folded: LICENSE, with two, does not.
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ type: 'Button', key: 'fold:src-payments-client-ts' }))?.text).toBe('unfold')
    expect((await ui.find({ type: 'Button', key: 'fold:src-payments-retry-ts' }))?.text).toBe('unfold')
    expect((await ui.find({ type: 'Button', key: 'fold:LICENSE' }))?.text).toBe('fold')
    await ui.unmount()

    // A base ref typed after the target wins over the configured one.
    expect(await run($, 'diff-explore', '. main')).toBe('Opened working tree: 4 files, +7 −5 against main.')
  },
)

test('a refresh that fails says so in a toast, with the hint, and in the pane', async ($, on) => {
  const repo = sampleRepo()
  const toasts: string[] = []
  on('tool.call', { tool: 'Edit' }, (_, e) => edited(e))
  await openSample($, on, { repo, toasts })
  repo.fail = 'fatal: not a git repository (or any of the parent directories): .git'
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/payments/client.ts', old_string: 'a', new_string: 'b' })
  expect(toasts).toContain('Could not refresh the diff: not inside a git repository. Start Claude Code inside the repository.')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^Error: not inside a git repository/ })).toBeDefined()
  await ui.unmount()
})

test('a refresh that fails keeps the commit guard and the note while the switch reads off', async ($, on) => {
  const repo = sampleRepo()
  promptEnters(on)
  on('tool.call', { tool: 'Bash' }, () => ran())
  on('tool.call', { tool: 'Edit' }, (_, e) => edited(e))
  await openSample($, on, { repo })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'auto-commit' })
  expect((await contextOf($)).join('\n')).toContain('Do not commit in it')

  // git stops answering: the refresh after an Edit fails, and the pane says so.
  repo.fail = 'fatal: not a git repository (or any of the parent directories): .git'
  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/payments/client.ts', old_string: 'a', new_string: 'b' })
  await ui.redraw()
  expect(await ui.find({ type: 'Text', text: /^Error: not inside a git repository/ })).toBeDefined()

  // The switch still reads off, so a commit is still refused, and the
  // conversation keeps the note that says so: nothing new goes out.
  expect((await ui.find({ key: 'auto-commit' }))?.text).toBe('auto-commit: off')
  expect((await $.tool.call({ tool: 'Bash', command: 'git commit -m x' })).deny).toBe(
    'Commits are off for this review: the "auto-commit" switch in the diff pane turns them on.',
  )
  expect(await contextOf($)).toEqual([])
  await ui.unmount()
})

test('a patch the engine cuts at its cap is fetched per file; a file still cut says so in the pane', async ($, on) => {
  mock.clock(on)
  on('ui.status', () => ({ value: undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => cut(gitAnswer(e.argv), 100))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(await run($, 'diff-explore', '.')).toBe('Opened working tree: 1 file, +2 −1 against origin/HEAD.')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Box', text: /^M src\/client\.ts\s+\+2 −1 · too large to draw$/ })).toBeDefined()
  expect(await ui.findAll({ type: 'Code' })).toHaveLength(0)
  expect(await ui.find({ key: 'fold:src-client-ts' })).toBeUndefined()
  await ui.unmount()
})

test('a narrow pane wraps long lines: each gutter button is as tall as its line, headers break into rows', async ($, on) => {
  await openSample($, on)
  // 30 columns: the client.ts hunk's numbers have 2 digits, so its gutter is
  // 3 cells, the engine's prefix 5 and the code 22.
  const narrow = { ...PANE.props, bodyColumns: 30 }
  for (const surface of ['terminal'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface, props: narrow })
    expect((await ui.find({ type: 'Code' }))?.props.wrap).toBe('wrap')
    // '    return retry(() => charge(url, opts));' is 42 cells: two rows.
    const height = async (row: number) => (await ui.find({ key: `gutter:src-payments-client-ts:0:${row}` }))?.props.height
    expect(await height(0)).toBe(2)
    expect(await height(3)).toBe(2)
    expect(await height(4)).toBe(1)
    // The buttons move under the head, packed into rows of 30 cells with a
    // divider between two on a row. The head keeps the fold count beside it,
    // after a divider, and breaks in the 17 cells left; the file header
    // breaks beside its buttons.
    expect(await ui.find({ type: 'Text', text: '0/4 folded' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^working tree ·$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^head000 →$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^origin\/HEAD$/ })).toBeDefined()
    expect(await ui.find({ key: 'view' })).toBeDefined()
    const buttonRows = await Promise.all([0, 1, 2, 3].map(async i => (await ui.find({ key: `buttons:${i}` }))?.text))
    expect(buttonRows).toEqual(['fold all|unfold all', 'side-by-side: off', 'auto-commit: on', undefined])
    expect(await ui.find({ type: 'Box', text: /^src\/payments\/client$/ })).toBeDefined()
    expect(await ui.find({ type: 'Box', text: /^\.ts {2}\+3 −1$/ })).toBeDefined()
    // The path is cut over two rows, so each part is a Button of its own.
    const paths = (await ui.findAll({ type: 'Button' })).filter(button => button.key?.startsWith('path:src-payments-client-ts:'))
    expect(paths.map(path => [path.key, path.text])).toEqual([
      ['path:src-payments-client-ts:1', 'src/payments/client'],
      ['path:src-payments-client-ts:2', '.ts'],
    ])
    await ui.unmount()
  }
})

test('the side-by-side switch draws each change beside what it replaced, and is remembered', async ($, on) => {
  const toasts: string[] = []
  const stored = new Map<string, unknown>()
  on('store.get', (_, e) => ({ value: stored.get(e.key) }))
  on('store.set', (_, e) => {
    stored.set(e.key, e.value)

    return { value: undefined }
  })
  await openSample($, on, { toasts, withStore: false })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'view' }))?.text).toBe('side-by-side: off')

  await ui.press({ key: 'view' })
  expect((await ui.find({ key: 'view' }))?.text).toBe('side-by-side: on')
  expect(stored.get('view')).toBe('side-by-side')
  // client.ts's first hunk at 60 columns: each side 29 cells, its gutter 3,
  // the engine's prefix 5, so 21 cells of code. The deleted line beside the
  // two added ones: 3 rows left, 2 + 2 right, so the block is 4 rows.
  const block = async (b: number) => (await ui.find({ key: `block:hunk:src-payments-client-ts:0:${b}` }))?.props.height
  expect([await block(0), await block(1), await block(2)]).toEqual([2, 4, 1])
  const sources = (await ui.findAll({ type: 'Code' })).map(code => code.props.source)
  expect(sources).toContain('@@ -41,1 +41,0 @@\n-  if (!res.ok) throw new Error(res.status);')
  expect(sources).toContain('@@ -41,0 +41,2 @@\n+  if (!res.ok && retryable(res)) {\n+    return retry(() => charge(url, opts));')
  expect(sources).toContain('@@ -42,1 +42,1 @@\n   return res.json();')
  expect(sources).toContain('@@ -43,1 +43,1 @@\n   return res.json();')

  // Each side's gutter shows its own numbers and picks a range as before.
  expect((await ui.find({ key: 'line:old:src-payments-client-ts:0:1' }))?.text).toBe(' 41')
  expect((await ui.find({ key: 'line:new:src-payments-client-ts:0:3' }))?.text).toBe(' 42')
  await ui.press({ key: 'line:new:src-payments-client-ts:0:3' })
  expect((await ui.find({ key: 'line:new:src-payments-client-ts:0:3' }))?.text).toBe('▸42')
  await ui.press({ key: 'line:new:src-payments-client-ts:0:2' })
  expect(toasts).toEqual(['Added client.ts:41-42 to the refs'])
  await ui.unmount()

  // A later session starts side by side.
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const again = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await again.find({ key: 'view' }))?.text).toBe('side-by-side: on')
  await again.press({ key: 'view' })
  // Off again, a hunk is one Code once more.
  const unified = (await again.findAll({ type: 'Code' })).map(code => code.props.source)
  expect(unified.some(source => String(source).startsWith('@@ -40,3 +40,4 @@'))).toBe(true)
  await again.unmount()
})

test("a view stored as 'split' by an older version still starts side by side", async ($, on) => {
  on('store.get', (_, e) => ({ value: e.key === 'view' ? 'split' : undefined }))
  on('store.set', () => ({ value: undefined }))
  await openSample($, on, { withStore: false })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ key: 'view' }))?.text).toBe('side-by-side: on')
  await ui.unmount()
})

test('+file on a changed file adds the whole file, unchanged lines included', async ($, on) => {
  const toasts: string[] = []
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await openSample($, on, { toasts })
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'file+:src-payments-client-ts' })
  expect(toasts).toEqual(['Added client.ts:1-5, the whole file, to the refs'])
  await ui.unmount()
  const sent = await $.prompt.submit({ ...PROMPT, text: 'explain' })
  expect(sent.text).toContain('lines="1-5"')
  expect(sent.text).toContain("import { fetch } from './net';")
})



test('a side-by-side window whose bottom cuts through a hunk header that wraps draws none of that hunk\'s lines', async ($, on) => {
  await openSample($, on)
  const wide = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await wide.press({ key: 'view' })
  await wide.unmount()
  // 30 columns and 23 rows: client.ts's first hunk header wraps to two rows,
  // and the window ends on the first of them, before the hunk's lines.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: 30, scroll: { offset: 0, bodyRows: 23 } } })
  expect(await ui.find({ type: 'Text', text: '@@ -40,3 +40,4 @@ export' })).toBeDefined()
  const blocks = (await ui.findAll({ type: 'Box' })).filter(box => box.key?.startsWith('block:hunk:src-payments-client-ts:'))
  expect(blocks).toEqual([])
  await ui.unmount()
})

/** retry.ts gains a doc comment, its middle line 90 characters long, and
 * loses a block comment of two lines. */
const COMMENT_PATCH = [
  'diff --git a/src/retry.ts b/src/retry.ts',
  'index 1111111..2222222 100644',
  '--- a/src/retry.ts',
  '+++ b/src/retry.ts',
  '@@ -1,4 +1,5 @@',
  ' const sleep = 1',
  '+/**',
  '+ * The first call counts, so 5 means one call and then four retries, waiting between them.',
  '+ */',
  ' const MAX = 5',
  '-/* old',
  '-   note */',
  '',
].join('\n')

test('the lines a block comment runs through are drawn again by the engine as comment, over its own rows', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('ui.status', () => ({ value: undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => value(gitAnswer(e.argv, COMMENT_PATCH)))
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect((await $.command.run({ ...RUN, command: 'diff-explore', args: '.' })).text).toBe('Opened working tree: 1 file, +3 −2 against origin/HEAD.')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const long = ' * The first call counts, so 5 means one call and then four retries, waiting between them.'
  const overlays = async () =>
    (await ui.findAll({ type: 'Code' })).map(code => String(code.props.source)).filter(source => /^@@ -[01],[01] \+[01],[01] @@\n[-+ ](\/\*|`)/.test(source))

  // At 60 columns the gutter and the engine's prefix take 3 cells each, so
  // the text wraps in 54: the long line is two rows, each drawn again with
  // the comment's opener in front. Its first row is the hunk's third, the
  // closing line its fifth. The removed note is on the old side's comment.
  expect(await overlays()).toEqual([
    `@@ -0,0 +1,1 @@\n+/*${long.slice(0, 54)}`,
    `@@ -0,0 +1,1 @@\n+/*${long.slice(54)}`,
    '@@ -0,0 +1,1 @@\n+/* */',
    '@@ -1,1 +0,0 @@\n-/*   note */',
  ])
  const at = async (key: string) => {
    const props = (await ui.find({ type: 'Box', key }))?.props

    return [props?.top, props?.left, props?.width]
  }
  expect(await at('carry:2:0')).toEqual([2, 4, 54])
  expect(await at('carry:2:1')).toEqual([3, 4, 54])
  expect(await at('carry:3:0')).toEqual([4, 4, 54])
  expect(await at('carry:6:0')).toEqual([7, 4, 54])

  // Side by side each side wraps in 23 cells (29 a side, less 6), and only
  // the new side carries the doc comment and only the old the note.
  await ui.press({ key: 'view' })
  expect(await overlays()).toEqual([
    `@@ -0,0 +1,1 @@\n+/*${long.slice(0, 23)}`,
    `@@ -0,0 +1,1 @@\n+/*${long.slice(23, 46)}`,
    `@@ -0,0 +1,1 @@\n+/*${long.slice(46, 69)}`,
    `@@ -0,0 +1,1 @@\n+/*${long.slice(69)}`,
    '@@ -0,0 +1,1 @@\n+/* */',
    '@@ -1,1 +0,0 @@\n-/*   note */',
  ])
  await ui.unmount()
})

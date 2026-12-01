import { expect, test } from 'claude-code/testing'
import { briefText, briefTitle, isCodexStart, isOwnPageCall, jobLink, jobsFromPage, notifyCommand, notifyEvent, notifyText, parseMoved, parseNotify } from '../hooks/register'

const BAND = {
  plugin: 'codex-band',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 4, bodyColumns: 100 },
} as const

// onRun may return a string: that command's stdout. env holds environment variables besides HOME.
// opts.toasts collects every toast shown; opts.dirs(path) may name the folders a listed path holds.
type EngineOpts = { toasts?: string[]; dirs?: (path: string) => string[] | undefined }
function engine(on: Parameters<Parameters<typeof test>[1]>[1], jobs: object[] = [], onTool?: (e: Record<string, unknown>) => { text?: string; isError?: boolean } | void, onRun?: (argv: readonly string[], init?: { env?: Record<string, string> }) => string | void, store: Record<string, unknown> = {}, hasJobFiles = true, env: Record<string, string> = {}, opts: EngineOpts = {}) {
  on('store.get', (_, e) => ({ value: store[e.key] }))
  on('store.set', (_, e) => { store[e.key] = e.value; return { value: undefined } })
  on('store.delete', (_, e) => { delete store[e.key]; return { value: undefined } })
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/a' : env[e.name] }))
  on('fs.list', (_, e) => (!hasJobFiles ? { value: [] } : {
    value: (opts.dirs?.(e.path) ?? [/state$/.test(e.path) ? 'ws-0123456789abcdef' : 'codex-openai-codex'])
      .map(name => ({ name, kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false })),
  }))
  on('fs.exists', () => ({ value: true }))
  on('fs.read', () => ({ value: JSON.stringify({ jobs }) }))
  on('clock.every', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    const out = onRun?.(e.argv, (e as { init?: { env?: Record<string, string> } }).init)
    return { value: { exitCode: 0, stdout: typeof out === 'string' ? out : '', stderr: '' } }
  })
  on('ui.toast', (_, e) => { opts.toasts?.push(JSON.stringify(e)); return { value: undefined } })
  on('command.register', () => ({ value: { command: 'codex-band' } }))
  on('session.id', () => ({ value: 'me' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.call', (_, e) => ({ result: {}, text: 'version 1', ...(onTool?.(e as Record<string, unknown>) ?? {}) }))
  on('command.run', () => ({ text: 'engine' }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
}

const banded = async (ui: { find: (q: { type: 'Text'; text: RegExp }) => Promise<unknown> }) =>
  (await ui.find({ type: 'Text', text: /Codex/ })) != null

for (const surface of ['terminal', 'desktop'] as const) {
  test(`${surface}: hidden in a new chat, shown once a Codex hand-off is proposed`, async ($, on) => {
    engine(on)
    await $.session.start({ cwd: '/', surface, isInteractive: true })

    let ui = await $.ui.mount({ ...BAND, surface })
    expect(await banded(ui)).toBe(false)
    await ui.unmount()

    await $.tool.call({ tool: 'Bash', command: 'git status' })
    ui = await $.ui.mount({ ...BAND, surface })
    expect(await banded(ui)).toBe(false)
    await ui.unmount()

    await $.tool.call({ tool: 'Bash', command: 'node "/p/scripts/codex-companion.mjs" task --background "fix it"' })
    ui = await $.ui.mount({ ...BAND, surface })
    expect(await banded(ui)).toBe(true)
    await ui.press({ key: 'hide' })
    expect(await banded(ui)).toBe(false)
    await ui.unmount()
  })

  test(`${surface}: shown when this session has a Codex job`, async ($, on) => {
    const job = { id: 'j', status: 'completed', kindLabel: 'review', updatedAt: new Date().toISOString() }
    engine(on, [{ ...job, sessionId: 'me' }])
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await banded(ui)).toBe(true)
    await ui.unmount()
  })

  test(`${surface}: another session's job keeps it hidden; /codex-band shows it`, async ($, on) => {
    engine(on, [{ id: 'j', status: 'running', kindLabel: 'review', updatedAt: new Date().toISOString(), sessionId: 'other' }])
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    let ui = await $.ui.mount({ ...BAND, surface })
    expect(await banded(ui)).toBe(false)
    await ui.unmount()

    await $.command.run({ command: 'codex-band', args: '' })
    ui = await $.ui.mount({ ...BAND, surface })
    expect(await banded(ui)).toBe(true)
    await ui.unmount()
  })
}

test('the band skill and commands do not count as Codex work', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'claude plugin update codex-band@codex-infoband-forclaude' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await banded(ui)).toBe(false)
  await ui.unmount()
})

const NEW_PAGE = 'https://claude.ai/artifact/NewPage123'
const MINE = 'https://claude.ai/artifact/Mine456'
const runningJob = () => ({ id: 'review-1', status: 'running', kindLabel: 'review', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sessionId: 'me' })

test("first Codex job: no page yet, so one is created (asking as usual) and the job logged on it", async ($, on) => {
  const calls: Record<string, unknown>[] = []
  engine(on, [runningJob(), { ...runningJob(), id: 'review-2', sessionId: 'other' }], e => {
    calls.push(e)
    if (e.tool === 'Artifact' && e.action === 'list') return { text: '- (mine) Codex Requests — https://claude.ai/artifact/SomeoneElses — updated' }
    if (e.tool === 'Artifact' && e.action === 'publish') return { text: `Published page at ${NEW_PAGE} (Version 1)` }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.unmount()

  // The similarly named page is not taken for this mod's own.
  expect(calls.find(c => c.action === 'publish')).toMatchObject({ title: 'Codex Band Requests', capabilities: { db: { rules: [{ path: 'requests', read: 'view', write: 'owner' }, { path: 'settings', read: 'view', write: 'owner' }] } } })
  const writes = calls.filter(c => c.tool === 'ArtifactData' && c.action !== 'get')
  expect(writes.map(w => `${w.action} ${w.collection}`)).toEqual(['set requests'])
  expect(writes[0]).toMatchObject({ action: 'set', url: NEW_PAGE, collection: 'requests', doc_id: 'review-1', data: { kind: 'review', status: 'running' } })
})

test("a page of the person's with this mod's title is adopted, nothing created", async ($, on) => {
  const calls: Record<string, unknown>[] = []
  engine(on, [runningJob()], e => {
    calls.push(e)
    if (e.tool === 'Artifact' && e.action === 'list') return { text: `- (mine) Other — https://claude.ai/artifact/Nope — updated
- (mine) Codex Band Requests — ${MINE} — updated 2026-11-08` }
  })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  expect(calls.some(c => c.action === 'publish')).toBe(false)
  expect(calls.find(c => c.tool === 'ArtifactData')).toMatchObject({ url: MINE, doc_id: 'review-1' })
})

test('a remembered page is used without listing', async ($, on) => {
  const calls: Record<string, unknown>[] = []
  engine(on, [runningJob()], e => { calls.push(e) }, undefined, { pageUrl: MINE })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  expect(calls.some(c => c.tool === 'Artifact')).toBe(false)
  expect(calls.find(c => c.tool === 'ArtifactData')).toMatchObject({ url: MINE })
})

test('the mod pre-approves only its own page rows and its artifact listing, never creating a page', () => {
  expect(isOwnPageCall('ArtifactData', { action: 'set', url: MINE, collection: 'requests' }, MINE)).toBe(true)
  expect(isOwnPageCall('ArtifactData', { action: 'delete', url: MINE, collection: 'requests' }, MINE)).toBe(false)
  expect(isOwnPageCall('ArtifactData', { action: 'set', url: NEW_PAGE, collection: 'requests' }, MINE)).toBe(false)
  expect(isOwnPageCall('ArtifactData', { action: 'set', url: MINE, collection: 'other' }, MINE)).toBe(false)
  expect(isOwnPageCall('ArtifactData', { action: 'set', url: MINE, collection: 'requests' }, null)).toBe(false)
  expect(isOwnPageCall('Artifact', { action: 'list' }, null)).toBe(true)
  expect(isOwnPageCall('Artifact', { action: 'publish' }, null)).toBe(false)
  expect(isOwnPageCall('Artifact', { action: 'delete', url: MINE }, MINE)).toBe(false)
})

for (const [minutes, isUp] of [[undefined, false], [0, true], [120, true]] as const) {
  test(`auto-hide: this session's job finished an hour ago, hide after ${minutes ?? 'the default 10'} min -> ${isUp ? 'up' : 'hidden'}`, async ($, on) => {
    const hourAgo = new Date(Date.now() - 3600e3).toISOString()
    const store: Record<string, unknown> = minutes === undefined ? {} : { autoHideMinutes: minutes }
    engine(on, [{ id: 'j', status: 'completed', kindLabel: 'review', updatedAt: hourAgo, sessionId: 'me' }], undefined, undefined, store)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect(await banded(ui)).toBe(isUp)
    await ui.unmount()
  })
}

test('auto-hide never hides while a job runs', async ($, on) => {
  engine(on, [{ id: 'r', status: 'running', kindLabel: 'task', updatedAt: new Date().toISOString(), sessionId: 'me' }])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await banded(ui)).toBe(true)
  await ui.unmount()
})

test("while the band is up, what the mods beneath draw stays, under it", async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'codex-band', args: '' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await banded(ui)).toBe(true)
  expect(((await ui.find({ type: 'Text', text: /engine/ })) as { text?: string } | null)?.text).toBe('engine')
  await ui.unmount()
})

test("a logged job links its Codex chat", async ($, on) => {
  const calls: Record<string, unknown>[] = []
  engine(on, [{ ...runningJob(), threadId: 'thr-1' }], e => { calls.push(e) }, undefined, { pageUrl: MINE })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  expect(calls.find(c => c.tool === 'ArtifactData' && c.action === 'set')).toMatchObject({ data: { threadId: 'thr-1', codexUrl: 'codex://threads/thr-1' } })
})

for (const [title, expected] of [['Jupiter perf', 'Jupiter perf'], ['', 'Measure the Saturn stop']] as const) {
  test(`a logged job records the Claude task that raised it: ${title ? 'its title' : 'no title, so its first prompt'}`, async ($, on) => {
    const calls: Record<string, unknown>[] = []
    engine(on, [runningJob()], e => { calls.push(e) }, undefined, { pageUrl: MINE })
    on('classic.UserPromptSubmit', () => ({}))
    await $.classic.UserPromptSubmit({ prompt: 'Measure the Saturn stop\nwith the GPU', ...(title ? { session_title: title } : {}) })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
    expect(calls.find(c => c.tool === 'ArtifactData' && c.action === 'set')).toMatchObject({ data: { claudeSession: 'me', claudeTask: expected } })
  })
}

test('the worker-limits note reaches the model once Codex comes up, not before', async ($, on) => {
  engine(on)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('prompt.compose', () => ({ sections: [] }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const input = { model: 'm', promptModel: 'm', surfaces: ['desktop' as const], tools: [], outputStyle: { name: 'default', isKeepingCodingInstructions: true }, traits: [] }
  const ids = async () => (await $.prompt.compose(input as never)).sections.map(s => s.id)
  await $.prompt.submit({ text: 'fix the flaky test', wait: false })
  expect(await ids()).toEqual([])
  await $.prompt.submit({ text: 'hand the timing work to Codex', wait: false })
  expect(await ids()).toEqual(['codex-band-worker-limits'])
})

test('page rows read as jobs: finished is completed, a long-silent running row is stalled', () => {
  const now = Date.parse('2026-11-08T12:00:00Z')
  const text = [
    '=== BEGIN ARTIFACT DB x ===',
    JSON.stringify({ id: 'a', data: { kind: 'review', status: 'finished', sentAt: '2026-11-08T11:00:00Z', finishedAt: '2026-11-08T11:10:00Z', thread: 'repo-one' } }),
    JSON.stringify({ id: 'b', data: { kind: 'task', status: 'running', sentAt: '2026-11-08T11:50:00Z' } }),
    JSON.stringify({ id: 'c', data: { kind: 'task', status: 'running', sentAt: '2026-11-07T11:50:00Z' } }),
    '=== END ARTIFACT DB x ===',
  ].join('\n')
  const jobs = jobsFromPage(text, now)
  expect(jobs.map(j => `${j.id} ${j.status}`)).toEqual(['a completed', 'b running', 'c stalled'])
  expect(jobs[0]).toMatchObject({ workspace: 'repo-one', updatedAt: '2026-11-08T11:10:00Z' })
})

test('cloud session (no Codex job files): the band shows the page rows once a desktop hand-off is sent, and Stop points to the desktop', async ($, on) => {
  const runs: string[][] = []
  const row = JSON.stringify({ id: 'r1', data: { kind: 'review', status: 'running', sentAt: new Date().toISOString(), thread: 'repo-one' } })
  engine(on, [], e => (e.tool === 'ArtifactData' && e.action === 'list' ? { text: `1 document\n${row}\n` } : undefined), argv => { runs.push([...argv]) }, { pageUrl: MINE }, false)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  let ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await banded(ui)).toBe(false)
  await ui.unmount()

  await $.tool.call({ tool: 'SendMessage', to: 'desktop', message: 'Please run /codex:rescue --background the brief' })
  ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /running/ }) as { text?: string } | null)?.text).toBe('Codex review running')
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  expect(runs.some(a => a.includes('cancel'))).toBe(false)
  await ui.unmount()
})

test('Stop cancels the running job only on the confirming press; Details opens the page', async ($, on) => {
  const job = { id: 'task-9', status: 'running', kindLabel: 'task', updatedAt: new Date().toISOString(), sessionId: 'me', workspaceRoot: '/work/w' }
  const runs: string[][] = []
  engine(on, [job], undefined, argv => { runs.push([...argv]) }, { pageUrl: MINE })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'codex-band', args: '' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })

  await ui.press({ key: 'stop' })
  expect(runs.some(a => a.includes('cancel'))).toBe(false)
  await ui.press({ key: 'stop' })
  const cancel = runs.find(a => a.includes('cancel'))
  expect(cancel?.slice(2)).toEqual(['cancel', 'task-9', '--cwd', '/work/w', '--json'])

  await ui.press({ key: 'details' })
  expect(runs.some(a => a.includes(MINE))).toBe(true)
  await ui.unmount()
})

test("another session's running job: shown as such, and Stop never cancels it", async ($, on) => {
  const job = { id: 'task-x', status: 'running', kindLabel: 'task', updatedAt: new Date().toISOString(), sessionId: 'other', workspaceRoot: '/work/w' }
  const runs: string[][] = []
  const toasts: string[] = []
  engine(on, [job], undefined, argv => { runs.push([...argv]) }, { pageUrl: MINE }, true, {}, { toasts })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'codex-band', args: '' })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(((await ui.find({ type: 'Text', text: /another session/ })) as { text?: string } | null)?.text).toContain('(another session)')
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  expect(runs.some(a => a.includes('cancel'))).toBe(false)
  expect(toasts.some(t => t.includes('belongs to another Claude session'))).toBe(true)
  await ui.unmount()
})

test("with another session's job also running, Stop still cancels this session's own job on the second press", async ($, on) => {
  const now = new Date().toISOString()
  const other = { id: 'task-x', status: 'running', kindLabel: 'task', updatedAt: now, sessionId: 'other', workspaceRoot: '/work/o' }
  const mine = { id: 'task-9', status: 'running', kindLabel: 'task', updatedAt: now, sessionId: 'me', workspaceRoot: '/work/w' }
  const runs: string[][] = []
  engine(on, [other, mine], undefined, argv => { runs.push([...argv]) }, { pageUrl: MINE })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'stop' })
  expect(runs.some(a => a.includes('cancel'))).toBe(false)
  await ui.press({ key: 'stop' })
  expect(runs.filter(a => a.includes('cancel')).map(a => a.slice(2))).toEqual([['cancel', 'task-9', '--cwd', '/work/w', '--json']])
  await ui.unmount()
})

test('Stop uses the newest Codex plugin version, compared as numbers (1.10.0 over 1.9.0)', async ($, on) => {
  const job = { id: 'task-9', status: 'running', kindLabel: 'task', updatedAt: new Date().toISOString(), sessionId: 'me', workspaceRoot: '/work/w' }
  const runs: string[][] = []
  const dirs = (path: string) => (/[\\/]codex[\\/]?$/.test(path) ? ['1.9.0', '1.10.0', '1.2.3'] : undefined)
  engine(on, [job], undefined, argv => { runs.push([...argv]) }, { pageUrl: MINE }, true, {}, { dirs })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'stop' })
  await ui.press({ key: 'stop' })
  expect(runs.find(a => a.includes('cancel'))?.[1]).toBe('/home/a/.claude/plugins/cache/codex-openai-codex/codex/1.10.0/scripts/codex-companion.mjs')
  await ui.unmount()
})

test('the brief written to the page: no local path, flags or environment assignments, every line kept, capped', () => {
  const command = 'CODEX_TOKEN=abc123 node "C:\\Users\\someone\\.claude\\plugins\\cache\\openai-codex\\codex\\1.0.0\\scripts\\codex-companion.mjs" task --background --write --model gpt-5 "Fix the login race\nThen run npm test"'
  const text = briefText(command)
  expect(text).toBe('Fix the login race\nThen run npm test')
  expect(text).not.toContain('Users')
  expect(text).not.toContain('--')
  expect(text).not.toContain('abc123')
  expect(briefText('FOO=bar BAZ="a b" codex exec "do it"')).toBe('do it')
  expect(briefText('node /p/codex-companion.mjs task --write "Review with --strict mode on" --json')).toBe('Review with --strict mode on')
  expect(briefText('/codex:rescue --background check the --base flag')).toBe('check the --base flag')
  const long = briefText(`node /p/codex-companion.mjs task "${'x'.repeat(3000)}"`)
  expect(long.length).toBe(1500)
  expect(long.endsWith('…')).toBe(true)
  expect(briefText('node /p/codex-companion.mjs task "short"')).toBe('short')
})

test('a moved page: its settings pointer is read, the mod switches to the new home and Details opens its tab', async ($, on) => {
  const NEW = 'https://claude.ai/artifact/Board789'
  const job = { id: 'task-9', status: 'running', kindLabel: 'task', updatedAt: new Date().toISOString(), sessionId: 'me', workspaceRoot: '/work/w' }
  const runs: string[][] = []
  const store: Record<string, unknown> = { pageUrl: MINE }
  const asked: string[] = []
  engine(on, [job], e => {
    if (e.tool === 'ArtifactData' && e.collection === 'settings') {
      asked.push(String(e.url))
      return { text: e.url === MINE ? `{"movedTo": "${NEW}", "movedHash": "codex-", "autoHideMinutes": 10}` : '{"autoHideMinutes": 25}' }
    }
  }, argv => { runs.push([...argv]) }, store)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'codex-band', args: '' })
  for (let i = 0; i < 50 && store.autoHideMinutes !== 25; i++) await new Promise(r => setTimeout(r, 10))
  expect(asked[0]).toBe(MINE)
  expect(asked).toContain(NEW)
  expect(store.pageUrl).toBe(NEW)
  expect(store.pageHashPrefix).toBe('codex-')
  expect(store.autoHideMinutes).toBe(25)
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'details' })
  expect(runs.some(a => a.includes(`${NEW}#codex`))).toBe(true)
  await ui.unmount()
})

test('moved pointer: only a claude.ai artifact address is followed', () => {
  expect(parseMoved('{"movedTo":"https://claude.ai/artifact/Ro7Ab-c_1","movedHash":"codex-"}')).toEqual({ url: 'https://claude.ai/artifact/Ro7Ab-c_1', prefix: 'codex-' })
  expect(parseMoved('{"movedTo":"https://claude.ai/artifact/Ro7"}')).toEqual({ url: 'https://claude.ai/artifact/Ro7', prefix: '' })
  expect(parseMoved('{"movedTo":"https://evil.example/x"}')).toBe(null)
  expect(parseMoved('{"autoHideMinutes": 10}')).toBe(null)
  expect(jobLink('https://claude.ai/artifact/Ro7', 'task-1', 'codex-')).toBe('https://claude.ai/artifact/Ro7#codex-task-1')
})

test('pop-ups: which status changes earn one', () => {
  expect(notifyEvent(undefined, 'queued')).toBe('started')
  expect(notifyEvent(undefined, 'running')).toBe('started')
  expect(notifyEvent('queued', 'running')).toBe(null)
  expect(notifyEvent('running', 'completed')).toBe('finished')
  expect(notifyEvent(undefined, 'completed')).toBe('finished')
  expect(notifyEvent('running', 'failed')).toBe('failed')
  expect(notifyEvent('running', 'stalled')).toBe('stalled')
  expect(notifyEvent('running', 'cancelled')).toBe(null)
  expect(notifyEvent('completed', 'completed')).toBe(null)
})

test('pop-up text: short context, the brief, the task and how long it took', () => {
  const now = Date.parse('2026-11-20T18:00:00Z')
  const job = { id: 'task-1', kind: 'review', summary: 'Found 2 issues:\n- a race in sync', status: 'completed', phase: null, createdAt: '2026-11-20T17:56:00Z', startedAt: '2026-11-20T17:56:00Z', updatedAt: null, completedAt: '2026-11-20T18:00:00Z', workspace: 'my-repo', workspaceRoot: null, sessionId: 'me', threadId: null }
  const command = 'node "/p/codex-companion.mjs" task --background --write "Review PR #42 for the login change"'
  expect(briefTitle(command)).toBe('Review PR #42 for the login change')
  const started = notifyText('started', { ...job, status: 'running', completedAt: null }, command, 'Tidy the docs', now)
  expect(started.title).toBe('Codex review · PR #42 started')
  expect(started.body).toBe('Review PR #42 for the login change\nFrom: Tidy the docs · my-repo')
  const done = notifyText('finished', job, command, 'Tidy the docs', now)
  expect(done.title).toBe('Codex review · PR #42 finished · 4 min')
  expect(done.body.split('\n')[0]).toBe('Found 2 issues: - a race in sync')
  expect(notifyText('failed', { ...job, summary: null, phase: 'model not available' }, '', '', now).body).toBe('model not available\nFrom: a Claude task · my-repo')
})

test('pop-up command: Windows toast links the row, macOS uses osascript arguments, others none', () => {
  const link = jobLink('https://claude.ai/artifact/Mine456', 'task-1')
  expect(link).toBe('https://claude.ai/artifact/Mine456#task-1')
  const win = notifyCommand('windows', 'Codex <review> started', 'Fix "this" & that\nFrom: x', link)!
  expect(win.argv[0]).toBe('powershell.exe')
  expect(win.argv.join(' ')).not.toContain('Fix')
  expect(win.env.CODEX_BAND_TOAST).toContain('launch="https://claude.ai/artifact/Mine456#task-1"')
  expect(win.env.CODEX_BAND_TOAST).toContain('<text>Codex &lt;review&gt; started</text><text>Fix &quot;this&quot; &amp; that</text>')
  expect(win.env.CODEX_BAND_TOAST).toContain('content="Open details"')
  const mac = notifyCommand('macos', 'T', 'a\nb', link)!
  expect(mac.argv.slice(-2)).toEqual(['T', 'a · b'])
  expect(notifyCommand('linux', 'T', 'b', link)).toBe(null)
  expect(notifyCommand('wsl', 'T', 'b', link)).toBe(null)
})

test('pop-up settings: read from the page, defaults for what it lacks', () => {
  expect(parseNotify('{}')).toEqual({ on: true, started: true, finished: true, failed: true, stalled: true, longMinutes: 0 })
  expect(parseNotify('{"notifyOn": false, "notifyStarted":false, "notifyLongMinutes": 30}')).toMatchObject({ on: false, started: false, finished: true, longMinutes: 30 })
})

for (const [label, pageSettings, expected] of [
  ['on by default', '{}', 1],
  ['off on the page', '{"notifyOn": false}', 0],
  ['started switched off', '{"notifyStarted": false}', 0],
] as const) {
  test(`Windows: a new job of this session pops up once, with its row written (${label})`, async ($, on) => {
    const toasts: Record<string, string>[] = []
    const calls: Record<string, unknown>[] = []
    engine(on, [runningJob()], e => {
      calls.push(e)
      if (e.tool === 'ArtifactData' && e.collection === 'settings') return { text: pageSettings }
    }, (argv, init) => { if (argv[0] === 'powershell.exe') toasts.push(init?.env ?? {}) }, { pageUrl: MINE, notify: parseNotify(pageSettings) }, true, { OS: 'Windows_NT' })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
    expect(calls.some(c => c.tool === 'ArtifactData' && c.action === 'set')).toBe(true)
    expect(toasts.length).toBe(expected)
    if (expected) expect(toasts[0]?.CODEX_BAND_TOAST).toContain(`${MINE}#review-1`)
  })
}

test('Windows: a job still pops up when there is no requests page', async ($, on) => {
  const toasts: Record<string, string>[] = []
  const calls: Record<string, unknown>[] = []
  engine(on, [runningJob()], e => { calls.push(e); if (e.tool === 'Artifact') return { text: '', isError: true } }, (argv, init) => { if (argv[0] === 'powershell.exe') toasts.push(init?.env ?? {}) }, {}, true, { OS: 'Windows_NT' })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  expect(calls.some(c => c.tool === 'ArtifactData')).toBe(false)
  expect(toasts.length).toBe(1)
  expect(toasts[0]?.CODEX_BAND_TOAST).not.toContain('launch=')
})

test('macOS: found with uname, the pop-up goes through osascript', async ($, on) => {
  const runs: string[][] = []
  engine(on, [runningJob()], undefined, argv => { runs.push([...argv]); return argv[0] === 'uname' ? 'Darwin\n' : undefined }, { pageUrl: MINE })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  expect(runs.filter(a => a[0] === 'osascript').length).toBe(1)
})

test('the brief is the command that started the job, not a later status check', async ($, on) => {
  const calls: Record<string, unknown>[] = []
  engine(on, [runningJob()], e => { calls.push(e) }, undefined, { pageUrl: MINE })
  await $.tool.call({ tool: 'Bash', command: 'node "/p/scripts/codex-companion.mjs" task --background "Review PR #42"' })
  await $.tool.call({ tool: 'Bash', command: 'node "/p/scripts/codex-companion.mjs" status --json' })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  const set = calls.find(c => c.tool === 'ArtifactData' && c.action === 'set') as { data?: { brief?: string } } | undefined
  expect(set?.data?.brief).toContain('Review PR #42')
})

test('job-starting Codex calls: task, review and Codex skills, not status, result, cancel or setup', () => {
  const bash = (command: string) => ({ tool: 'Bash', command })
  expect(isCodexStart(bash('node "/p/codex-companion.mjs" task --background "x"'))).toBe(true)
  expect(isCodexStart(bash('node /p/codex-companion.mjs review --base main'))).toBe(true)
  expect(isCodexStart(bash('node /p/codex-companion.mjs adversarial-review'))).toBe(true)
  expect(isCodexStart(bash('codex exec "fix it"'))).toBe(true)
  for (const sub of ['status', 'result', 'cancel', 'setup']) expect(isCodexStart(bash(`node /p/codex-companion.mjs ${sub} --json`))).toBe(false)
  expect(isCodexStart({ tool: 'Skill', skill: 'codex:rescue' })).toBe(true)
  expect(isCodexStart({ tool: 'Skill', skill: 'codex:status' })).toBe(false)
  expect(isCodexStart(bash('git status'))).toBe(false)
})

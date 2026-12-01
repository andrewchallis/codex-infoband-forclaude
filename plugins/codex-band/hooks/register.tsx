import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { CodexJob, CodexSnapshot, JobBriefs, LoggedRows, NotifiedJobs } from '../types'

// Shows above the prompt what Codex is doing, read from the Codex plugin's own
// job records (<home>/.claude/plugins/data/<codex plugin>/state/<workspace>/state.json),
// plus a link to the person's Codex requests page. Hidden until the session involves
// Codex: a Codex tool call or command, or a Codex job this session started.
// Each Codex job this session starts is also logged on that page, which the mod finds
// or creates the first time it has a job to log.
const PAGE_TITLE = 'Codex Band Requests'
const PAGE_RULES = { db: { rules: [{ path: 'requests', read: 'view', write: 'owner' }, { path: 'settings', read: 'view', write: 'owner' }] } }
const PAGE_CONTRACT = '0.2.96'
const STORE_URL = 'pageUrl'
// Set when the page has moved into another page as one of its tabs: the start of each row's #link there (e.g. "codex-").
const STORE_PREFIX = 'pageHashPrefix'
const STORE_LOCK = 'pageCreatingAt'
// The page's "hide the bar after Codex is idle for" setting, in minutes (0: never), cached across sessions.
const STORE_HIDE = 'autoHideMinutes'
const DEFAULT_HIDE_MINUTES = 10
const SETTINGS_EVERY_MS = 10 * 60 * 1000
const LOCK_MS = 10 * 60 * 1000
const COLLECTION = 'requests'
const EMPTY: CodexSnapshot = { found: false, isFromPage: false, jobs: [], checkedAt: 0 }
// Where no Codex job files exist (a cloud session), the band shows the page's rows instead, read this often.
const PAGE_READ_EVERY_MS = 30000
let lastPageReadAt = 0
let pageJobs: CodexJob[] = []
const snapshot = atom({ plugin: 'codex-band', key: 'snapshot' } as const, EMPTY, { shape: 'snapshot-6' })
const isHidden = atom({ plugin: 'codex-band', key: 'isHidden' } as const, false)
const isShown = atom({ plugin: 'codex-band', key: 'isShown' } as const, false)
// When something last brought the band up, so a band shown for a hand-off isn't hidden at once.
const shownAt = atom({ plugin: 'codex-band', key: 'shownAt' } as const, 0)
const isPulseOn = atom({ plugin: 'codex-band', key: 'isPulseOn' } as const, false)
const logged = atom({ plugin: 'codex-band', key: 'logged' } as const, {} as LoggedRows, { shape: 'logged-1' })
// Each own job's brief, taken from the job-starting command when the job first shows up, so later Codex calls don't change it.
const briefs = atom({ plugin: 'codex-band', key: 'briefs' } as const, {} as JobBriefs, { shape: 'briefs-1' })
// The status each own job last popped up for, kept apart from the page rows so pop-ups work without the page.
const notified = atom({ plugin: 'codex-band', key: 'notified' } as const, {} as NotifiedJobs, { shape: 'notified-1' })
const lastCommand = atom({ plugin: 'codex-band', key: 'lastCommand' } as const, '')
// Set once Codex comes up in the session, so the worker-limits note reaches the model before it writes a brief.
const isCodexTopic = atom({ plugin: 'codex-band', key: 'isCodexTopic' } as const, false)
// The Claude task's name for the page: its session title, else the start of its first prompt.
const taskTitle = atom({ plugin: 'codex-band', key: 'taskTitle' } as const, '')
// The job whose Stop was pressed once and waits for the confirming press, with when.
const stopArmed = atom({ plugin: 'codex-band', key: 'stopArmed' } as const, { id: '', at: 0 })
const ARM_MS = 10000
let rescan: () => Promise<void> = async () => {}
// One find-or-create attempt per session, so a declined prompt is not asked again every scan.
let hasTriedPage = false

// What a Codex plugin worker can and can't do, so the briefs Claude writes are ones it can finish.
export const WORKER_LIMITS = 'Codex workers started through the Codex plugin (/codex:rescue, task, review) run with approval policy "never" and a read-only sandbox (workspace-write only with --write). They have no thread-messaging tools, so they cannot contact other chats or a coordinator, and they cannot do anything that needs an approval, such as posting to GitHub or publishing a report. Brief them with work they can finish with local files and commands, ask for the result in their final message, and do any messaging, posting or publishing yourself. Follow up on Codex work with `task --resume` (it continues the latest Codex task chat for this repository) rather than starting a new chat. Write each brief for a stranger, since Codex sees only the brief: first line the outcome, then the files it may change and the ones it must not, the exact check command it must pass, what is out of scope (usually commits, pushes, new packages, and test edits unless the task is the tests), and ask it to end with DONE or FAILED: <reason>. The brief goes to OpenAI, so leave out keys, tokens and personal details. Codex saying DONE is a claim, not a result: run its check yourself and read its whole diff before using it, and reject edits outside the allowed files, removed, skipped or weakened tests, new packages and silenced warnings. For a review, weigh its arguments, not its verdict. A job that ends on a usage limit, a sign-in problem, a timeout or an empty result gave no answer: report it as that, never as a pass or a clean review, and do not retry it in a loop; tell the user when Codex needs a fresh sign-in.'

// A job the Codex plugin never closed (its process died) stays 'running' forever.
const STALE_MS = 2 * 60 * 60 * 1000
const active = (job: CodexJob) => job.status === 'queued' || job.status === 'running'

// The Codex plugin's companion script, the codex CLI, Codex skills and the Codex subagent.
const CODEX_SHELL = /codex-companion|\bcodex(\.exe)?\s+(exec|review|resume|apply)\b/i
const CODEX_NAME = /(^|:)codex(?!-band\b)|astra-review/i

function field(e: object, k: string) {
  const v = (e as Record<string, unknown>)[k]
  return typeof v === 'string' ? v : ''
}

// A Codex call that starts a job, so its text is that job's brief. Status, result, cancel and setup calls start none.
const CODEX_START_SHELL = /codex-companion(?:\.mjs)?["']?\s+(task|review|adversarial-review|rescue)\b|\bcodex(\.exe)?\s+(exec|review)\b/i
const CODEX_NOT_START = /(^|[:/-])(status|result|cancel|setup)$/i

export function isCodexStart(e: object) {
  if (!isCodexCall(e)) return false
  const tool = field(e, 'tool')
  if (tool === 'Bash' || tool === 'PowerShell') return CODEX_START_SHELL.test(field(e, 'command'))
  if (tool === 'Skill') return !CODEX_NOT_START.test(field(e, 'skill'))
  return tool === 'Agent'
}

function isCodexCall(e: object) {
  const tool = field(e, 'tool')
  if (tool === 'Bash' || tool === 'PowerShell') return CODEX_SHELL.test(field(e, 'command'))
  if (tool === 'Skill') return CODEX_NAME.test(field(e, 'skill'))
  if (tool === 'Agent') return /codex/i.test(field(e, 'subagent_type'))
  if (tool === 'SendMessage') return /\/codex:/i.test(field(e, 'message'))
  return false
}

async function storedPage($: EngineInterface) {
  const url = await $.store.get(STORE_URL)
  return typeof url === 'string' && url ? url : null
}

async function storedPrefix($: EngineInterface) {
  const p = await $.store.get(STORE_PREFIX)
  return typeof p === 'string' && /^[a-z][a-z0-9-]*-$/.test(p) ? p : ''
}

// A page that has moved names its new home in its settings document: {"movedTo": "<artifact url>", "movedHash": "codex-"}.
// The new home holds the same collections, so the mod simply follows the pointer and keeps working there.
export function parseMoved(text: string): { url: string; prefix: string } | null {
  const to = /"movedTo"\s*:\s*"(https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]+)"/.exec(text)
  if (!to) return null
  const h = /"movedHash"\s*:\s*"([a-z][a-z0-9-]*-)"/.exec(text)
  return { url: to[1], prefix: h ? h[1] : '' }
}

// Pre-approved: this mod's own reads and writes to its page's requests list, and its own artifact listing.
// Creating the page is left to the usual permission prompt.
export function isOwnPageCall(tool: string, input: unknown, url: string | null) {
  const i = (input ?? {}) as Record<string, unknown>
  if (tool === 'Artifact') return i.action === 'list' && !i.url
  if (i.collection === 'settings') return Boolean(url) && i.url === url && i.action === 'get' && i.doc_id === 'page'
  return Boolean(url) && i.url === url && i.collection === COLLECTION && ['get', 'list', 'set', 'update'].includes(String(i.action))
}

const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9_-]+/

// The page's address: remembered, else a page of the person's with this mod's title, else a new one.
export async function ensurePage($: EngineInterface, mayCreate = true) {
  const known = await storedPage($)
  if (known || hasTriedPage) return known
  hasTriedPage = true
  const lockedAt = Number(await $.store.get(STORE_LOCK)) || 0
  if (Date.now() - lockedAt < LOCK_MS) return null // another session is creating it
  try {
    const listed: Call = await $.tool.call({ tool: 'Artifact', action: 'list', scope: 'mine', limit: 200 })
    const line = (listed.text ?? '').split('\n').find(l => l.includes(` ${PAGE_TITLE} — `))
    let url = line ? ARTIFACT_URL.exec(line)?.[0] ?? null : null
    if (!url && !mayCreate) hasTriedPage = false
    if (!url && mayCreate) {
      await $.store.set(STORE_LOCK, Date.now())
      const made: Call = await $.tool.call({
        tool: 'Artifact', action: 'publish', file_path: `${$.plugin.root}/page/index.html`, title: PAGE_TITLE,
        icon: 'list', description: 'Every Codex review or task a Claude session sends, its findings and what was done about them.',
        capabilities: PAGE_RULES, contract: PAGE_CONTRACT,
      })
      await $.store.delete(STORE_LOCK)
      url = failed(made) ? null : ARTIFACT_URL.exec(made.text ?? '')?.[0] ?? null
      if (url) $.ui.toast(`Created your ${PAGE_TITLE} page.`)
    }
    if (url) await $.store.set(STORE_URL, url)
    return url
  } catch {
    return null // no Artifact tool here (not signed in to claude.ai), or the call was refused
  }
}

// Opens the page in the person's browser, so Requests can be a real Button beside Stop and Hide.
async function openPage($: EngineInterface) {
  const page = await storedPage($)
  if (!page) return $.ui.toast(`Your ${PAGE_TITLE} page is created with this session's first Codex job.`)
  const prefix = await storedPrefix($)
  const url = prefix ? `${page}#${prefix.slice(0, -1)}` : page
  const isWindows = (await $.env.get('OS')) === 'Windows_NT'
  const argv = isWindows ? ['rundll32', 'url.dll,FileProtocolHandler', url] : ['open', url]
  try {
    const r = await $.process.run(argv)
    if (r.exitCode === 0 || isWindows) return
    await $.process.run(['xdg-open', url])
  } catch {
    $.ui.toast(`Couldn't open the page: ${url}`)
  }
}

// The Codex plugin's own cancel: interrupts the Codex turn, ends its process and marks the job cancelled.
async function stopJob($: EngineInterface, job: CodexJob) {
  const home = ((await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || '').replace(/\\/g, '/')
  const cache = `${home}/.claude/plugins/cache`
  let script = ''
  try {
    for (const market of (await $.fs.list(cache)).filter(d => d.kind === 'dir' && /codex/i.test(d.name))) {
      const root = `${cache}/${market.name}/codex`
      if (!(await $.fs.exists(root))) continue
      const versions = (await $.fs.list(root)).filter(d => d.kind === 'dir').map(d => d.name)
      versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      for (const v of versions.reverse()) {
        const candidate = `${root}/${v}/scripts/codex-companion.mjs`
        if (await $.fs.exists(candidate)) { script = candidate; break }
      }
      if (script) break
    }
  } catch { /* no plugin cache: reported below */ }
  if (!script || !job.workspaceRoot) {
    $.ui.toast("Couldn't find the Codex plugin to stop this job. Try /codex:cancel in its thread.")
    return
  }
  try {
    const r = await $.process.run(['node', script, 'cancel', job.id, '--cwd', job.workspaceRoot, '--json'], { cwd: job.workspaceRoot })
    $.ui.toast(r.exitCode === 0 ? `Stopped Codex ${job.kind} in ${job.workspace}.` : `Codex didn't stop: ${(r.stderr || r.stdout).trim().slice(0, 200)}`)
  } catch (err) {
    $.ui.toast(`Codex didn't stop: ${String(err).slice(0, 200)}`)
  }
  await rescan()
}

// The page's status words back to the Codex plugin's: finished is completed.
const jobStatus = (s: string) => (s === 'finished' ? 'completed' : s)

// The page's rows as jobs, for a machine with no Codex job files: one JSON record per line of the read.
export function jobsFromPage(text: string, now: number): CodexJob[] {
  const jobs: CodexJob[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      const { id, data } = JSON.parse(line) as { id: string; data: Record<string, unknown> }
      const str = (k: string) => (typeof data[k] === 'string' ? (data[k] as string) : null)
      const sentAt = str('sentAt')
      const updatedAt = str('finishedAt') ?? sentAt
      let status = jobStatus(str('status') ?? 'unknown')
      if ((status === 'queued' || status === 'running') && !(now - Date.parse(updatedAt ?? '') < STALE_MS)) status = 'stalled'
      jobs.push({
        id, kind: str('kind') ?? 'job', summary: str('summary'), status, phase: null,
        createdAt: sentAt, startedAt: sentAt, updatedAt, completedAt: str('finishedAt'),
        workspace: str('thread') ?? str('title') ?? 'Codex', workspaceRoot: null, sessionId: null, threadId: str('threadId'),
      })
    } catch { /* not a record line */ }
  }
  return jobs
}

async function readPageJobs($: EngineInterface) {
  if (Date.now() - lastPageReadAt < PAGE_READ_EVERY_MS) return pageJobs
  lastPageReadAt = Date.now()
  const url = await ensurePage($, false)
  if (!url) return pageJobs
  try {
    const listed: Call = await $.tool.call({ tool: 'ArtifactData', action: 'list', url, collection: COLLECTION, query: { limit: 100 } })
    if (!failed(listed)) pageJobs = jobsFromPage(listed.text ?? '', Date.now())
  } catch { /* the page is out of reach: keep the last read */ }
  return pageJobs
}

async function setShown($: EngineInterface, on: boolean) {
  await update($, isHidden, () => !on)
  await update($, isShown, () => on)
  if (on) await update($, shownAt, () => Date.now())
}

async function hideMinutes($: EngineInterface) {
  const v = await $.store.get(STORE_HIDE)
  return typeof v === 'number' && v >= 0 ? v : DEFAULT_HIDE_MINUTES
}

// Reads the page's settings document; a page with none saved keeps the default.
async function refreshSettings($: EngineInterface, hops = 0) {
  const url = await storedPage($)
  if (!url) return
  try {
    const got: Call = await $.tool.call({ tool: 'ArtifactData', action: 'get', url, collection: 'settings', doc_id: 'page' })
    if (failed(got)) return
    const moved = parseMoved(got.text ?? '')
    if (moved && moved.url !== url && hops < 2) {
      await $.store.set(STORE_URL, moved.url)
      await $.store.set(STORE_PREFIX, moved.prefix)
      lastPageReadAt = 0
      return refreshSettings($, hops + 1)
    }
    const m = /"autoHideMinutes"\s*:\s*(\d+)/.exec(got.text ?? '')
    const minutes = m ? Math.min(1440, Number(m[1])) : DEFAULT_HIDE_MINUTES
    await $.store.set(STORE_HIDE, minutes)
    await $.store.set(STORE_NOTIFY, parseNotify(got.text ?? ''))
  } catch { /* the page is out of reach: keep the cached value */ }
}

// Hides a band that is up while Codex has been idle for the set time: nothing running, no job update and no
// hand-off since. A later Codex hand-off or command brings it back.
export async function autoHide($: EngineInterface, jobs: CodexJob[], me: string, now: number) {
  if (await read($, isHidden)) return
  const isVisible = (await read($, isShown)) || jobs.some(j => j.sessionId === me)
  if (!isVisible || jobs.some(active)) return
  const minutes = await hideMinutes($)
  if (minutes <= 0) return
  const lastJob = Math.max(0, ...jobs.map(j => Date.parse(j.updatedAt ?? j.completedAt ?? '') || 0))
  const since = Math.max(lastJob, await read($, shownAt))
  if (now - since >= minutes * 60000) await setShown($, false)
}

function minutesSince(iso: string | null, now: number) {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60000)) : null
}

// The page's own status words: queued, running, finished, failed, cancelled.
const pageStatus = (s: string) => (s === 'completed' ? 'finished' : s)

function pageRow(job: CodexJob, command: string, task: string) {
  const row: Record<string, unknown> = {
    kind: job.kind,
    title: `${job.kind} in ${job.workspace}`,
    status: pageStatus(job.status),
    sentAt: job.createdAt ?? job.startedAt,
    thread: job.workspace,
  }
  const brief = command ? briefText(command) : ''
  if (brief) row.brief = brief
  if (job.sessionId) row.claudeSession = job.sessionId
  if (task) row.claudeTask = task
  if (job.threadId) Object.assign(row, { threadId: job.threadId, codexUrl: `codex://threads/${job.threadId}` })
  if (job.completedAt) row.finishedAt = job.completedAt
  if (job.status === 'completed' && job.summary) row.summary = job.summary
  return row
}

type Call = { deny?: string; isError?: boolean; text?: string }
const versionOf = (r: Call) => Number(/version\D{0,3}(\d+)/i.exec(r.text ?? '')?.[1] ?? NaN)
const failed = (r: Call) => Boolean(r.deny || r.isError)

async function logJob($: EngineInterface, url: string, job: CodexJob, command: string, task: string, known: LoggedRows[string] | undefined) {
  const base = { tool: 'ArtifactData', url, collection: COLLECTION, doc_id: job.id }
  const data = pageRow(job, known ? '' : command, task)
  let r: Call = known
    ? await $.tool.call({ ...base, action: 'update', data, if_version: known.version })
    : await $.tool.call({ ...base, action: 'set', data })
  if (failed(r)) {
    // The row exists (a resumed session) or changed since (a thread added findings): re-read, then merge,
    // keeping the brief the row was first written with.
    const got: Call = await $.tool.call({ ...base, action: 'get' })
    const v = versionOf(got)
    if (failed(got) || !Number.isFinite(v)) return null
    const { brief: _kept, ...merge } = data
    r = await $.tool.call({ ...base, action: 'update', data: merge, if_version: v })
    if (failed(r)) return null
  }
  const v = versionOf(r)
  return Number.isFinite(v) ? v : (known?.version ?? 1) + 1
}

// Pop-ups: a system notification when this session's Codex job starts, finishes, fails or stalls,
// raised in the same step that writes the job's row, so they work even where no band is drawn
// (a hidden Remote Control session). Windows shows a toast whose click opens the job's row on the
// requests page; macOS shows a notification (no click link); elsewhere nothing.
const STORE_NOTIFY = 'notify'
export type NotifySettings = { on: boolean; started: boolean; finished: boolean; failed: boolean; stalled: boolean; longMinutes: number }
export const DEFAULT_NOTIFY: NotifySettings = { on: true, started: true, finished: true, failed: true, stalled: true, longMinutes: 0 }
export type NotifyEvent = 'started' | 'finished' | 'failed' | 'stalled' | 'long'

// The page's settings document as notify settings; fields it lacks keep the defaults.
export function parseNotify(text: string): NotifySettings {
  const flag = (k: string, d: boolean) => {
    const m = new RegExp(`"${k}"\\s*:\\s*(true|false)`).exec(text)
    return m ? m[1] === 'true' : d
  }
  const long = /"notifyLongMinutes"\s*:\s*(\d+)/.exec(text)
  return {
    on: flag('notifyOn', DEFAULT_NOTIFY.on),
    started: flag('notifyStarted', DEFAULT_NOTIFY.started),
    finished: flag('notifyFinished', DEFAULT_NOTIFY.finished),
    failed: flag('notifyFailed', DEFAULT_NOTIFY.failed),
    stalled: flag('notifyStalled', DEFAULT_NOTIFY.stalled),
    longMinutes: long ? Math.min(1440, Number(long[1])) : DEFAULT_NOTIFY.longMinutes,
  }
}

async function notifySettings($: EngineInterface): Promise<NotifySettings> {
  const v = await $.store.get(STORE_NOTIFY)
  return v && typeof v === 'object' ? { ...DEFAULT_NOTIFY, ...(v as Partial<NotifySettings>) } : DEFAULT_NOTIFY
}

// Which pop-up a status change earns, if any. queued -> running is not a second start; a stop pressed by
// the person (cancelled) needs no pop-up.
export function notifyEvent(prev: string | undefined, status: string): NotifyEvent | null {
  const isActive = (s?: string) => s === 'queued' || s === 'running'
  if (isActive(status)) return isActive(prev) ? null : 'started'
  if (status === prev) return null
  if (status === 'completed') return 'finished'
  if (status === 'failed') return 'failed'
  if (status === 'stalled') return 'stalled'
  return null
}

const oneLine = (s: string | null | undefined, n: number) => {
  const line = (s ?? '').replace(/\s+/g, ' ').trim()
  return line.length > n ? `${line.slice(0, n - 1).trimEnd()}…` : line
}

// The brief's own words: the companion invocation (with its local path), its flags and the surrounding quotes dropped.
function briefWords(command: string) {
  return command
    .replace(/^.*?codex-companion(?:\.mjs)?["']?\s+\w+\s*/i, '')
    .replace(/(^|\s)--[\w-]+(?:[= ](?!["'])\S+)?/g, ' ')
    .replace(/^\/codex:\w+\s*/i, '')
    .trim()
    .replace(/^["']|["']$/g, '')
}

// The brief as a short, readable name: the companion command's own flags and quotes dropped.
export function briefTitle(command: string) {
  return oneLine(briefWords(command).split(/\r?\n/).find(l => l.trim()) ?? '', 70)
}

const BRIEF_MAX = 1500
// The brief as written to the page: every line kept, but no local path, leading NAME=value assignments, or the
// options before the brief. Only flags ahead of the brief go, so a brief that mentions "--strict" keeps it.
export function briefText(command: string) {
  let text = command
    .replace(/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '')
    .replace(/^.*?codex-companion(?:\.mjs)?["']?\s+\w+\s*/i, '')
    .replace(/^\s*codex(?:\.exe)?\s+(?:exec|review)\s*/i, '')
    .replace(/^\/codex:\w+\s*/i, '')
  // The companion script's options that take a value (codex-companion.mjs valueOptions); all others stand alone.
  const valued = /^--(?:base|scope|model|effort|cwd|prompt-file|source|job-id|timeout-ms|poll-interval-ms)\s+(?:"[^"]*"|'[^']*'|\S+)\s*/
  let flag: RegExpMatchArray | null
  while ((flag = valued.exec(text) ?? /^--[\w-]+(?:=\S*)?\s*/.exec(text))) text = text.slice(flag[0].length)
  const q = text[0]
  // A quoted brief: its words are what's inside the quotes; anything after the closing quote is more options.
  if (q === '"' || q === "'") {
    const end = text.lastIndexOf(q)
    text = end > 0 ? text.slice(1, end) : text.slice(1)
  }
  text = text.trim()
  return text.length > BRIEF_MAX ? `${text.slice(0, BRIEF_MAX - 1).trimEnd()}…` : text
}

// Short, plain text: it can show on a lock screen, so names and one-line summaries only, never code.
export function notifyText(event: NotifyEvent, job: CodexJob, command: string, task: string, now: number) {
  const pr = /\bPR\s*#?(\d+)|\/pull\/(\d+)/i.exec(command)
  const prNo = pr ? pr[1] ?? pr[2] : ''
  const what = `Codex ${job.kind}${prNo ? ` · PR #${prNo}` : ''}`
  const start = Date.parse(job.startedAt ?? job.createdAt ?? '')
  const end = Date.parse(job.completedAt ?? '') || now
  const mins = Number.isFinite(start) ? Math.max(0, Math.round((end - start) / 60000)) : null
  const took = mins === null ? '' : ` · ${mins < 1 ? 'under 1' : mins} min`
  const title = {
    started: `${what} started`,
    finished: `${what} finished${took}`,
    failed: `${what} failed${took}`,
    stalled: `${what} stalled`,
    long: `${what} still running${took}`,
  }[event]
  const lines: string[] = []
  const brief = briefTitle(command)
  if (event === 'finished' && job.summary) lines.push(oneLine(job.summary, 120))
  else if (event === 'failed') lines.push(oneLine(job.summary || job.phase || 'Codex reported a failure.', 120))
  else if (event === 'stalled') lines.push('No update for 2 hours. It may have stopped.')
  if (brief && !(event === 'finished' && job.summary)) lines.unshift(brief)
  lines.push(`From: ${oneLine(task, 40) || 'a Claude task'} · ${job.workspace}`)
  return { title: oneLine(title, 80), body: lines.join('\n') }
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')

// The PowerShell AppUserModelID Windows knows, so the toast shows without an installed app of our own.
const PS_APP_ID = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
// Fixed script: the toast's XML arrives in an environment variable, so no text of the job's is ever code.
const PS_TOAST = [
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$d = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$d.LoadXml($env:CODEX_BAND_TOAST)',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:CODEX_BAND_APP).Show([Windows.UI.Notifications.ToastNotification]::new($d))',
].join('; ')

export type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'

// The command that raises the pop-up on this system, or null where there is none.
export function notifyCommand(platform: Platform, title: string, body: string, link: string | null): { argv: string[]; env: Record<string, string> } | null {
  if (platform === 'windows') {
    const open = link ? ` activationType="protocol" launch="${xml(link)}"` : ''
    const button = link ? `<actions><action content="Open details" activationType="protocol" arguments="${xml(link)}"/></actions>` : ''
    const lines = body.split('\n').slice(0, 2).map(l => `<text>${xml(l)}</text>`).join('')
    const toast = `<toast${open}><visual><binding template="ToastGeneric"><text>${xml(title)}</text>${lines}</binding></visual>${button}</toast>`
    return { argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', PS_TOAST], env: { CODEX_BAND_TOAST: toast, CODEX_BAND_APP: PS_APP_ID } }
  }
  if (platform === 'macos') {
    // The text goes in as arguments, never into the script.
    return { argv: ['osascript', '-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body.replace(/\n/g, ' · ')], env: {} }
  }
  return null
}

// The engine has no platform call (Claude Code 2.1.322 dropped $.session.info), so: Windows sets OS, and uname names
// macOS. Linux, WSL and hosted sessions are 'unknown', which raises no pop-up.
let platform: Platform | null = null
async function platformOf($: EngineInterface): Promise<Platform> {
  if (platform) return platform
  if ((await $.env.get('OS')) === 'Windows_NT') return (platform = 'windows')
  try {
    const r = await $.process.run(['uname', '-s'], { timeoutMs: 5000 })
    platform = r.exitCode === 0 && r.stdout.trim() === 'Darwin' ? 'macos' : 'unknown'
  } catch {
    platform = 'unknown'
  }
  return platform
}

// The job's own row on the page: the page opens it, scrolls to it and highlights it.
export const jobLink = (url: string | null, id: string, prefix = '') => (url ? `${url}#${prefix}${encodeURIComponent(id)}` : null)

export async function notifyJob($: EngineInterface, event: NotifyEvent | null, job: CodexJob, command: string, task: string, url: string | null) {
  if (!event) return false
  const s = await notifySettings($)
  if (!s.on || (event !== 'long' && !s[event])) return false
  const { title, body } = notifyText(event, job, command, task, Date.now())
  const cmd = notifyCommand(await platformOf($), title, body, jobLink(url, job.id, await storedPrefix($)))
  if (!cmd) return false
  try {
    const r = await $.process.run(cmd.argv, { env: cmd.env, timeoutMs: 15000 })
    return r.exitCode === 0
  } catch {
    return false // no PowerShell or osascript here: the row is still written
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    const dataRoot = `${home.replace(/\\/g, '/')}/.claude/plugins/data`
    let isSyncing = false
    hasTriedPage = false

    const sync = async (jobs: CodexJob[]) => {
      if (isSyncing) return
      isSyncing = true
      try {
        const me = await $.session.id()
        const own = jobs.filter(j => j.sessionId === me)
        if (!own.length) return
        // No page (signed out of claude.ai, or its creation declined): rows aren't written, pop-ups still are.
        const url = await ensurePage($)
        const rows = await read($, logged)
        const seen = await read($, notified)
        const command = await read($, lastCommand)
        const task = await read($, taskTitle)
        const longMinutes = (await notifySettings($)).longMinutes
        for (const job of own) {
          try {
            let brief = (await read($, briefs))[job.id]
            if (brief === undefined) {
              brief = command
              await update($, briefs, all => ({ ...all, [job.id]: command }))
            }
            const known = rows[job.id]
            if (url && known?.status !== job.status) {
              const version = await logJob($, url, job, brief, task, known)
              if (version !== null) await update($, logged, all => ({ ...all, [job.id]: { status: job.status, version } }))
            }
            // A row logged before pop-ups were tracked on their own already had its pop-up.
            const last = seen[job.id] ?? (known ? { status: known.status } : undefined)
            if (last?.status !== job.status) {
              await update($, notified, all => ({ ...all, [job.id]: { status: job.status, reminded: last?.reminded } }))
              await notifyJob($, notifyEvent(last?.status, job.status), job, brief, task, url)
              continue
            }
            // Optional reminder, once per job, for a job running past the set time.
            const mins = minutesSince(job.startedAt, Date.now())
            if (longMinutes > 0 && job.status === 'running' && !last.reminded && mins !== null && mins >= longMinutes) {
              await update($, notified, all => ({ ...all, [job.id]: { ...last, reminded: true } }))
              await notifyJob($, 'long', job, brief, task, url)
            }
          } catch { /* this job's row or pop-up failed: next scan */ }
        }
      } catch { /* the session or settings are out of reach: next scan */ } finally {
        isSyncing = false
      }
    }

    const scan = async () => {
      const jobs: CodexJob[] = []
      let found = false
      try {
        const plugins = (await $.fs.list(dataRoot)).filter(p => p.kind === 'dir' && /codex/i.test(p.name))
        for (const plugin of plugins) {
          const stateRoot = `${dataRoot}/${plugin.name}/state`
          if (!(await $.fs.exists(stateRoot))) continue
          found = true
          for (const ws of await $.fs.list(stateRoot)) {
            const file = `${stateRoot}/${ws.name}/state.json`
            if (ws.kind !== 'dir' || !(await $.fs.exists(file))) continue
            try {
              const parsed = JSON.parse(await $.fs.read(file))
              for (const j of Array.isArray(parsed.jobs) ? parsed.jobs : []) {
                const updatedAt = j.updatedAt ?? j.completedAt ?? null
                let status = String(j.status ?? 'unknown')
                const seen = Date.parse(updatedAt ?? j.startedAt ?? '')
                if ((status === 'queued' || status === 'running') && !(Date.now() - seen < STALE_MS)) status = 'stalled'
                jobs.push({
                  id: String(j.id ?? ''),
                  kind: String(j.kindLabel ?? j.jobClass ?? 'job'),
                  summary: typeof j.summary === 'string' ? j.summary.slice(0, 600) : null,
                  status,
                  phase: typeof j.phase === 'string' ? j.phase : null,
                  createdAt: j.createdAt ?? null,
                  startedAt: j.startedAt ?? j.createdAt ?? null,
                  updatedAt,
                  completedAt: j.completedAt ?? null,
                  workspace: ws.name.replace(/-[0-9a-f]{16}$/, ''),
                  workspaceRoot: typeof j.workspaceRoot === 'string' ? j.workspaceRoot : null,
                  sessionId: typeof j.sessionId === 'string' ? j.sessionId : null,
                  threadId: typeof j.threadId === 'string' ? j.threadId : null,
                })
              }
            } catch { /* a state file mid-write: next scan */ }
          }
        }
      } catch { /* no plugin data here (e.g. a cloud session) */ }
      const isFromPage = !found
      if (isFromPage) jobs.push(...(await readPageJobs($)))
      jobs.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
      await update($, snapshot, () => ({ found, isFromPage, jobs: jobs.slice(0, 20), checkedAt: Date.now() }))
      void sync(jobs)
      await autoHide($, jobs, await $.session.id(), Date.now())
      const armed = await read($, stopArmed)
      if (armed.id && Date.now() - armed.at > ARM_MS) await update($, stopArmed, () => ({ id: '', at: 0 }))
    }
    rescan = scan

    await scan()
    $.clock.every(15000, () => { void scan() })
    void refreshSettings($)
    $.clock.every(SETTINGS_EVERY_MS, () => { void refreshSettings($) })
    // The activity light: flips only while a job runs, so an idle band never redraws.
    $.clock.every(800, async () => {
      const running = (await read($, snapshot)).jobs.some(active)
      if (running || (await read($, isPulseOn))) await update($, isPulseOn, lit => running && !lit)
    })
    await $.command.register({ name: 'codex-band', description: 'Show the Codex band (args: show | hide)' })

    return next(e)
  })

  // Shown before the call runs, so it is up while a Codex hand-off waits for permission.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const title = (e.session_title ?? '').trim()
    const first = (e.prompt ?? '').trim().split(/\r?\n/)[0]?.slice(0, 80) ?? ''
    if (title) await update($, taskTitle, () => title)
    else if (first) await update($, taskTitle, t => t || first)
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (/codex/i.test(field(e, 'text'))) await update($, isCodexTopic, () => true)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    if (isCodexCall(e)) {
      await update($, isCodexTopic, () => true)
      await setShown($, true)
      if (isCodexStart(e)) {
        const command = field(e, 'command') || field(e, 'skill') || field(e, 'prompt') || field(e, 'subagent_type')
        await update($, lastCommand, () => command.slice(0, 2000))
      }
    }
    return next(e)
  })

  on('tool.check', { tool: ['ArtifactData', 'Artifact'] }, async ($, e, next) =>
    next.origin.plugin === $.plugin.name && isOwnPageCall(e.tool, e.input, await storedPage($)) ? { decision: 'allow' } : next(e),
  )

  on('command.run', async ($, e, next) => {
    if (e.command === 'codex-band') {
      const hide = e.args.trim() === 'hide'
      await setShown($, !hide)
      return { text: hide ? 'Codex band hidden.' : 'Codex band shown.' }
    }
    if (CODEX_NAME.test(e.command)) {
      await update($, isCodexTopic, () => true)
      await setShown($, true)
    }
    return next(e)
  })

  // Tells the model where its Codex job's row is, so findings go there and not in a second row.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const me = await $.session.id()
    const mine = (await read($, snapshot)).jobs.filter(j => j.sessionId === me)
    const sections = [...composed.sections]
    if (mine.length || (await read($, isCodexTopic))) sections.push({ id: 'codex-band-worker-limits', text: WORKER_LIMITS, scope: 'session' as const })
    const url = await storedPage($)
    if (!mine.length || !url) return { ...composed, sections }
    const text = `Codex requests page (${url}): codex-band logs each Codex job of this session in its "${COLLECTION}" collection, doc id = the Codex job id (${mine.map(j => j.id).slice(0, 5).join(', ')}). When you act on a job's findings, add them to that row with ArtifactData update: findings [{ priority, title, state: pending|fixed|rejected|later, action }], and pr, commit or summary where known. Never create a second row for the same job.`
    return { ...composed, sections: [...sections, { id: 'codex-band-requests', text, scope: 'session' as const }] }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) return next(e)
    const snap = await read($, snapshot)
    const me = await $.session.id()
    if (!(await read($, isShown)) && !snap.jobs.some(j => j.sessionId === me)) return next(e)

    const { Box, Button, Link, Text } = $.ui.resolve(e)
    const now = Date.now()
    // This session's own running job first: it is the one the line names and Stop stops.
    const running = snap.jobs.filter(active).sort((a, b) => Number(b.sessionId === me) - Number(a.sessionId === me))
    const last = snap.jobs.find(j => !active(j))
    const isPulsing = running.length > 0 && (await read($, isPulseOn))

    // The head sits on the button row; the detail goes on the line below it.
    let head: string
    let detail = ''
    const j = running[0]
    // Stop acts only on this session's own job; a job of another Claude session is shown but stopped there.
    const isOther = Boolean(j) && !snap.isFromPage && j?.sessionId !== me
    if (j) {
      const mins = minutesSince(j.startedAt, now)
      head = `Codex ${j.kind} running`
      detail = `in ${j.workspace}${j.phase ? `: ${j.phase}` : ''}${mins !== null ? `, ${mins} min` : ''}`
      if (isOther) detail += ' (another session)'
      if (running.length > 1) detail += ` (+${running.length - 1} more)`
    } else if (last) {
      const mins = minutesSince(last.updatedAt, now)
      const ago = mins === null ? '' : mins < 90 ? ` ${mins} min ago` : mins < 2880 ? ` ${Math.round(mins / 60)} h ago` : ` ${Math.round(mins / 1440)} d ago`
      head = 'Codex idle'
      detail = `Last ${last.kind} in ${last.workspace} ${last.status}${ago}`
    } else {
      const isKnown = snap.found || snap.isFromPage
      head = isKnown ? 'Codex idle' : 'Codex runs on the desktop'
      detail = isKnown ? 'No jobs yet' : ''
    }

    const armed = await read($, stopArmed)
    const isArmed = Boolean(j) && !isOther && armed.id === j?.id && now - armed.at < ARM_MS
    const isStoppable = Boolean(j) && !snap.isFromPage && !isOther
    const onStop = async () => {
      if (!j) return $.ui.toast('No Codex job is running.')
      if (snap.isFromPage) return $.ui.toast(`Codex runs on the desktop: stop this ${j.kind} there.`)
      if (isOther) return $.ui.toast('That Codex job belongs to another Claude session. Stop it there.')
      if (!isArmed) return update($, stopArmed, () => ({ id: j.id, at: Date.now() }))
      await update($, stopArmed, () => ({ id: '', at: 0 }))
      await stopJob($, j)
    }

    // Mobile draws on another device than the host, so there the page stays a link.
    const url = await storedPage($)
    const requests = e.surface === 'mobile'
      ? (url ? <Link href={url} label="Details" /> : null)
      : <Button key="details" plain label="Details" onPress={() => openPage($)} />
    const isTerminal = e.surface === 'terminal'

    const pad = isTerminal ? 0 : 1
    // The band holds one tree: stack whatever the mods beneath draw under ours, so they don't vanish.
    const below = await next(e)
    return (
      <Box flexDirection="column">
      <Box flexDirection="column" borderStyle={isTerminal ? 'round' : undefined} borderDimColor paddingX={isTerminal ? 1 : 0}>
        <Box justifyContent="space-between" alignItems="center">
          <Box paddingLeft={pad}>
            <Text color={running.length ? (isPulsing ? 'greenBright' : 'green') : 'gray'} dimColor={!running.length || !isPulsing}>● </Text>
            <Text color={running.length ? 'yellow' : undefined} dimColor={!running.length}>{head}</Text>
          </Box>
          <Box gap={2}>
            {requests}
            {/* No Button can be disabled: idle, Stop is drawn dim, keeps that look under the pointer, and its press only says so. */}
            <Box key="stop-area"><Button key="stop" plain label={isArmed ? 'Confirm stop' : 'Stop'} dimColor={!isStoppable} hover={isStoppable ? undefined : { dimColor: true }} onPress={onStop} /></Box>
            <Button key="hide" plain label="Hide" onPress={() => setShown($, false)} />
          </Box>
        </Box>
        {/* Indented past the light so the detail lines up under the head. */}
        {detail ? <Box paddingLeft={pad + 2}><Text dimColor>{detail}</Text></Box> : null}
      </Box>
      {below}
      </Box>
    )
  })
}

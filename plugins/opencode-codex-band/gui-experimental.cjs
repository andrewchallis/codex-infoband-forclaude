"use strict"

// OpenCode Desktop version of the codex-band status line in ../codex-band.
// Read-only: shows a pill above the composer while a Codex job runs, or for a while after one ends.
// The Ipc id below must start with the plugin id, which is the package name in package.json.
// Jobs come from the Codex plugin for Claude Code's own records:
// <home>/.claude/plugins/data/<codex plugin>/state/<workspace>/state.json

const { Plugin, Ipc, ComposerPill } = require("@opencode/plugin/gui")
const { Schema } = require("effect")

const SCAN_MS = 15000
const TICK_MS = 30000
// A job the Codex plugin never closed (its process died) stays "running" forever.
const STALE_MS = 2 * 60 * 60 * 1000
// After the last job ends, the pill stays this long, like the band's default auto-hide.
const RECENT_MS = 10 * 60 * 1000
const MAX_ROWS = 6

const Job = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  phase: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
  workspace: Schema.String,
})

const Jobs = Ipc.define({
  id: "codex-band.jobs",
  state: Schema.Struct({ found: Schema.Boolean, jobs: Schema.Array(Job) }),
  methods: {},
})

const working = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">
  <circle cx="8" cy="8" r="6.5" stroke="currentColor" />
  <circle cx="8" cy="8" r="3" fill="currentColor">
    <animate attributeName="r" values="3;4.5;3" dur="1.6s" repeatCount="indefinite" />
  </circle>
</svg>`

const idle = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none">
  <circle cx="8" cy="8" r="6.5" stroke="currentColor" />
  <circle cx="8" cy="8" r="3" fill="currentColor" />
</svg>`

const isActive = (job) => job.status === "queued" || job.status === "running"

function minutesSince(iso, now) {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 60000)) : null
}

function ago(iso, now) {
  const mins = minutesSince(iso, now)
  if (mins === null) return ""
  if (mins < 90) return `${mins} min ago`
  if (mins < 2880) return `${Math.round(mins / 60)} h ago`
  return `${Math.round(mins / 1440)} d ago`
}

function tone(job) {
  if (isActive(job)) return "success"
  if (job.status === "failed" || job.status === "stalled") return "danger"
  if (job.status === "cancelled") return "warning"
  return undefined
}

function view(ctx, snap, now) {
  if (!snap || !snap.found || snap.jobs.length === 0) return undefined
  const running = snap.jobs.filter(isActive)
  const last = snap.jobs.find((job) => !isActive(job))
  let label
  let icon
  let pillTone
  if (running.length) {
    const job = running[0]
    const mins = minutesSince(job.startedAt, now)
    label = `Codex ${job.kind} running${mins !== null ? `, ${mins} min` : ""}`
    if (running.length > 1) label += ` (+${running.length - 1} more)`
    icon = ctx.icons.working
    pillTone = "success"
  } else if (last && now - (Date.parse(last.updatedAt ?? "") || 0) < RECENT_MS) {
    label = `Codex ${last.kind} ${last.status}, ${ago(last.updatedAt, now)}`
    icon = ctx.icons.idle
    pillTone = tone(last)
  } else {
    return undefined
  }
  return {
    label,
    icon,
    tone: pillTone,
    title: "Codex jobs",
    rows: snap.jobs.slice(0, MAX_ROWS).map((job) => ({
      id: job.id,
      label: `${job.kind} in ${job.workspace}`,
      icon: isActive(job) ? ctx.icons.working : ctx.icons.idle,
      tone: tone(job),
      detail: isActive(job)
        ? `${job.status}${job.phase ? `: ${job.phase}` : ""}, ${minutesSince(job.startedAt, now) ?? "?"} min`
        : `${job.status}, ${ago(job.updatedAt, now)}`,
    })),
  }
}

async function scan(fs, path, root) {
  const jobs = []
  let found = false
  let plugins = []
  try {
    plugins = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return { found, jobs }
  }
  for (const plugin of plugins) {
    if (!plugin.isDirectory() || !/codex/i.test(plugin.name)) continue
    const stateRoot = path.join(root, plugin.name, "state")
    let workspaces
    try {
      workspaces = await fs.readdir(stateRoot, { withFileTypes: true })
    } catch {
      continue
    }
    found = true
    for (const ws of workspaces) {
      if (!ws.isDirectory()) continue
      let parsed
      try {
        parsed = JSON.parse(await fs.readFile(path.join(stateRoot, ws.name, "state.json"), "utf8"))
      } catch {
        continue // missing, or mid-write: next scan
      }
      for (const j of Array.isArray(parsed.jobs) ? parsed.jobs : []) {
        const updatedAt = j.updatedAt ?? j.completedAt ?? null
        let status = String(j.status ?? "unknown")
        const seen = Date.parse(updatedAt ?? j.startedAt ?? "")
        if ((status === "queued" || status === "running") && !(Date.now() - seen < STALE_MS)) status = "stalled"
        jobs.push({
          id: String(j.id ?? ""),
          kind: String(j.kindLabel ?? j.jobClass ?? "job"),
          status,
          phase: typeof j.phase === "string" ? j.phase : null,
          startedAt: j.startedAt ?? j.createdAt ?? null,
          updatedAt,
          workspace: ws.name.replace(/-[0-9a-f]{16}$/, ""),
        })
      }
    }
  }
  jobs.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))
  return { found, jobs: jobs.slice(0, 20) }
}

module.exports = Plugin.define({
  icons: { working, idle },
  setup(ctx) {
    const { createSignal } = require("solid-js")
    const [now, setNow] = createSignal(Date.now())
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    const client = ctx.main(Jobs)
    ctx.add(ComposerPill, {
      id: "status",
      show: () => view(ctx, client.state(), now()),
    })
    return () => clearInterval(timer)
  },
  main(ctx) {
    const fs = require("node:fs/promises")
    const path = require("node:path")
    const os = require("node:os")
    const root = path.join(os.homedir(), ".claude", "plugins", "data")
    let snap = { found: false, jobs: [] }
    let last = JSON.stringify(snap)
    const provider = ctx.provide(Jobs, { state: () => snap })
    let busy = false
    const tick = async () => {
      if (busy || ctx.signal.aborted) return
      busy = true
      try {
        const next = await scan(fs, path, root)
        const text = JSON.stringify(next)
        if (!ctx.signal.aborted && text !== last) {
          snap = next
          last = text
          provider.changed()
        }
      } catch (err) {
        ctx.log.write("warn", "codex-band scan failed", { error: String(err) })
      } finally {
        busy = false
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), SCAN_MS)
    ctx.onCleanup(() => clearInterval(timer))
  },
})

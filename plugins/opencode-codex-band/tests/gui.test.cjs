"use strict"

const { test } = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const Module = require("node:module")

// Stand-ins for the modules OpenCode Desktop provides to plugin GUIs.
const schema = new Proxy(() => schema, { get: () => schema, apply: () => schema })
const load = Module._load
Module._load = function (request, ...rest) {
  if (request === "@opencode/plugin/gui")
    return { Plugin: { define: (d) => d }, Ipc: { define: (d) => d }, ComposerPill: "ComposerPill" }
  if (request === "effect") return { Schema: schema }
  if (request === "solid-js")
    return {
      createSignal: (v) => {
        let x = v
        return [() => x, (n) => (x = n)]
      },
    }
  return load.call(this, request, ...rest)
}
const plugin = require("../gui-experimental.cjs")

const ICONS = { working: "codex-band:working", idle: "codex-band:idle" }
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString()

function pillFor(snap) {
  let pill
  const cleanup = plugin.setup({ icons: ICONS, main: () => ({ state: () => snap }), add: (_r, item) => (pill = item) })
  cleanup()
  return pill.show({})
}

function writeJobs(home, workspace, jobs) {
  const dir = path.join(home, ".claude", "plugins", "data", "codex-openai-codex", "state", workspace)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, jobs }))
}

test("main reads the Codex plugin's job files, newest first, and marks old running jobs stalled", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-band-"))
  writeJobs(home, "universe-lab-0123456789abcdef", [
    { id: "old", kindLabel: "review", status: "running", startedAt: ago(300), updatedAt: ago(200) },
    { id: "new", jobClass: "task", status: "completed", phase: "done", startedAt: ago(20), updatedAt: ago(2) },
  ])
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = process.env.USERPROFILE = home
  const cleanups = []
  let provider
  let changes = 0
  try {
    plugin.main({
      signal: { aborted: false },
      log: { write() {} },
      onCleanup: (fn) => cleanups.push(fn),
      provide: (_token, impl) => (provider = { impl, changed: () => changes++ }),
    })
    for (let i = 0; i < 50 && changes === 0; i++) await new Promise((r) => setTimeout(r, 20))
    const snap = provider.impl.state()
    assert.equal(snap.found, true)
    assert.deepEqual(
      snap.jobs.map((j) => [j.id, j.kind, j.status, j.workspace]),
      [
        ["new", "task", "completed", "universe-lab"],
        ["old", "review", "stalled", "universe-lab"],
      ],
    )
  } finally {
    cleanups.forEach((fn) => fn())
    Object.assign(process.env, saved)
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("no pill without Codex, or when the last job ended over 10 minutes ago", () => {
  assert.equal(pillFor(undefined), undefined)
  assert.equal(pillFor({ found: false, jobs: [] }), undefined)
  const job = { id: "a", kind: "rescue", status: "completed", phase: null, startedAt: ago(30), updatedAt: ago(11), workspace: "w" }
  assert.equal(pillFor({ found: true, jobs: [job] }), undefined)
})

test("a running job shows a green pill with its minutes and a menu of recent jobs", () => {
  const pill = pillFor({
    found: true,
    jobs: [
      { id: "a", kind: "review", status: "running", phase: "reviewing", startedAt: ago(12), updatedAt: ago(1), workspace: "pr-930" },
      { id: "b", kind: "rescue", status: "running", phase: null, startedAt: ago(3), updatedAt: ago(1), workspace: "lab" },
      { id: "c", kind: "rescue", status: "failed", phase: null, startedAt: ago(40), updatedAt: ago(5), workspace: "lab" },
    ],
  })
  assert.equal(pill.label, "Codex review running, 12 min (+1 more)")
  assert.equal(pill.icon, ICONS.working)
  assert.equal(pill.tone, "success")
  assert.deepEqual(pill.rows[0], { id: "a", label: "review in pr-930", icon: ICONS.working, tone: "success", detail: "running: reviewing, 12 min" })
  assert.deepEqual(pill.rows[2], { id: "c", label: "rescue in lab", icon: ICONS.idle, tone: "danger", detail: "failed, 5 min ago" })
})

test("a job that ended in the last 10 minutes shows its result", () => {
  const job = (status) => ({ id: "a", kind: "rescue", status, phase: null, startedAt: ago(30), updatedAt: ago(5), workspace: "w" })
  assert.deepEqual([pillFor({ found: true, jobs: [job("failed")] }).label, pillFor({ found: true, jobs: [job("failed")] }).tone], ["Codex rescue failed, 5 min ago", "danger"])
  assert.equal(pillFor({ found: true, jobs: [job("cancelled")] }).tone, "warning")
  assert.equal(pillFor({ found: true, jobs: [job("completed")] }).tone, undefined)
})

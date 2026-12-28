import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { assess, beginReview, changeGoal, completeGoal, createGoal, recordReview, reopenGoal } from "../dist/core.js"
import { inspection } from "../dist/schema.js"
import { fileFor, projectPath } from "../src/gui/model/progress.ts"

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@opencode/ui" || specifier === "@opencode/plugin") {
      return { url: `data:text/javascript,export default globalThis.fixture[${JSON.stringify(specifier)}]`, shortCircuit: true }
    }
    if (specifier.startsWith("./") && context.parentURL?.includes("/src/gui/")) return next(`${specifier}.ts`, context)
    return next(specifier, context)
  },
})

globalThis.fixture = {
  "@opencode/plugin": { defineWindow: setup => setup },
  "@opencode/ui": {
    ...Object.fromEntries(["col", "row", "frame", "button", "iconButton", "tabs", "progressBar", "divider", "spacer"]
      .map(name => [name, (props, children) => ({ name, props, children })])),
    virtualList: props => ({ children: Array.from({ length: props.count }, (_, index) => props.renderRow(index)) }),
    text: text => ({ text }),
    icon: () => ({}),
  },
}
const { default: setup } = await import("../src/gui/init.ts")
hooks.deregister()
delete globalThis.fixture

function signal() {
  let callback
  return { Connect(fn) { callback = fn }, fire(value) { callback(value) } }
}

const scope = { id: "ses_A", serverId: "local", directory: "/project" }
const now = 100
function goal() {
  return createGoal({
    id: "goal", sessionID: scope.id, objective: "Session A", now,
    criteria: [{ id: "one", text: "Keyboard" }, { id: "two", text: "Focus" }],
  })
}
function snapshot(data = goal(), reviewer) {
  return inspection.parse({ state: "goal", sessionID: data.sessionID, goal: data, assessment: assess(data, reviewer) })
}
function record(data, id, kind, reference, summary = "Observed on commit A") {
  return changeGoal(data, data.revision, { type: "criterion.record", id, evidence: { kind, reference, summary, recordedAt: now } }, now)
}

function host() {
  let route = scope
  let panel
  let version = 0
  const calls = []
  const jobs = []
  const files = []
  const changes = signal()
  const routed = signal()
  const connected = signal()
  const disposing = signal()
  const workspace = {
    StatAsync: async () => ({ exists: false }),
    OpenFile: (sessionID, path) => files.push([sessionID, path]),
  }
  const services = {
    Sessions: { Routed: () => route, RoutedChanged: routed },
    Server: {
      OnEvent(name) { assert.equal(name, "rpc.goal-lite.changed"); return changes },
      Connected: connected,
      RpcAsync(id, method, input, options) {
        const job = Promise.withResolvers()
        calls.push({ id, method, input, options, ...job })
        return job.promise
      },
    },
    I18n: { Date: at => `date-${at}` },
    Workspace: workspace,
    Layout: { Focus() {} },
  }
  const run = fn => { jobs.push(fn()) }
  globalThis.task = { defer: run, spawn: run }
  setup({
    GetService: name => services[name],
    CreateSignal: () => ({ Version: () => version, Fire: () => { version++ } }),
    AddPanel(spec) { panel = spec },
    AddTitlebarItem: () => ({ Refresh() {} }),
    AddCommand() {},
    Disposing: disposing,
  })
  const props = () => ({ sessionId: route.id, directory: route.directory, active: true, width: 380, height: 650 })
  function render() {
    const view = { Memo: (_, __, build) => build(), Handler: fn => fn }
    const elements = []
    function walk(node) {
      if (!node) return
      elements.push(node)
      node.children?.forEach(walk)
    }
    walk(panel.render(view, props()))
    return elements
  }
  function change(event = {}) {
    changes.fire({ serverId: route.serverId, directory: route.directory, data: { sessionID: route.id }, ...event })
  }
  return {
    calls, files, workspace, connected, change,
    switch(next) { route = next; routed.fire() },
    text: () => render().map(node => node.text).filter(Boolean).join("\n"),
    tab(value) { render().find(node => node.name === "tabs").props.onChange({ value }) },
    click(key) { render().find(node => node.props?.key === key).props.onPress() },
    async reply(output, index = calls.length - 1) {
      const call = calls[index]
      if (output === null) call.reject(new Error("transport details"))
      else call.resolve({ ok: true, json: { output } })
      await call.promise.catch(() => {})
      await Promise.resolve()
    },
    close() { panel.onClose(props()) },
    async dispose() { disposing.fire(); await Promise.all(jobs); delete globalThis.task },
  }
}

test("live updates stay with the routed server, directory and session across races, disconnect and disposal", async () => {
  const app = host()
  assert.match(app.text(), /Loading goal/)
  const { id, method, input, options } = app.calls[0]
  assert.deepEqual({ id, method, input, options }, {
    id: "goal-lite", method: "inspect", input: { sessionID: "ses_A" },
    options: { server: "local", directory: "/project", timeout: 10 },
  })
  await app.reply(snapshot())
  assert.match(app.text(), /Session A/)
  app.change({ serverId: "other" })
  app.change({ directory: "/other" })
  app.change({ data: { sessionID: "ses_B" } })
  assert.equal(app.calls.length, 1)
  app.change()
  app.change()
  await app.reply(snapshot({ ...goal(), objective: "Latest update" }))
  await app.reply(snapshot(), 1)
  assert.match(app.text(), /Latest update/)
  app.change()
  app.switch({ ...scope, id: "ses_B" })
  assert.match(app.text(), /Loading goal/)
  assert.doesNotMatch(app.text(), /Latest update/)
  await app.reply(snapshot(), 3)
  assert.doesNotMatch(app.text(), /Session A/)
  await app.reply({ state: "empty", sessionID: "ses_B" })
  assert.match(app.text(), /No goal in this session/)
  app.switch({ ...scope, serverId: "remote", directory: "/project-2" })
  assert.match(app.text(), /Loading goal/)
  assert.equal(app.calls.at(-1).options.server, "remote")
  await app.reply(snapshot({ ...goal(), status: "paused", objective: "Remote goal" }))
  assert.match(app.text(), /Paused/)
  app.change()
  app.connected.fire(false)
  await app.reply(snapshot())
  assert.match(app.text(), /Goal Lite unavailable/)
  app.connected.fire(true)
  await app.reply({ state: "unreadable", sessionID: "ses_A" })
  assert.match(app.text(), /Saved goal unreadable/)
  app.click("goal-refresh")
  await app.reply(null)
  assert.match(app.text(), /Goal Lite unavailable/)
  assert.doesNotMatch(app.text(), /transport details/)
  app.change()
  app.close()
  await app.reply(snapshot())
  assert.match(app.text(), /Loading goal/)
  await app.reply(snapshot({ ...goal(), sessionID: "ses_B" }))
  assert.match(app.text(), /Goal Lite unavailable/)
  await app.dispose()
})

test("only explicit file citations and policy paths open through the current workspace", async () => {
  for (const path of ["/absolute", "a/../b", "a/./b", "C:/test", "https://site", "file:secret", "a\\b", "%2e%2e/x", "x\nfile", "x//y"]) {
    assert.equal(projectPath(path), false, path)
  }
  const path = "test/access.test.ts"
  const app = host()
  app.text()
  const data = record(record(goal(), "one", "file", path), "two", "command", path)
  data.policy = { adrs: ["docs/policy.md"], review: [] }
  await app.reply(snapshot(data))
  assert.equal(fileFor(data.criteria[1]), undefined)
  app.click("criterion-two")
  assert.match(app.text(), /command citation does not establish/)
  assert.match(app.text(), /Observed on commit A/)
  app.change()
  await app.reply(snapshot({ ...data, revision: 8, tasks: [{ id: "b", text: "Now at commit B", required: true, status: "done" }] }))
  assert.doesNotMatch(app.text(), /commit B/)
  assert.match(app.text(), /Observed on commit A/)
  app.click("goal-back")
  app.click("criterion-one")
  app.click("evidence-link")
  assert.doesNotMatch(app.text(), /Focus/)
  app.click("open-file")
  await new Promise(resolve => { setImmediate(resolve) })
  assert.match(app.text(), /missing or inaccessible/)
  assert.equal(app.files.length, 0)
  app.workspace.StatAsync = async () => ({ exists: true, isDir: false })
  app.click("open-file")
  await new Promise(resolve => { setImmediate(resolve) })
  assert.deepEqual(app.files, [[scope.id, path]])
  app.change()
  await app.reply(snapshot({ ...goal(), policy: data.policy }))
  assert.match(app.text(), /No evidence recorded/)
  assert.doesNotMatch(app.text(), /access.test/)
  app.click("goal-back")
  app.tab("Review")
  app.click("policy-docs/policy.md")
  assert.match(app.text(), /No criterion links/)
  const permission = Promise.withResolvers()
  app.workspace.StatAsync = () => permission.promise
  app.click("open-file")
  app.switch({ ...scope, id: "ses_other" })
  permission.resolve({ exists: true, isDir: false })
  await app.dispose()
  assert.equal(app.files.length, 1)
})

test("completion can show a pending PR, and the next revision separates the old handoff from new evidence gaps", async () => {
  const app = host()
  app.text()
  const prepared = record(record(goal(), "one", "file", "test/a.ts"), "two", "manual", "Browser")
  const completed = completeGoal(prepared, prepared.revision, { actor: "agent", summary: "PR handoff pending" }, now)
  await app.reply(snapshot(completed))
  assert.match(app.text(), /Complete · Goal revision/)
  assert.match(app.text(), /2 of 2 criteria/)
  assert.match(app.text(), /PR handoff pending/)
  assert.match(app.text(), /does not establish PR approval or merge/)
  app.change()
  const reopened = reopenGoal(completed, completed.revision, "Check the second open", now)
  await app.reply(snapshot(reopened))
  assert.match(app.text(), /Reopened · Check the second open/)
  assert.match(app.text(), /0 of 2 criteria/)
  assert.doesNotMatch(app.text(), /PR handoff pending/)
  app.tab("History")
  assert.match(app.text(), /Previous completion/)
  assert.match(app.text(), /PR handoff pending/)
  await app.dispose()
})

test("review states, recovery recommendations and saved history stay separate from criterion evidence", async () => {
  const app = host()
  app.text()
  const data = record(record(goal(), "one", "manual", "Browser"), "two", "review", "Check")
  await app.reply(snapshot(data))
  assert.match(app.text(), /Review optional/)
  app.tab("Review")
  const pending = beginReview(data, "required", now)
  for (const [problem, message] of [[undefined, /Wait for the host/], ["child-output-unavailable", /goal.status once/], ["invalid-invocation-marker", /new reviewer/]]) {
    app.change()
    await app.reply(snapshot({ ...pending, awaitingReview: { ...pending.awaitingReview, problem } }, "required"))
    assert.match(app.text(), message)
    if (problem === "invalid-invocation-marker") assert.match(app.text(), /Review unverifiable/)
    if (problem === "child-output-unavailable") assert.match(app.text(), /could not read the reviewer’s output/)
  }
  app.change()
  await app.reply(snapshot({ ...pending, revision: 12 }, "required"))
  assert.match(app.text(), /expected goal revision 3, found 12/)
  const pass = recordReview(pending, pending.revision, "required", "call", "pass", [], now)
  app.change()
  await app.reply(snapshot(pass, "required"))
  assert.match(app.text(), /Review passed/)
  app.change()
  const edited = changeGoal(pass, pass.revision, { type: "task.add", id: "more", text: "Do more" }, now)
  await app.reply(snapshot(edited, "required"))
  assert.match(app.text(), /Review is stale/)
  app.change()
  const reopened = goal()
  reopened.completionHistory = [{
    reason: "Check again", reopenedAt: now, review: pass.review,
    completion: { actor: "agent", summary: "First attempt. PR handoff pending", at: now },
  }]
  reopened.tasks = [{ id: "more", text: "Do more", status: "cancelled", required: false, reason: "Superseded" }]
  reopened.removedTasks = [{ id: "old", reason: "Out of scope", removedAt: now }]
  await app.reply(snapshot(reopened, "required"))
  assert.match(app.text(), /Review required/)
  assert.doesNotMatch(app.text(), /First attempt/)
  app.tab("History")
  assert.match(app.text(), /First attempt. PR handoff pending/)
  assert.match(app.text(), /Check again/)
  assert.match(app.text(), /Pass/)
  app.tab("Tasks")
  assert.match(app.text(), /Cancelled · Optional/)
  assert.match(app.text(), /Superseded/)
  assert.match(app.text(), /Out of scope/)
  await app.dispose()
})

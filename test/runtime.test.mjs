import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { cp, mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { publishBuild } from "../build.mjs"

const PASS = 'GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}'
const BLOCKED = 'GOAL_LITE_REVIEW_JSON: {"verdict":"blocked","findings":[{"id":"fixture-defect","summary":"Final follow-up blocker","severity":"P1","status":"open"}]}'
const RESOLVED = 'GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[{"id":"fixture-defect","summary":"Rechecked fix","severity":"P1","status":"resolved"}]}'
const root = fileURLToPath(new URL("..", import.meta.url))

for (const mode of ["package", "loader", "upgrade"]) test(mode === "upgrade"
  ? "OpenCode V2 retains a goal when upgrading the server-only link to the Desktop package"
  : `OpenCode V2 captures one review and protects reused-reviewer completions (${mode})`, {
  skip: !process.env.OPENCODE_BIN,
  timeout: 40_000,
}, async () => {
  const fixture = await mkdtemp(join(tmpdir(), "goal-lite-runtime-"))
  let releaseReview
  const reviewGate = new Promise((resolve) => { releaseReview = resolve })
  let reviewerStarted
  const started = new Promise((resolve) => { reviewerStarted = resolve })
  let reportReceived
  const reported = new Promise((resolve) => { reportReceived = resolve })
  let releaseWorker
  const workerGate = new Promise((resolve) => { releaseWorker = resolve })
  let releasePartial
  const partialGate = new Promise((resolve) => { releasePartial = resolve })
  let partialStarted
  const partialReady = new Promise((resolve) => { partialStarted = resolve })
  let partialReceived
  const partialReported = new Promise((resolve) => { partialReceived = resolve })
  let blockedReceived
  const blockedReported = new Promise((resolve) => { blockedReceived = resolve })
  let resolvedReceived
  const resolvedReported = new Promise((resolve) => { resolvedReceived = resolve })
  let reviewerRequests = 0
  let childID
  let followup = false
  let parentRequests = 0
  let modelRequests = 0
  const model = createServer(async (request, response) => {
    try {
      let body = ""
      for await (const chunk of request) body += chunk
      const input = JSON.parse(body)
      modelRequests++
      const child = input.model === "fixture-reviewer"
      const worker = input.model === "fixture-worker"
      if (worker) await workerGate
      if (child) {
        reviewerRequests++
        if (reviewerRequests === 1) { reviewerStarted(); await reviewGate }
        if (reviewerRequests === 3) { partialStarted(); await partialGate }
      }
      if (!child && !worker) {
        const messages = JSON.stringify(input.messages)
        childID ??= messages.match(/working in the background \(sessionID: (ses_[A-Za-z0-9]+)/)?.[1]
        if (messages.includes("GOAL_LITE_REVIEW_JSON:")) reportReceived()
        if (messages.includes("Background work still running:")) partialReceived()
        if (messages.includes("Final follow-up blocker")) blockedReceived()
        if (messages.includes("Rechecked fix")) resolvedReceived()
      }
      const launch = !child && !worker && (parentRequests++ === 0 || followup)
      if (launch) followup = false
      const nested = child && reviewerRequests === 2
      const tool = launch || nested
      const arguments_ = nested
        ? { agent: "worker", description: "Held worker", prompt: "Return the fixture worker result." }
        : { agent: "reviewer", description: "Review fixture", prompt: "Return the fixture review report.", ...(childID ? { sessionID: childID } : {}) }
      const content = worker ? "Worker finished." : child
        ? reviewerRequests === 4 ? BLOCKED : reviewerRequests >= 5 ? RESOLVED : PASS
        : "The fixture parent is idle."
      const invocation = [...JSON.stringify(input.messages).matchAll(/GOAL_LITE_REVIEW_INVOCATION: ([0-9a-f-]{36})/g)].at(-1)?.[1]
      const output = child && invocation ? `GOAL_LITE_REVIEW_INVOCATION: ${invocation}\n${content}` : content
      const delta = tool
        ? { role: "assistant", tool_calls: [{ index: 0, id: `call_fixture_${modelRequests}`, type: "function", function: { name: "subagent", arguments: JSON.stringify(arguments_) } }] }
        : { role: "assistant", content: output }
      response.writeHead(200, { "content-type": "text/event-stream" })
      for (const [part, finish] of [[delta, null], [{}, tool ? "tool_calls" : "stop"]]) {
        response.write(`data: ${JSON.stringify({ id: "chatcmpl-fixture", object: "chat.completion.chunk", created: 1, model: input.model, choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`)
      }
      response.end("data: [DONE]\n\n")
    } catch {
      response.writeHead(500)
      response.end()
    }
  })
  await new Promise((resolve) => { model.listen(0, "127.0.0.1", resolve) })
  let server
  let log = ""
  async function waitFor(operation) {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
      try { const value = await operation(); if (value) return value } catch (error) { if (error.code !== "ENOENT") throw error }
      if (server?.exitCode !== null && server?.exitCode !== undefined) throw new Error(`Fixture server exited: ${log.slice(-4000)}`)
      await delay(25)
    }
    throw new Error(`Fixture did not become ready: ${log.slice(-4000)}`)
  }
  const deadline = (promise) => Promise.race([
    promise,
    delay(10_000, undefined, { ref: false }).then(() => { throw new Error("Fixture model event timed out") }),
  ])
  try {
    await symlink(join(root, "node_modules"), join(fixture, "node_modules"))
    let oldBuildID
    const packageDirectory = join(fixture, "goal-lite")
    const dist = join(packageDirectory, "dist")
    const loaderFile = join(packageDirectory, "loader.js")
    if (mode !== "package") {
      await mkdir(dist, { recursive: true })
      await symlink(join(root, "node_modules"), join(packageDirectory, "node_modules"))
      const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
      await writeFile(join(packageDirectory, "package.json"), JSON.stringify({ ...manifest, exports: { ".": "./dist/plugin.js" } }))
      for (const name of ["plugin", "core", "codec", "schema", "rpc", "store", "review", "reviewer"]) {
        await cp(join(root, "dist", `${name}.js`), join(dist, `${name}.js`))
      }
    }
    if (mode === "loader") {
      const core = await readFile(join(dist, "core.js"), "utf8")
      await writeFile(join(dist, "core.js"), core.replace('completionState,', 'completionState: "old-build",'))
      const capture = await readFile(join(dist, "reviewer.js"), "utf8")
      assert.ok(capture.includes('subagent|background-result kind="subagent"'))
      await writeFile(join(dist, "reviewer.js"), capture.replace('subagent|background-result kind="subagent"', "subagent"))
      oldBuildID = await publishBuild(dist)
      await cp(new URL("../loader.js", import.meta.url), loaderFile)
    }
    const config = join(fixture, "config", "opencode")
    const oldLink = join(config, "plugins", "goal-lite.js")
    if (mode === "upgrade") {
      await mkdir(join(config, "plugins"), { recursive: true })
      await symlink(join(dist, "plugin.js"), oldLink)
    }
    const pluginDirectory = join(fixture, "plugin")
    await mkdir(pluginDirectory)
    const pluginFile = join(pluginDirectory, "index.ts")
    const plugin = `
import { Model, Plugin, Provider } from "@opencode/plugin"
import { writeFile } from "node:fs/promises"
export default Plugin.define({
  id: "goal-lite.runtime",
  async setup(ctx) {
    const providerID = Provider.ID.make("fixture")
    await ctx.provider.transform((editor) => editor.add({
      info: { ...Provider.Info.empty(providerID), activation: "enabled", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: ${JSON.stringify(`http://127.0.0.1:${model.address().port}/v1`)}, apiKey: "fixture-only" } },
      models: ["fixture-parent", "fixture-reviewer", "fixture-worker"].map((id) => Model.Info.default(providerID, Model.ID.make(id))),
    }))
    const cleanup = ${mode !== "loader"
      ? 'undefined'
      : `await (await import(${JSON.stringify(pathToFileURL(loaderFile).href)})).default.setup({ ...ctx, options: { requiredReviewer: "reviewer" } })`}
    await ctx.session.hook("title", (event) => { event.result = "Goal Lite fixture" })
    await ctx.command.transform((editor) => editor.add({
      name: "fixture",
      async execute({ sessionID, prompt }) {
        const tools = await ctx.tool.list()
        const call = async (name, input = {}) => JSON.parse((await tools.find((tool) => tool.id === "goal_" + name).execute(input, {
          sessionID, messageID: "msg_fixture", id: "call_fixture", agent: "build", signal: new AbortController().signal, progress: async () => {},
        })).content)
        let result
        if (prompt.text === "prepare") {
          let state = await call("start", { objective: "Verify background review", criteria: [{ id: "works", text: "Works" }], constraints: [], tasks: [] })
          result = await call("update", { expectedRevision: state.goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } } })
          await ctx.session.prompt({ sessionID, text: "Launch the fixture reviewer." })
        } else if (prompt.text === "probe") {
          result = await call("start", { objective: "Verify loaded build", criteria: [{ id: "works", text: "Works" }], constraints: [], tasks: [] })
          result = await call("status")
        } else if (prompt.text === "launch") {
          const state = await call("status")
          result = await call("update", { expectedRevision: state.goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } } })
          await ctx.session.prompt({ sessionID, text: "Launch the fixture reviewer." })
        } else if (prompt.text === "reopen") {
          const state = await call("status")
          result = await call("reopen", { expectedRevision: state.goal.revision, reason: "Verify follow-up receipt isolation" })
          result = await call("update", { expectedRevision: result.goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } } })
        } else if (prompt.text.startsWith("bookkeeping-")) {
          const before = await call("status")
          let message
          try {
            await call("update", { expectedRevision: before.goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } } })
          } catch (error) {
            message = error.message
          }
          result = { before, after: await call("status"), message }
        } else if (prompt.text === "followup") {
          await ctx.session.prompt({ sessionID, text: "Continue the fixture review." })
          result = await call("status")
        } else if (prompt.text === "finish" || prompt.text === "finish-first") {
          const state = await call("status")
          result = await call("finish", { expectedRevision: state.goal.revision, summary: "Fixture reviewed", prHandoff: "pending" })
        } else {
          result = await call("status")
        }
        await writeFile(${JSON.stringify(fixture)} + "/" + prompt.text + ".json", JSON.stringify(result))
      },
    }))
    const generation = Number(await ctx.storage.get("fixture/generation") ?? 0) + 1
    await ctx.storage.set("fixture/generation", generation)
    await writeFile(${JSON.stringify(join(fixture, "generation.json"))}, JSON.stringify(generation))
    return cleanup
  },
})
`
    await writeFile(pluginFile, plugin)
    await writeFile(join(fixture, "opencode.json"), JSON.stringify({
      $schema: "https://opencode.ai/config.json",
      plugins: mode === "package" ? [{ package: root, options: { requiredReviewer: "reviewer" } }, pluginDirectory] : [pluginDirectory],
      model: "fixture/fixture-parent",
      agents: {
        reviewer: { mode: "subagent", model: "fixture/fixture-reviewer", system: "Return the fixture report." },
        worker: { mode: "subagent", model: "fixture/fixture-worker", system: "Return the fixture worker result." },
      },
      experimental: { subagent_depth: 2 },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      mcp: { servers: {} },
    }))
    server = spawn(process.env.OPENCODE_BIN, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: fixture,
      env: {
        PATH: process.env.PATH, HOME: fixture, TMPDIR: tmpdir(),
        OPENCODE_CONFIG_DIR: config,
        OPENCODE_PASSWORD: "fixture-only", OPENCODE_SERVER_PASSWORD: "fixture-only",
        XDG_CONFIG_HOME: join(fixture, "config"), XDG_DATA_HOME: join(fixture, "data"),
        XDG_CACHE_HOME: join(fixture, "cache"), XDG_STATE_HOME: join(fixture, "state"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    server.stdout.on("data", (chunk) => { log += chunk })
    server.stderr.on("data", (chunk) => { log += chunk })
    const url = await waitFor(() => log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0])
    const headers = { authorization: `Basic ${Buffer.from("opencode:fixture-only").toString("base64")}`, "content-type": "application/json" }
    async function request(path, body) {
      const response = await fetch(`${url}${path}`, {
        method: body === undefined ? "GET" : "POST", headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10_000),
      })
      const text = await response.text()
      assert.ok(response.ok, `${path}: ${response.status} ${text}`)
      return text ? JSON.parse(text) : undefined
    }
    const info = await request("/api/info")
    assert.match(info.version, /^2\.(?:[3-9]|[1-9]\d+)\./)
    const session = await request("/api/session", { location: { directory: fixture }, model: { providerID: "fixture", id: "fixture-parent" } })
    const sessionID = session.data.id
    const inspect = async () => (await request(`/api/rpc/goal-lite/inspect?location%5Bdirectory%5D=${encodeURIComponent(fixture)}`, { input: { sessionID } })).output
    const location = `location%5Bdirectory%5D=${encodeURIComponent(fixture)}`
    await request(`/api/plugin?${location}`)
    await waitFor(async () => Number(await readFile(join(fixture, "generation.json"), "utf8")) === 1)
    const command = (text) => request(`/api/session/${sessionID}/command`, { name: "fixture", text })
    if (mode === "upgrade") {
      await command("probe")
      const before = JSON.parse(await readFile(join(fixture, "probe.json"), "utf8"))
      assert.equal(before.runtime.buildID, "unidentified")
      await cp(join(root, "src/gui"), join(packageDirectory, "src/gui"), { recursive: true })
      await cp(join(root, "loader.js"), loaderFile)
      const buildID = await publishBuild(dist)
      await cp(join(root, "package.json"), join(packageDirectory, "package.json"))
      await symlink(packageDirectory, join(config, "goal-lite"))
      await unlink(oldLink)
      await writeFile(join(config, "opencode.json"), JSON.stringify({ plugins: ["./goal-lite"] }))
      await waitFor(async () => {
        const registry = await request(`/api/plugin?${location}`)
        return registry.data.some(entry => entry.id === "goal-lite" && entry.features.gui && entry.state.status === "active")
      })
      await command("upgraded")
      const after = JSON.parse(await readFile(join(fixture, "upgraded.json"), "utf8"))
      assert.deepEqual(after.goal, before.goal)
      assert.equal((await inspect()).goal.objective, "Verify loaded build")
      assert.equal(after.runtime.buildID, buildID)
      const gui = await request(`/api/plugin/gui?${location}&id=goal-lite&include=files`)
      assert.ok(gui.data.files.some(file => file.path === "panel.ts"))
      assert.equal(modelRequests, 0)
      return
    }
    if (mode === "package") {
      const entries = await waitFor(async () => {
        const registry = await request(`/api/plugin?${location}`)
        const matching = registry.data.filter(entry => entry.id === "goal-lite")
        return matching.length > 0 && matching
      })
      assert.equal(entries.length, 1)
      assert.equal(entries[0].state.status, "active")
      assert.ok(entries[0].features.server && entries[0].features.gui)
      const { data } = await request(`/api/plugin/gui?${location}&id=goal-lite&include=files`)
      assert.equal(data.files.find(file => file.path === "init.ts")?.content, await readFile(join(root, "src/gui/init.ts"), "utf8"))
    }
    assert.deepEqual(await inspect(), { sessionID, state: "empty" })
    const events = await fetch(`${url}/api/event`, { headers, signal: AbortSignal.timeout(10000) })
    assert.ok(events.ok)
    async function firstChange() {
      let buffer = ""
      for await (const chunk of events.body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk
        const lines = buffer.split("\n")
        buffer = lines.pop()
        for (const line of lines) {
          if (!line.startsWith("data:")) continue
          const event = JSON.parse(line.slice(5))
          if (event.type === "rpc.goal-lite.changed") return event
        }
      }
      assert.fail("Event stream closed without a change")
    }
    if (mode === "loader") {
      await command("probe")
      const before = JSON.parse(await readFile(join(fixture, "probe.json"), "utf8"))
      assert.equal(before.assessment.completionState, "old-build")
      assert.equal(before.runtime.buildID, oldBuildID)
      assert.equal(before.runtime.hostVersion, info.version)
      for (const name of ["core", "reviewer"]) await cp(join(root, "dist", `${name}.js`), join(dist, `${name}.js`))
      const buildID = await publishBuild(dist)
      assert.notEqual(buildID, oldBuildID)
      await writeFile(pluginFile, plugin + "\n// Reload the real loader after rebuilding its transitive modules.\n")
      await waitFor(async () => Number(await readFile(join(fixture, "generation.json"), "utf8")) > 1)
      await command("upgraded")
      const upgraded = JSON.parse(await readFile(join(fixture, "upgraded.json"), "utf8"))
      assert.equal(upgraded.runtime.buildID, buildID)
      assert.equal(upgraded.assessment.completionState, "preparing")
      assert.equal(upgraded.goal.id, before.goal.id)
      assert.equal(upgraded.goal.revision, before.goal.revision)
      await command("launch")
    } else {
      await command("prepare")
    }
    const change = await firstChange()
    assert.deepEqual(change.data, { sessionID })
    assert.equal(change.location.directory, fixture)
    await deadline(started)
    await request(`/api/experimental/session/${sessionID}/wait`, {})
    await command("pending")
    const pending = JSON.parse(await readFile(join(fixture, "pending.json"), "utf8"))
    if (mode === "package") {
      const manifest = JSON.parse(await readFile(join(root, "dist/build.json"), "utf8"))
      assert.equal(pending.runtime.buildID, manifest.buildID)
    }
    assert.equal(pending.assessment.readyForCompletion, false)
    assert.equal(pending.assessment.completionState, "awaiting-review")
    const snapshot = await inspect()
    assert.equal(snapshot.assessment.reviewGate.pending.recovery, "wait")
    assert.equal(snapshot.goal.revision, pending.goal.revision)
    const assertProtected = async (phase) => {
      await command(`bookkeeping-${phase}`)
      const result = JSON.parse(await readFile(join(fixture, `bookkeeping-${phase}.json`), "utf8"))
      assert.match(result.message, /allowReviewInvalidation/)
      assert.deepEqual(result.before, result.after)
    }
    await assertProtected("pending")

    const initialGeneration = Number(await readFile(join(fixture, "generation.json"), "utf8"))
    await writeFile(pluginFile, plugin + "\n// Reload the fixture plugin while the reviewer is running.\n")
    await waitFor(async () => Number(await readFile(join(fixture, "generation.json"), "utf8")) > initialGeneration)
    await assertProtected("reloaded")
    releaseReview()
    await deadline(reported)
    await request(`/api/experimental/session/${sessionID}/wait`, {})
    await command("completed")
    assert.equal(JSON.parse(await readFile(join(fixture, "completed.json"), "utf8")).assessment.readyForCompletion, true)
    await assertProtected("passed")
    assert.equal(reviewerRequests, 1)
    await command("finish-first")
    const first = JSON.parse(await readFile(join(fixture, "finish-first.json"), "utf8"))
    assert.equal(first.goal.status, "complete")
    assert.equal(first.assessment.completionState, "complete")
    assert.equal(first.goal.review.reviewer, "reviewer")
    assert.match((await inspect()).goal.completion.summary, /PR handoff pending/)
    assert.equal(reviewerRequests, 1, "Completion must not need a redundant review")
    await command("reopen")

    assert.ok(childID, "The parent must receive the first child handle")
    followup = true
    await command("followup")
    await deadline(partialReady)
    await request(`/api/experimental/session/${sessionID}/wait`, {})
    const generation = Number(await readFile(join(fixture, "generation.json"), "utf8"))
    await writeFile(pluginFile, plugin + "\n// Reload with an older completed notice and a partial follow-up.\n")
    await waitFor(async () => Number(await readFile(join(fixture, "generation.json"), "utf8")) > generation)
    releasePartial()
    await deadline(partialReported)
    await request(`/api/experimental/session/${sessionID}/wait`, {})
    await command("partial")
    assert.equal(JSON.parse(await readFile(join(fixture, "partial.json"), "utf8")).assessment.readyForCompletion, false)

    releaseWorker()
    await deadline(blockedReported)
    await request(`/api/experimental/session/${sessionID}/wait`, {})
    await command("blocked")
    const blocked = JSON.parse(await readFile(join(fixture, "blocked.json"), "utf8"))
    assert.equal(blocked.assessment.reviewGate.verdict, "blocked")
    assert.equal(blocked.assessment.reviewGate.blockers.length, 1)

    followup = true
    await command("followup")
    await deadline(resolvedReported)
    await request(`/api/experimental/session/${sessionID}/wait`, {})
    await command("finish")
    const finished = JSON.parse(await readFile(join(fixture, "finish.json"), "utf8"))
    assert.equal(finished.goal.status, "complete")
    assert.equal(finished.goal.id, pending.goal.id)
    assert.equal(finished.goal.review.reviewer, "reviewer")
    assert.ok(modelRequests >= 8)
  } catch (error) {
    try {
      const diagnostics = await readFile(join(fixture, "data", "opencode", "log", "opencode.log"), "utf8")
      error.message += "\n" + diagnostics.split("\n").filter((line) => /level=(WARN|ERROR)|failed to load|invalid/i.test(line)).slice(-10).join("\n")
    } catch { error.message += "\nNo fixture diagnostics available." }
    throw error
  } finally {
    releaseReview()
    releasePartial()
    releaseWorker()
    if (server && server.exitCode === null) {
      const exited = new Promise((resolve) => { server.once("exit", resolve) })
      server.kill("SIGTERM")
      await exited
    }
    model.closeAllConnections()
    await new Promise((resolve) => { model.close(resolve) })
    await rm(fixture, { recursive: true, force: true })
  }
})

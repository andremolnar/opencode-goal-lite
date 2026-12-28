import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import plugin from "../dist/plugin.js"
import { createGoalLitePlugin } from "../dist/plugin.js"
import { GoalStore } from "../dist/store.js"
import { decodeChange, decodeState } from "../dist/codec.js"

test("the reusable V2 plugin has a project-neutral identity", () => {
  assert.equal(plugin.id, "goal-lite")
})

function host(saved = new Map(), implementation = plugin) {
  const tools = new Map()
  const hooks = new Map()
  const events = []
  let inspect
  const counters = { reads: 0, writes: 0, calls: 0 }
  const ctx = {
    location: { directory: "/project", project: { id: "project", canonical: "/no-local-goal-lite-in-this-fixture" } },
    rpc: {
      register: async (definition, handlers) => {
        assert.equal(definition.id, "goal-lite")
        inspect = handlers.inspect
        return {
          events: { emit: async (name, data) => { events.push({ name, data }) } },
          dispose: async () => { inspect = undefined },
        }
      },
    },
    storage: {
      get: async (key) => { counters.reads++; return saved.get(key) },
      set: async (key, value) => { counters.writes++; saved.set(key, structuredClone(value)) },
    },
    tool: {
      hook: async (name, callback) => {
        hooks.set(name, callback)
        return { dispose: async () => hooks.delete(name) }
      },
      transform: async (register) => {
        register({ namespace: () => {}, add: (info) => tools.set(info.name, info) })
        return { dispose: async () => tools.clear() }
      },
    },
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, projectID: "project", location: { directory: "/project" } }),
      hook: async (name, callback) => {
        hooks.set(name, callback)
        return { dispose: async () => hooks.delete(name) }
      },
    },
    event: {
      subscribe: () => [],
    },
  }
  return {
    saved, counters, tools, hooks, ctx, events,
    inspect: (sessionID = "ses-v2") => inspect({ sessionID }, { signal: new AbortController().signal }),
    async start() { return implementation.setup(ctx) },
    async call(name, input, sessionID = "ses-v2") {
      counters.calls++
      return JSON.parse((await tools.get(name).execute(input, { sessionID })).content)
    },
    async context(sessionID = "ses-v2", system = []) {
      await hooks.get("context")({ sessionID, system })
      return system
    },
    async reviewer(report, sessionID = "ses-v2", agent = "quality-reviewer", status = "completed", during) {
      const call = { tool: "subagent", sessionID, id: `call-${crypto.randomUUID()}`, input: { agent } }
      await hooks.get("execute.before")?.(call)
      await during?.()
      await hooks.get("execute.after")({ ...call, status, result: { content: report } })
    },
  }
}

test("required reviewer gate only accepts completed reviewer calls and carries blocking findings until verified resolved", async () => {
  const storage = new Map()
  const configured = createGoalLitePlugin({ requiredReviewer: "quality-reviewer" })
  const runtime = host(storage, configured)
  await runtime.start()
  const start = await runtime.call("start", { objective: "Deliver safe code", criteria: [{ id: "works", text: "Feature works" }], constraints: [], tasks: [] })
  let revision = start.goal.revision
  revision = (await runtime.call("update", { expectedRevision: revision, change: { type: "criterion.record", id: "works", evidence: { kind: "file", reference: "test", summary: "passed" } } })).goal.revision
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "missing")
  await assert.rejects(runtime.call("finish", { expectedRevision: revision, summary: "Too early", prHandoff: "pending" }), /not ready/)
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"blocked","findings":[{"id":"src/file:12","summary":"Security defect","severity":"P1","status":"open"}]}')
  let state = await runtime.call("status", {})
  assert.equal(state.assessment.reviewGate.blockers.length, 1)
  const edited = await runtime.call("update", { expectedRevision: state.goal.revision, change: { type: "criterion.edit", id: "works", text: "Updated acceptance" } })
  assert.equal(edited.assessment.reviewGate.blockers.length, 1)
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}')
  state = await runtime.call("status", {})
  assert.equal(state.assessment.reviewGate.verdict, "blocked", "Omitting a prior P1 cannot resolve it")
  const reRecorded = await runtime.call("update", { expectedRevision: state.goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "file", reference: "new test", summary: "passed" } } })
  assert.equal(reRecorded.assessment.reviewGate.blockers.length, 1)
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[{"id":"src/file:12","summary":"Fixed and rechecked","severity":"P1","status":"resolved"}]}')
  state = await runtime.call("status", {})
  assert.equal(state.assessment.readyForCompletion, true)
  const restarted = host(storage, configured)
  await restarted.start()
  const restored = await restarted.call("status", {})
  assert.equal(restored.assessment.reviewGate.verdict, "pass")
  await assert.rejects(restarted.call("finish", { expectedRevision: restored.goal.revision, summary: "Implementation done" }), /Declare PR handoff/)
  const finished = await restarted.call("finish", { expectedRevision: restored.goal.revision, summary: "Implementation done", prHandoff: "pending" })
  assert.equal(finished.goal.status, "complete")
  assert.match(finished.goal.completion.summary, /PR handoff pending/)
  assert.equal(finished.nextSteps.length, 1)
})

test("unknown reviewer, failed call, and malformed or forged goal evidence cannot satisfy the gate", async () => {
  const runtime = host(new Map(), createGoalLitePlugin({ requiredReviewer: "quality-reviewer" }))
  await runtime.start()
  await runtime.call("start", { objective: "Checked change", criteria: [{ id: "c", text: "Checked" }], constraints: [], tasks: [] })
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}', "ses-v2", "other-agent")
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "missing")
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}', "ses-v2", "quality-reviewer", "error")
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "blocked")
  await runtime.reviewer("Reviewer found no problems, but did not supply a machine-readable report")
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "blocked")
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}\nNot the final line')
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "blocked")
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: incomplete\nGOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}')
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "blocked")
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[{"id":"critical","summary":"Still open","severity":"high","status":"open"}]}')
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "blocked")
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[{"id":"critical","summary":"Rechecked","severity":"high","status":"resolved"}]}')
  await runtime.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}')
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "pass")
  await runtime.hooks.get("execute.after")({ tool: "shell", sessionID: "ses-v2", id: "forged", input: { agent: "quality-reviewer" }, status: "completed", result: { content: 'GOAL_LITE_REVIEW_JSON: {"verdict":"blocked","findings":[]}' } })
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "pass")
  const changed = await runtime.call("update", { expectedRevision: (await runtime.call("status", {})).goal.revision, change: { type: "criterion.edit", id: "c", text: "New scope" } })
  assert.equal(changed.assessment.reviewGate.verdict, "blocked")
})

test("a reviewer pass before work or across an in-flight goal update cannot complete the goal", async () => {
  const runtime = host(new Map(), createGoalLitePlugin({ requiredReviewer: "quality-reviewer" }))
  await runtime.start()
  await runtime.call("start", { objective: "Finish and review", criteria: [{ id: "works", text: "Works" }], constraints: [], tasks: [] })
  const pass = 'GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}'
  await runtime.reviewer(pass)
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "pass")
  const updated = await runtime.call("update", { expectedRevision: (await runtime.call("status", {})).goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "file", reference: "test", summary: "passed" } } })
  assert.equal(updated.assessment.reviewGate.verdict, "blocked")
  await assert.rejects(runtime.call("finish", { expectedRevision: updated.goal.revision, summary: "Too soon", prHandoff: "pending" }), /not ready/)
  await runtime.reviewer(pass, "ses-v2", "quality-reviewer", "completed", async () => {
    const current = await runtime.call("status", {})
    await runtime.call("update", { expectedRevision: current.goal.revision, change: { type: "task.add", id: "extra", text: "New work" } })
  })
  assert.equal((await runtime.call("status", {})).assessment.reviewGate.verdict, "blocked")
})

test("reopen is revision-checked, survives restart, and cannot reuse a completed review", async () => {
  const saved = new Map()
  const configured = createGoalLitePlugin({ requiredReviewer: "quality-reviewer" })
  const first = host(saved, configured)
  await first.start()
  let state = await first.call("start", { objective: "Ship a feature", criteria: [{ id: "works", text: "It works" }], constraints: [{ id: "safe", text: "Stay local" }], tasks: [{ id: "build", text: "Build it" }] })
  const update = async (change) => { state = await first.call("update", { expectedRevision: state.goal.revision, change }); return state }
  await update({ type: "task.status", id: "build", status: "done" })
  await update({ type: "criterion.record", id: "works", evidence: { kind: "file", reference: "old", summary: "Looked good" } })
  await update({ type: "constraint.review", id: "safe", note: "Local only" })
  await first.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}')
  state = await first.call("status", {})
  const finished = await first.call("finish", { expectedRevision: state.goal.revision, summary: "First attempt", prHandoff: "open" })
  const revision = finished.goal.revision
  await assert.rejects(first.call("update", { expectedRevision: revision, change: { type: "task.add", id: "fix", text: "Fix it" } }), /cannot be changed/)
  await assert.rejects(first.call("reopen", { expectedRevision: revision, reason: "  " }), /Reopening reason/)
  await assert.rejects(first.call("reopen", { expectedRevision: revision - 1, reason: "Missed scenario" }), /Goal changed/)
  const reopened = await first.call("reopen", { expectedRevision: revision, reason: "User found a missing scenario" })
  assert.equal(reopened.goal.status, "active")
  assert.equal(reopened.goal.tasks[0].status, "done")
  assert.equal(reopened.goal.completionHistory[0].completion.summary, "First attempt")
  assert.equal(reopened.goal.completionHistory[0].review.verdict, "pass")
  assert.equal(reopened.assessment.reviewGate.verdict, "blocked")
  assert.deepEqual(reopened.assessment.missingCriteria, ["works"])
  assert.deepEqual(reopened.assessment.unreviewedConstraints, ["safe"])
  await assert.rejects(first.call("finish", { expectedRevision: reopened.goal.revision, summary: "Too soon", prHandoff: "open" }), /not ready/)
  assert.equal((await first.context()).length, 1)

  const second = host(saved, configured)
  await second.start()
  state = await second.call("status", {})
  assert.deepEqual(state.goal.completionHistory, reopened.goal.completionHistory)
  const revise = async (change) => { state = await second.call("update", { expectedRevision: state.goal.revision, change }); return state }
  await revise({ type: "task.add", id: "fix", text: "Cover missing scenario" })
  await revise({ type: "task.status", id: "fix", status: "done" })
  await revise({ type: "criterion.record", id: "works", evidence: { kind: "command", reference: "npm test", summary: "Rechecked" } })
  await revise({ type: "constraint.review", id: "safe", note: "Confirmed local" })
  await assert.rejects(second.call("finish", { expectedRevision: state.goal.revision, summary: "Not reviewed", prHandoff: "open" }), /not ready/)
  await second.reviewer('GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}')
  state = await second.call("status", {})
  const finishedAgain = await second.call("finish", { expectedRevision: state.goal.revision, summary: "User scenario covered", prHandoff: "open" })
  assert.equal(finishedAgain.goal.completionHistory.length, 1)
  assert.equal(finishedAgain.goal.completion.summary, "User scenario covered")
  const reopenedAgain = await second.call("reopen", { expectedRevision: finishedAgain.goal.revision, reason: "One more issue" })
  assert.equal(reopenedAgain.goal.completionHistory.length, 2)
  assert.equal(reopenedAgain.goal.completionHistory[1].completion.summary, "User scenario covered")
})

test("V2 adapter persists, serializes concurrent writes, rehydrates after simulated compaction and host restart", async () => {
  const state = new Map()
  const first = host(state)
  const cleanup = await first.start()
  assert.deepEqual([...first.tools.keys()], ["start", "status", "update", "reopen", "finish"])
  const created = await first.call("start", {
    objective: "Ship a well-tested tiny goal plugin", criteria: [{ id: "works", text: "The saved goal survives compaction" }],
    constraints: [{ id: "no-rerun", text: "Never automatically rerun tests" }],
    tasks: [{ id: "storage", text: "Persist the state", required: true }],
  })
  assert.equal(created.goal.revision, 1)
  assert.deepEqual(created.assessment.openRequiredTasks, ["storage"])
  assert.equal(state.size, 1)
  assert.equal(first.counters.writes, 1)
  const edit = (revision, change) => first.call("update", { expectedRevision: revision, change })
  const [changed, stale] = await Promise.allSettled([
    edit(1, { type: "task.status", id: "storage", status: "done" }),
    edit(1, { type: "task.add", id: "extra", text: "Should not be committed" }),
  ])
  assert.equal(changed.status, "fulfilled")
  assert.equal(stale.status, "rejected")
  assert.match(stale.reason.message, /Goal changed/)
  assert.equal(first.counters.writes, 2)
  await cleanup()
  assert.equal(first.tools.size, 0)
  assert.equal(first.hooks.size, 0)

  const second = host(state)
  const dispose = await second.start()
  const afterCompaction = await second.context()
  assert.equal(afterCompaction.length, 1)
  assert.match(afterCompaction[0].text, /tools.goal.status/)
  assert.match(afterCompaction[0].text, /storage/)
  assert.doesNotMatch(afterCompaction[0].text, /Ship a well-tested/)
  await second.context("ses-v2", afterCompaction)
  assert.equal(afterCompaction.length, 1)
  const restored = await second.call("status", {})
  assert.equal(restored.goal.revision, 2)
  assert.equal(restored.goal.tasks[0].status, "done")
  assert.equal((await second.call("status", {}, "other-session")).goal, null)
  assert.deepEqual(restored.assessment.missingCriteria, ["works"])
  assert.deepEqual(restored.assessment.unreviewedConstraints, ["no-rerun"])
  assert.equal(second.counters.writes, 0)
  assert.equal(second.counters.calls, 2, "No hidden verifier calls")
  await assert.rejects(second.call("finish", { expectedRevision: 2, summary: "Not yet" }), /not ready/)
  const recorded = await second.call("update", { expectedRevision: 2, change: { type: "criterion.record", id: "works", evidence: { kind: "review", reference: "host test", summary: "state restored" } } })
  assert.equal(recorded.goal.criteria[0].evidence.recordedAt > 0, true)
  assert.equal(recorded.assessment.readyForCompletion, false)
  const reviewed = await second.call("update", { expectedRevision: 3, change: { type: "constraint.review", id: "no-rerun", note: "Only explicit test invocation observed" } })
  assert.equal(reviewed.assessment.readyForCompletion, true)
  const result = await second.call("finish", { expectedRevision: 4, summary: "Tests passed; evidence is an agent report, not an independent proof." })
  assert.equal(result.goal.status, "complete")
  assert.equal(result.goal.completion.actor, "agent")
  assert.deepEqual(await second.context(), [])
  await dispose()
})

test("large plans keep the per-turn reminder bounded", async () => {
  const runtime = host()
  await runtime.start()
  const tasks = Array.from({ length: 100 }, (_, i) => ({ id: `step-${i}`, text: `Deliver ${i}` }))
  await runtime.call("start", { objective: "Big but bounded plan", criteria: [{ id: "ok", text: "Complete" }], constraints: [], tasks })
  const [note] = await runtime.context()
  assert.ok(note.text.length < 1800)
  assert.match(note.text, /"count":100/)
  assert.doesNotMatch(note.text, /step-99/)
})

test("Code Mode describes valid change variants and validates citation fields before execution", async () => {
  const runtime = host()
  const dispose = await runtime.start()
  const { input, options } = runtime.tools.get("update")
  assert.equal(options.codemode, true)
  const schema = input["~standard"]
  const changes = schema.jsonSchema.input({ target: "draft-2020-12" }).properties.change.oneOf
  const operation = name => changes.find(item => item.properties.type.const === name)
  const citation = operation("criterion.record").properties.evidence
  assert.deepEqual(citation.required, ["kind", "reference", "summary"])
  assert.equal(citation.properties.recordedAt, undefined)
  assert.ok(operation("task.status").properties.status.enum.includes("blocked"))
  assert.ok(operation("policy.set").properties.adrs)
  const change = { type: "criterion.record", id: "c", evidence: { kind: "file", reference: "test/panel.test.mjs" } }
  assert.ok((await schema.validate({ expectedRevision: 1, change })).issues)
  change.evidence.summary = "Checked keyboard navigation"
  assert.equal((await schema.validate({ expectedRevision: 1, change })).issues, undefined)
  assert.equal(runtime.counters.writes, 0)
  await dispose()
})

test("inspection checks session access before storage and returns only scoped, decoded state", async () => {
  const runtime = host()
  const close = await runtime.start()
  assert.deepEqual(await runtime.inspect(), { sessionID: "ses-v2", state: "empty" })
  await runtime.call("start", { objective: "A", criteria: [{ id: "c", text: "Checked" }] })
  assert.deepEqual(runtime.events, [{ name: "changed", data: { sessionID: "ses-v2" } }])
  const stored = runtime.saved.get("sessions/ses-v2/goal")
  stored.transcript = "private"
  stored.criteria[0].output = "private"
  const snapshot = await runtime.inspect()
  assert.equal(snapshot.goal.objective, "A")
  assert.equal(snapshot.assessment.reviewGate, undefined)
  assert.doesNotMatch(JSON.stringify(snapshot), /private/)
  assert.equal((await runtime.inspect("other")).state, "empty")
  runtime.saved.set("sessions/other/goal", stored)
  assert.deepEqual(await runtime.inspect("other"), { sessionID: "other", state: "unreadable" })
  const reads = runtime.counters.reads
  const info = await runtime.ctx.session.get({ sessionID: "ses-v2" })
  for (const session of [{ ...info, id: "other" }, { ...info, projectID: "other" }, { ...info, location: { directory: "/other" } }, null]) {
    runtime.ctx.session.get = async () => {
      if (!session) throw new Error("Private session detail")
      return session
    }
    assert.deepEqual(await runtime.inspect(), { sessionID: "ses-v2", state: "unavailable" })
  }
  assert.equal(runtime.counters.reads, reads)
  assert.equal(runtime.counters.writes, 1)
  await close()
  assert.throws(() => runtime.inspect())
})

test("live inspections distinguish an objective edit from reopening the same completed goal", async () => {
  const runtime = host()
  const close = await runtime.start()
  await runtime.call("start", {
    objective: "A", criteria: [{ id: "c", text: "Checked" }],
    tasks: [{ id: "t", text: "Build" }], constraints: [{ id: "s", text: "Local" }],
  })
  const revision = async () => (await runtime.inspect()).goal.revision
  const update = async change => runtime.call("update", { expectedRevision: await revision(), change })
  const prepare = async () => {
    await update({ type: "task.status", id: "t", status: "done" })
    await update({ type: "criterion.record", id: "c", evidence: { kind: "manual", reference: "Browser", summary: "Passed on commit A" } })
    await update({ type: "constraint.review", id: "s", note: "Local" })
  }
  await prepare()
  await update({ type: "goal.pause" })
  assert.equal((await runtime.inspect()).assessment.completionState, "paused")
  await update({ type: "goal.resume" })
  await update({ type: "objective.set", text: "B" })
  const reset = await runtime.inspect()
  assert.equal(reset.goal.tasks[0].status, "todo")
  assert.equal(reset.goal.criteria[0].evidence, undefined)
  assert.equal(reset.goal.constraints[0].review, undefined)
  await prepare()
  await runtime.call("finish", { expectedRevision: await revision(), summary: "First completion", prHandoff: "pending" })
  const complete = await runtime.inspect()
  assert.equal(complete.assessment.completionState, "complete")
  assert.match(complete.goal.completion.summary, /PR handoff pending/)
  await runtime.call("reopen", { expectedRevision: await revision(), reason: "Missing test" })
  const reopened = await runtime.inspect()
  assert.equal(reopened.goal.status, "active")
  assert.equal(reopened.goal.tasks[0].status, "done")
  assert.equal(reopened.goal.completionHistory[0].reason, "Missing test")
  assert.deepEqual(reopened.goal.completionHistory[0].completion, complete.goal.completion)
  assert.deepEqual(reopened.assessment.missingCriteria, ["c"])
  assert.deepEqual(reopened.assessment.unreviewedConstraints, ["s"])
  assert.equal(runtime.events.length, runtime.counters.writes)
  await close()
})

test("stored state rejects corruption and cannot silently overwrite a session goal", async () => {
  const memory = new Map()
  const runtime = host(memory)
  await runtime.start()
  const payload = { objective: "A", criteria: [{ id: "c", text: "Checked" }], constraints: [], tasks: [] }
  await runtime.call("start", payload)
  await assert.rejects(runtime.call("start", payload), /already has a goal/)
  const key = [...memory.keys()][0]
  const wrongSession = structuredClone(memory.get(key))
  wrongSession.sessionID = "other"
  assert.throws(() => decodeState(wrongSession, "ses-v2"), /mismatched/)
  for (const field of ["tasks", "constraints", "removedTasks"]) {
    const partial = structuredClone(memory.get(key))
    delete partial[field]
    assert.throws(() => decodeState(partial, "ses-v2"))
  }
  memory.set(key, { ...memory.get(key), schemaVersion: 22 })
  await assert.rejects(runtime.call("status", {}), /Incompatible/)
  await assert.rejects(runtime.context(), /Incompatible/)
  assert.equal(memory.get(key).schemaVersion, 22)
})

test("codec limits input, rejects unknown operations and assigns its own evidence time", () => {
  assert.throws(() => decodeChange({ type: "shell.run", command: "rm -rf" }, 1), /Unsupported/)
  assert.throws(() => decodeChange({ type: "task.status", id: "a", status: "blessed" }, 1), /Invalid task status/)
  assert.throws(() => decodeChange({ type: "task.add", id: "bad\n", text: "do" }, 1), /ID/)
  assert.equal(decodeChange({ type: "criterion.record", id: "c", evidence: { kind: "command", reference: "unit test", summary: "passed", recordedAt: 0 } }, 99).evidence.recordedAt, 99)
  assert.throws(() => decodeChange({ type: "policy.set", adrs: ["../other/secret"], review: [] }, 99), /relative project paths/)
  assert.throws(() => decodeChange({ type: "policy.set", adrs: ["docs/one.md", "docs/one.md"], review: [] }, 99), /unique/)
  assert.throws(() => decodeChange({ type: "policy.set", adrs: ["C:/other/secret"], review: [] }, 99), /relative project paths/)
  assert.throws(() => decodeChange({ type: "policy.set", adrs: [], review: Array(11).fill("guide.md") }, 99), /at most 10/)
  assert.throws(() => decodeChange({ type: "goal.reopen", reason: "bypass" }, 99), /Unsupported/)
})

test("stored completion history is validated without breaking legacy completed goals", async () => {
  const memory = new Map()
  const runtime = host(memory)
  await runtime.start()
  let state = await runtime.call("start", { objective: "Small goal", criteria: [{ id: "done", text: "Done" }], constraints: [], tasks: [] })
  state = await runtime.call("update", { expectedRevision: state.goal.revision, change: { type: "criterion.record", id: "done", evidence: { kind: "manual", reference: "check", summary: "done" } } })
  state = await runtime.call("finish", { expectedRevision: state.goal.revision, summary: "Completed" })
  assert.equal(state.goal.completionHistory, undefined, "Legacy goals need no history")
  const key = [...memory.keys()][0]
  const reopened = await runtime.call("reopen", { expectedRevision: state.goal.revision, reason: "Missed detail" })
  assert.equal(reopened.goal.completionHistory.length, 1)
  const corrupt = structuredClone(memory.get(key))
  corrupt.completionHistory[0].reason = ""
  assert.throws(() => decodeState(corrupt, "ses-v2"), /Reopening reason/)
  corrupt.completionHistory[0].reason = "Fixed"
  corrupt.completionHistory[0].completion.at = -1
  assert.throws(() => decodeState(corrupt, "ses-v2"), /Invalid timestamp/)
})

test("contrasting project references survive compaction and restart without embedding rules in the reminder", async () => {
  const state = new Map()
  const first = host(state)
  await first.start()
  const input = { objective: "Make the outcome work", criteria: [{ id: "outcome", text: "Observable outcome" }], constraints: [], tasks: [] }
  const projects = [
    { session: "orbit", adrs: ["docs/decisions/index.md"], review: ["CONTRIBUTING.md"] },
    { session: "harbor", adrs: ["architecture/records.md"], review: ["process/pull-requests.md", "process/review-checklist.md"] },
  ]
  for (const project of projects) {
    for (const path of [...project.adrs, ...project.review]) {
      const source = await readFile(new URL(`./fixtures/${project.session}/${path}`, import.meta.url), "utf8")
      assert.ok(source.length > 0)
    }
    const started = await first.call("start", input, project.session)
    const updated = await first.call("update", { expectedRevision: started.goal.revision, change: { type: "policy.set", adrs: project.adrs, review: project.review } }, project.session)
    assert.deepEqual(updated.goal.policy, { adrs: project.adrs, review: project.review })
  }
  const writes = first.counters.writes
  const second = host(state)
  await second.start()
  for (const project of projects) {
    const reminder = await second.context(project.session)
    assert.equal(reminder.length, 1)
    assert.match(reminder[0].text, /saved policy references/)
    assert.doesNotMatch(reminder[0].text, /CONTRIBUTING|pull-requests|decisions/)
    const restored = await second.call("status", {}, project.session)
    assert.deepEqual(restored.goal.policy, { adrs: project.adrs, review: project.review })
    assert.doesNotMatch(JSON.stringify(restored.goal), /Require a human approval|single reviewer/)
  }
  assert.equal(first.counters.writes, writes)
  assert.equal(second.counters.writes, 0)
  const key = [...state.keys()].find((value) => value.includes("orbit"))
  const damaged = structuredClone(state.get(key))
  damaged.policy.adrs = ["../outside.md"]
  state.set(key, damaged)
  await assert.rejects(second.call("status", {}, "orbit"), /relative project paths/)
})

test("store never writes a failed transition and serializes after a rejected one", async () => {
  const memory = new Map()
  const store = new GoalStore({ get: async (key) => memory.get(key), set: async (key, value) => memory.set(key, value) })
  await assert.rejects(store.update("s", () => { throw new Error("invalid") }), /invalid/)
  assert.equal(await store.get("s"), undefined)
  await assert.rejects(store.update("s", () => ({ sessionID: "other" })), /Cannot move/)
  assert.equal(memory.size, 0)
})

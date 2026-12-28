import test from "node:test"
import assert from "node:assert/strict"
import { createGoalLitePlugin } from "../dist/plugin.js"

const PASS = 'GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[]}'
const BLOCKED = 'GOAL_LITE_REVIEW_JSON: {"verdict":"blocked","findings":[{"id":"src/file:12","summary":"Security defect","severity":"P1","status":"open"}]}'
const RESOLVED = 'GOAL_LITE_REVIEW_JSON: {"verdict":"pass","findings":[{"id":"src/file:12","summary":"Rechecked fix","severity":"P1","status":"resolved"}]}'
const directory = "/goal-lite-review-fixture"

function host(saved = new Map()) {
  const tools = new Map()
  const hooks = new Map()
  const children = new Map()
  const transcripts = new Map()
  const streams = new Set()
  const deleted = new Set()
  let sequence = 0
  let clock = Date.now() + 1000
  let writes = 0
  let cleanup
  let inspect
  const changes = []
  const ctx = {
    location: { directory, project: { canonical: directory } },
    rpc: {
      register: async (_, handlers) => {
        inspect = handlers.inspect
        return {
          events: { emit: async (name, data) => { changes.push({ name, data }) } },
          dispose: async () => { inspect = undefined },
        }
      },
    },
    storage: {
      get: async (key) => structuredClone(saved.get(key)),
      set: async (key, value) => { writes++; saved.set(key, structuredClone(value)) },
    },
    tool: {
      transform: async (apply) => {
        apply({ namespace() {}, add: (tool) => tools.set(tool.name, tool) })
        return { dispose: async () => tools.clear() }
      },
      hook: async (name, callback) => {
        hooks.set(name, callback)
        return { dispose: async () => hooks.delete(name) }
      },
    },
    session: {
      hook: async (name, callback) => {
        hooks.set(name, callback)
        return { dispose: async () => hooks.delete(name) }
      },
      get: async ({ sessionID }) => {
        if (deleted.has(sessionID)) throw { _tag: "SessionNotFoundError", sessionID, message: "Deleted fixture session" }
        if (children.has(sessionID)) return structuredClone(children.get(sessionID))
        if ([...saved.values()].some((goal) => goal?.sessionID === sessionID)) return { id: sessionID, location: { directory } }
        throw { _tag: "SessionNotFoundError", sessionID, message: "Unknown fixture session" }
      },
      context: async ({ sessionID }) => structuredClone(transcripts.get(sessionID) ?? []),
    },
    event: {
      subscribe({ signal, types }) {
        const stream = { queue: [], waiting: undefined, stopped: false, types }
        streams.add(stream)
        signal.addEventListener("abort", () => {
          stream.stopped = true
          stream.waiting?.(undefined)
          for (const item of stream.queue.splice(0)) item.done()
          streams.delete(stream)
        }, { once: true })
        return (async function* () {
          while (!stream.stopped) {
            const item = stream.queue.shift() ?? await new Promise((resolve) => { stream.waiting = resolve })
            stream.waiting = undefined
            if (!item) return
            yield item.event
            item.done()
          }
        })()
      },
    },
  }
  async function call(name, input = {}, sessionID = "ses_parent") {
    return JSON.parse((await tools.get(name).execute(input, { sessionID })).content)
  }
  function remember(event) {
    if (event.type === "session.synthetic" && event.location?.directory === directory) {
      transcripts.set(event.data.sessionID, [...transcripts.get(event.data.sessionID) ?? [], {
        id: `msg_notice_${++sequence}`, type: "synthetic", time: { created: event.created },
        text: event.data.text, metadata: event.data.metadata,
      }])
    }
  }
  async function emit(event) {
    remember(event)
    assert.equal(streams.size, 1, "The reviewer must subscribe to host completion events")
    await Promise.all([...streams].filter((stream) => stream.types.includes(event.type)).map((stream) => new Promise((done) => {
      const item = { event, done }
      if (stream.waiting) stream.waiting(item)
      else stream.queue.push(item)
    })))
  }
  function boundText(childID, value) {
    const token = children.get(childID).notificationToken
    return token && !value.includes("GOAL_LITE_REVIEW_INVOCATION:") ? `GOAL_LITE_REVIEW_INVOCATION: ${token}\n${value}` : value
  }
  function notification(childID, text, state = "completed", parentID = children.get(childID).parentID, tag = state) {
    return {
      id: `event-${++sequence}`, type: "session.synthetic", created: ++clock,
      location: { directory },
      data: {
        sessionID: parentID,
        text: `<subagent sessionID="${childID}" state="${tag}" description="${children.get(childID).description ?? "Review fixture"}">\n${boundText(childID, text)}\n</subagent>`,
        metadata: { source: "subagent", childID, agent: "Quality Reviewer", state },
      },
    }
  }
  function answer(childID, text, { outcome = "succeeded", finish = "stop" } = {}) {
    const child = children.get(childID)
    clock = Math.max(clock, child.time.created, child.time.busy ?? 0, child.time.idle ?? 0) + 1
    child.time.idle = clock
    child.outcome = outcome
    const message = {
      id: `msg_${++sequence}`, type: "assistant", agent: child.agent, finish,
      time: { created: clock, completed: clock },
      content: [{ type: "text", text: boundText(childID, text) }, { type: "reasoning", text: PASS }],
    }
    transcripts.set(childID, [...transcripts.get(childID) ?? [], message])
  }
  return {
    saved, tools, hooks, children, transcripts, streams, deleted, ctx, call, emit, remember, notification, answer,
    inspect: () => inspect({ sessionID: "ses_parent" }, { signal: new AbortController().signal }),
    changes,
    get writes() { return writes },
    async start() { cleanup = await createGoalLitePlugin({ requiredReviewer: "quality-reviewer" }).setup(ctx) },
    async close() { await cleanup?.() },
    async ready(sessionID = "ses_parent") {
      const state = await call("start", { objective: "Ship a checked fix", criteria: [{ id: "works", text: "It works" }], constraints: [], tasks: [] }, sessionID)
      return call("update", { expectedRevision: state.goal.revision, change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } } }, sessionID)
    },
    async launch({ sessionID = "ses_parent", childID = `ses_child_${++sequence}`, messageID = `msg_parent_${++sequence}`, beforeReturn } = {}) {
      const existing = children.has(childID)
      const invocation = {
        tool: "subagent", sessionID, id: `call-${++sequence}`, messageID,
        input: { agent: "quality-reviewer", ...(existing ? { sessionID: childID } : {}) },
      }
      if (!(transcripts.get(sessionID) ?? []).some((message) => message.id === messageID)) {
        transcripts.set(sessionID, [...transcripts.get(sessionID) ?? [], { id: messageID, type: "assistant", time: { created: ++clock }, content: [] }])
      }
      await hooks.get("execute.before")(invocation)
      if (!existing) children.set(childID, { id: childID, parentID: sessionID, agent: "quality-reviewer", location: { directory }, time: { created: ++clock } })
      const child = children.get(childID)
      child.description = invocation.input.description
      child.notificationToken = [...(invocation.input.prompt ?? "").matchAll(/^GOAL_LITE_REVIEW_INVOCATION: ([0-9a-f-]+)$/gm)].at(-1)?.[1]
      child.time.busy = ++clock
      delete child.outcome
      transcripts.set(childID, [...transcripts.get(childID) ?? [], { id: `msg_${++sequence}`, type: "user", text: "Review this change" }])
      await beforeReturn?.(childID)
      const content = `The subagent is working in the background (sessionID: ${childID}).`
      await hooks.get("execute.after")({
        ...invocation, status: "completed",
        result: {
          content,
          output: { sessionID: childID, status: "running", output: content },
          metadata: { sessionID: childID, status: "running" },
        },
      })
      return { childID, callID: invocation.id }
    },
    async complete(childID, text = PASS, options = {}) {
      answer(childID, text, options)
      await emit(notification(childID, text, options.state ?? "completed", undefined, options.tag ?? options.state ?? "completed"))
    },
    async context(sessionID = "ses_parent", messages = []) {
      const event = { sessionID, system: [], messages }
      await hooks.get("context")(event)
      return event
    },
  }
}

test("a 2.3 launch stays blocked until the correlated reviewer completes", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID, callID } = await runtime.launch()
    let state = await runtime.call("status")
    assert.equal(state.assessment.readyForCompletion, false)
    assert.equal(state.assessment.reviewGate.pending.recovery, "wait")
    await assert.rejects(runtime.call("finish", { expectedRevision: state.goal.revision, summary: "Too early", prHandoff: "pending" }), /not ready/)
    await runtime.complete(childID)
    state = await runtime.call("status")
    assert.equal(state.assessment.reviewGate.verdict, "pass")
    assert.equal(state.goal.review.callID, callID)
    assert.equal(state.assessment.readyForCompletion, true)
    const done = await runtime.call("finish", { expectedRevision: state.goal.revision, summary: "Reviewed", prHandoff: "pending" })
    assert.equal(done.goal.status, "complete")
  } finally { await runtime.close() }
})

test("the 2.4 envelope must identify a subagent and match its closing tag", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID, callID } = await runtime.launch()
    runtime.answer(childID, PASS)
    const notice = runtime.notification(childID, PASS)
    const send = (text) => runtime.emit({ ...notice, data: { ...notice.data, text } })
    const changedOpening = notice.data.text.replace("<subagent ", '<background-result kind="subagent" ')
    await send(changedOpening)
    const rejected = await runtime.call("status")
    assert.equal(rejected.assessment.readyForCompletion, false)
    assert.equal(rejected.assessment.reviewGate.pending.problem, "unsupported-completion-envelope")
    assert.equal(rejected.assessment.reviewGate.pending.recovery, "retry-capture")
    const updated = changedOpening.replace("</subagent>", "</background-result>")
    await send(updated.replace('kind="subagent"', 'kind="shell"'))
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    await send(updated)
    const passed = await runtime.call("status")
    assert.equal(passed.goal.review.callID, callID)
    assert.equal(passed.assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("a prepared goal finishes with one review despite attempted bookkeeping during review and after the pass", async () => {
  const runtime = host()
  await runtime.start()
  try {
    let state = await runtime.call("start", {
      objective: "Ship a checked fix",
      criteria: [{ id: "works", text: "It works" }],
      constraints: [{ id: "local", text: "Stay local" }],
      tasks: [{ id: "verify", text: "Verify the fix" }],
    })
    const bookkeeping = [
      { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } },
      { type: "constraint.review", id: "local", note: "Stayed local" },
      { type: "task.status", id: "verify", status: "done" },
    ]
    for (const change of bookkeeping) {
      state = await runtime.call("update", { expectedRevision: state.goal.revision, change })
    }
    assert.equal(state.assessment.completionState, "needs-review")
    const rejectBookkeeping = async () => {
      const current = await runtime.call("status")
      const writes = runtime.writes
      for (const change of bookkeeping) {
        await assert.rejects(runtime.call("update", { expectedRevision: current.goal.revision, change }), /allowReviewInvalidation/)
      }
      assert.deepEqual(await runtime.call("status"), current)
      assert.equal(runtime.writes, writes)
    }
    const { childID, callID } = await runtime.launch({ beforeReturn: rejectBookkeeping })
    assert.equal((await runtime.call("status")).assessment.completionState, "awaiting-review")
    await rejectBookkeeping()
    await runtime.complete(childID)
    state = await runtime.call("status")
    assert.equal(state.goal.review.callID, callID)
    assert.equal(state.assessment.completionState, "ready")
    await rejectBookkeeping()
    const done = await runtime.call("finish", { expectedRevision: state.goal.revision, summary: "Reviewed", prHandoff: "open" })
    assert.equal(done.assessment.completionState, "complete")
    assert.equal(done.assessment.readyForCompletion, false)
    assert.equal(done.assessment.reviewGate.verdict, "pass")
  } finally { await runtime.close() }
})

test("early review permits missing bookkeeping but reports an exact-revision mismatch as stale", async () => {
  const runtime = host()
  await runtime.start()
  try {
    const before = await runtime.call("start", { objective: "Ship a checked fix", criteria: [{ id: "works", text: "It works" }], constraints: [], tasks: [] })
    const first = await runtime.launch()
    const launched = await runtime.call("status")
    const updated = await runtime.call("update", {
      expectedRevision: launched.goal.revision,
      change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Checked" } },
    })
    assert.equal(updated.assessment.completionState, "awaiting-review", "Do not request another review until the earlier report arrives")
    assert.deepEqual(updated.assessment.reviewGate.pending.stale, { expectedRevision: launched.goal.revision, actualRevision: updated.goal.revision })
    await runtime.complete(first.childID)
    const stale = await runtime.call("status")
    assert.equal(stale.assessment.reviewGate.verdict, "blocked")
    assert.deepEqual(stale.assessment.reviewGate.blockers, [])
    await assert.rejects(runtime.call("finish", { expectedRevision: stale.goal.revision, summary: "Premature", prHandoff: "open" }), /not ready/)
    assert.deepEqual(stale.assessment.reviewGate.stale, { expectedRevision: launched.goal.revision, actualRevision: updated.goal.revision })
    assert.equal(before.assessment.completionState, "preparing")
    assert.equal(stale.assessment.completionState, "needs-review")
    const second = await runtime.launch()
    await runtime.complete(second.childID)
    const passed = await runtime.call("status")
    assert.equal(passed.assessment.completionState, "ready")
    assert.equal(passed.assessment.reviewGate.stale, undefined)

    const corrected = await runtime.call("update", {
      expectedRevision: passed.goal.revision, allowReviewInvalidation: true,
      change: { type: "criterion.record", id: "works", evidence: { kind: "manual", reference: "fixture", summary: "Corrected the record" } },
    })
    assert.equal(corrected.assessment.completionState, "needs-review")
    assert.deepEqual(corrected.assessment.reviewGate.stale, { expectedRevision: passed.goal.revision, actualRevision: corrected.goal.revision })
    await assert.rejects(runtime.call("finish", { expectedRevision: corrected.goal.revision, summary: "Needs another review", prHandoff: "open" }), /not ready/)
  } finally { await runtime.close() }
})

test("non-final or misordered review output cannot clear a blocker", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const first = await runtime.launch()
    await runtime.complete(first.childID, BLOCKED)
    const trailing = await runtime.launch()
    await runtime.complete(trailing.childID, `${RESOLVED}\nMore reviewer text`)
    assert.equal((await runtime.call("status")).assessment.reviewGate.blockers.length, 1)
    const misordered = await runtime.launch()
    const marker = `GOAL_LITE_REVIEW_INVOCATION: ${runtime.children.get(misordered.childID).notificationToken}`
    await runtime.complete(misordered.childID, `${RESOLVED}\n${marker}`)
    const rejected = await runtime.call("status")
    assert.equal(rejected.assessment.reviewGate.verdict, "blocked")
    assert.equal(rejected.assessment.reviewGate.blockers.length, 1)
    assert.equal(rejected.assessment.readyForCompletion, false)
    assert.equal(rejected.assessment.completionState, "needs-review")
    assert.equal(rejected.assessment.reviewGate.pending.problem, "misordered-invocation-marker")
    assert.equal(rejected.assessment.reviewGate.pending.stale, undefined)
    assert.equal(runtime.saved.get("reviewer/pending").entries[0].childID, misordered.childID)
    const writes = runtime.writes
    await runtime.context()
    assert.deepEqual(await runtime.call("status"), rejected)
    assert.equal(runtime.writes, writes)
    const fresh = await runtime.launch()
    await runtime.complete(fresh.childID, RESOLVED)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("starting another background review invalidates an earlier passing receipt", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const first = await runtime.launch()
    await runtime.complete(first.childID)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
    const second = await runtime.launch({ beforeReturn: async () => {
      const running = await runtime.call("status")
      assert.equal(running.assessment.readyForCompletion, false)
      await assert.rejects(runtime.call("finish", { expectedRevision: running.goal.revision, summary: "Concurrent finish", prHandoff: "pending" }), /not ready/)
    } })
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    await runtime.complete(second.childID)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("a review cannot pass or resolve known blockers after the goal changes", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const first = await runtime.launch()
    await runtime.complete(first.childID, BLOCKED)
    const second = await runtime.launch()
    const current = await runtime.call("status")
    const changed = await runtime.call("update", { expectedRevision: current.goal.revision, change: { type: "task.add", id: "extra", text: "New work" } })
    await runtime.complete(second.childID, RESOLVED)
    const stale = await runtime.call("status")
    assert.equal(stale.assessment.reviewGate.verdict, "blocked")
    assert.equal(stale.assessment.reviewGate.blockers.length, 1)
    assert.deepEqual(stale.assessment.reviewGate.stale, { expectedRevision: current.goal.revision, actualRevision: changed.goal.revision })
  } finally { await runtime.close() }
})

test("a late report does not mark a newer review as finished", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const older = await runtime.launch()
    const newer = await runtime.launch()
    await runtime.complete(older.childID, PASS)
    const waiting = await runtime.call("status")
    assert.equal(waiting.assessment.completionState, "awaiting-review")
    assert.equal(waiting.assessment.reviewGate.verdict, "blocked")
    assert.equal(waiting.goal.review.callID, older.callID)
    await runtime.complete(newer.childID, PASS)
    const stale = await runtime.call("status")
    assert.equal(stale.assessment.completionState, "needs-review")
    assert.ok(stale.assessment.reviewGate.stale)
    assert.equal(stale.goal.review.callID, newer.callID)
  } finally { await runtime.close() }
})

test("partial idle reports do not satisfy the gate while child background work remains", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    await runtime.complete(childID, PASS, { tag: "running" })
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    await runtime.complete(childID, PASS)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("completion before the launch hook returns is not lost", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    await runtime.launch({ beforeReturn: async (childID) => {
      runtime.answer(childID, PASS)
      await runtime.emit(runtime.notification(childID, PASS))
    } })
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("notifications must match the parent, child, reviewer, and actual completed output", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    runtime.answer(childID, BLOCKED)
    await runtime.emit(runtime.notification(childID, PASS, "completed", "ses_other_parent"))
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "missing")
    runtime.children.get(childID).agent = "other-agent"
    await runtime.emit(runtime.notification(childID, PASS))
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "missing")
    runtime.children.get(childID).agent = "quality-reviewer"
    await runtime.emit(runtime.notification(childID, PASS))
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "missing")
    await runtime.emit(runtime.notification(childID, BLOCKED))
    const state = await runtime.call("status")
    assert.equal(state.assessment.reviewGate.verdict, "blocked")
    assert.equal(state.assessment.reviewGate.blockers.length, 1)
  } finally { await runtime.close() }
})

test("an old completion cannot satisfy a follow-up review on the same child", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    await runtime.complete(childID)
    const oldNotification = runtime.notification(childID, PASS)
    await runtime.launch({ childID })
    await runtime.emit(oldNotification)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    await runtime.complete(childID)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("a follow-up cannot replace an unconsumed reviewer result", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    await assert.rejects(runtime.launch({ childID }), /pending Goal Lite review/)
    await runtime.complete(childID, BLOCKED)
    assert.equal((await runtime.call("status")).assessment.reviewGate.blockers.length, 1)
    await runtime.launch({ childID })
    await runtime.complete(childID, RESOLVED)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("a malformed background handle cannot be treated as an older foreground pass", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const invocation = { tool: "subagent", sessionID: "ses_parent", id: "call-bad-handle", input: { agent: "quality-reviewer" } }
    await runtime.hooks.get("execute.before")(invocation)
    await runtime.hooks.get("execute.after")({ ...invocation, status: "completed", result: { metadata: { status: "running" }, content: PASS } })
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "blocked")
  } finally { await runtime.close() }
})

test("duplicate completion reports cannot rewrite a receipt or restore an invalidated pass", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    await runtime.complete(childID)
    const passed = await runtime.call("status")
    const writes = runtime.writes
    await runtime.emit(runtime.notification(childID, PASS))
    assert.equal(runtime.writes, writes)
    await runtime.call("update", { expectedRevision: passed.goal.revision, change: { type: "task.add", id: "extra", text: "New work" } })
    await runtime.emit(runtime.notification(childID, PASS))
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "blocked")
  } finally { await runtime.close() }
})

for (const variant of ["failure", "cancelled", "malformed", "truncated"]) test(`${variant} reviewer completion cannot pass`, async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    await runtime.complete(childID, variant === "malformed" ? "No structured review" : PASS, {
      ...(variant === "failure" ? { outcome: "failed", state: "error" } : {}),
      ...(variant === "cancelled" ? { outcome: "interrupted", state: "cancelled" } : {}),
      ...(variant === "truncated" ? { finish: "length" } : {}),
    })
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "blocked")
  } finally { await runtime.close() }
})

test("inspecting a delivered report never reads transcripts, reconciles tracking or changes a receipt", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const previous = await runtime.launch()
    await runtime.complete(previous.childID, BLOCKED)
    const { childID } = await runtime.launch()
    runtime.answer(childID, RESOLVED)
    runtime.remember(runtime.notification(childID, RESOLVED))
    const before = structuredClone(runtime.saved)
    const writes = runtime.writes
    const changes = runtime.changes.length
    const context = runtime.ctx.session.context
    let transcriptReads = 0
    runtime.ctx.session.context = () => { transcriptReads++; throw new Error("Transcript read") }
    const goal = before.get("sessions/ses_parent/goal")
    assert.equal(goal.review.callID, previous.callID)
    assert.equal(before.get("reviewer/pending").entries.length, 1)
    for (let i = 0; i < 4; i++) {
      const snapshot = await runtime.inspect()
      assert.equal(snapshot.goal.revision, goal.revision)
      assert.equal(snapshot.assessment.reviewGate.pending.recovery, "wait")
      assert.deepEqual(snapshot.goal.review.blockers, goal.review.blockers)
      assert.doesNotMatch(JSON.stringify(snapshot), /childID|callID|notificationToken|GOAL_LITE_REVIEW|transcript/)
    }
    assert.equal(transcriptReads, 0)
    assert.equal(runtime.writes, writes)
    assert.equal(runtime.changes.length, changes)
    assert.deepEqual(runtime.saved, before)
    runtime.ctx.session.context = context
    const status = await runtime.call("status")
    assert.equal(status.assessment.completionState, "ready")
    assert.equal((await runtime.inspect()).assessment.reviewGate.verdict, "pass")
    assert.deepEqual(runtime.changes.at(-1), { name: "changed", data: { sessionID: "ses_parent" } })
  } finally { await runtime.close() }
})

test("status recovers a missed native report after reload without another model turn or review", async () => {
  const saved = new Map()
  const first = host(saved)
  await first.start()
  await first.ready()
  const { childID, callID } = await first.launch()
  first.answer(childID, PASS)
  const event = first.notification(childID, PASS)
  first.remember(event)
  await first.close()
  delete saved.get("sessions/ses_parent/goal").awaitingReview
  const second = host(saved)
  second.children.set(childID, first.children.get(childID))
  second.transcripts.set(childID, first.transcripts.get(childID))
  second.transcripts.set("ses_parent", first.transcripts.get("ses_parent"))
  await second.start()
  try {
    const state = await second.call("status")
    assert.equal(state.assessment.completionState, "ready")
    assert.equal(state.assessment.reviewGate.verdict, "pass")
    assert.equal(state.goal.review.callID, callID)
    const writes = second.writes
    assert.deepEqual(await second.call("status"), state)
    assert.equal(second.writes, writes)
  } finally { await second.close() }
})

for (const stage of ["parent-history", "child-session", "child-output"]) test(`status diagnoses ${stage} failure and recovers the existing review`, async () => {
  const runtime = host()
  await runtime.start()
  const warn = console.warn
  console.warn = () => {}
  try {
    await runtime.ready()
    const { childID, callID } = await runtime.launch()
    runtime.answer(childID, PASS)
    runtime.remember(runtime.notification(childID, PASS))
    const method = stage === "child-session" ? "get" : "context"
    const original = runtime.ctx.session[method]
    runtime.ctx.session[method] = async (input) => {
      if (input.sessionID === (stage === "parent-history" ? "ses_parent" : childID)) throw new Error("Fixture transport failure")
      return original(input)
    }
    const failed = await runtime.call("status")
    assert.equal(failed.assessment.readyForCompletion, false)
    assert.equal(failed.assessment.completionState, "needs-review")
    assert.equal(failed.assessment.reviewGate.pending.problem, `${stage}-unavailable`)
    assert.equal(failed.assessment.reviewGate.pending.recovery, "retry-capture")
    const writes = runtime.writes
    assert.deepEqual(await runtime.call("status"), failed)
    assert.equal(runtime.writes, writes, "Repeated diagnostics must not change goal revision or rewrite tracking")
    runtime.ctx.session[method] = original
    const recovered = await runtime.call("status")
    assert.equal(recovered.assessment.completionState, "ready")
    assert.equal(recovered.goal.review.callID, callID)
    assert.equal(recovered.goal.revision, failed.goal.revision + 1, "Only the receipt advances the revision")
  } finally {
    console.warn = warn
    await runtime.close()
  }
})

test("an old context notice cannot pass a partial follow-up after reload", async () => {
  const saved = new Map()
  const first = host(saved)
  await first.start()
  await first.ready()
  const { childID } = await first.launch()
  await first.complete(childID)
  const old = first.notification(childID, PASS)
  await first.launch({ childID })
  await first.complete(childID, PASS, { tag: "running" })
  await first.close()
  const second = host(saved)
  second.children.set(childID, first.children.get(childID))
  for (const [sessionID, messages] of first.transcripts) second.transcripts.set(sessionID, messages)
  await second.start()
  try {
    await second.context("ses_parent", [{ role: "user", content: [{ type: "text", text: old.data.text }], metadata: old.data.metadata }])
    assert.equal((await second.call("status")).assessment.readyForCompletion, false)
    assert.equal(saved.get("reviewer/pending").entries.length, 1)
    await second.complete(childID, BLOCKED)
    const finished = await second.call("status")
    assert.equal(finished.assessment.reviewGate.verdict, "blocked")
    assert.equal(finished.assessment.reviewGate.blockers.length, 1)
  } finally { await second.close() }
})

test("a queued untracked completion cannot pass a later partial review in the same parent message", async () => {
  const runtime = host()
  await runtime.start()
  try {
    const messageID = "msg_shared_code_mode"
    const first = await runtime.launch({ messageID })
    runtime.answer(first.childID, PASS)
    const queued = runtime.notification(first.childID, PASS)
    await runtime.ready()
    const second = await runtime.launch({ childID: first.childID, messageID })
    await runtime.complete(second.childID, PASS, { tag: "running" })
    queued.created = runtime.notification(second.childID, PASS).created
    await runtime.emit(queued)
    const waiting = await runtime.call("status")
    assert.equal(waiting.assessment.readyForCompletion, false)
    assert.equal(waiting.assessment.reviewGate.pending.recovery, "wait", "An older queued notice must not trigger another review")
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 1)
    await runtime.complete(second.childID, BLOCKED)
    const finished = await runtime.call("status")
    assert.equal(finished.assessment.reviewGate.verdict, "blocked")
    assert.equal(finished.assessment.reviewGate.blockers.length, 1)
    assert.equal(finished.goal.review.callID, second.callID)
  } finally { await runtime.close() }
})

for (const variant of ["missing", "wrong", "duplicate", "reasoning-only"]) test(`${variant} invocation markers cannot grant a pass or discard tracking`, async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    const child = runtime.children.get(childID)
    const token = child.notificationToken
    const marker = `GOAL_LITE_REVIEW_INVOCATION: ${token}`
    const output = variant === "wrong" ? `GOAL_LITE_REVIEW_INVOCATION: ${crypto.randomUUID()}\n${PASS}`
      : variant === "duplicate" ? `${marker}\n${marker}\n${PASS}` : PASS
    child.notificationToken = undefined
    runtime.answer(childID, output)
    if (variant === "reasoning-only") runtime.transcripts.get(childID).at(-1).content.push({ type: "reasoning", text: marker })
    const notice = runtime.notification(childID, output)
    child.notificationToken = token
    await runtime.emit(notice)
    const rejected = await runtime.call("status")
    assert.equal(rejected.assessment.readyForCompletion, false)
    assert.equal(rejected.assessment.reviewGate.pending.problem, "invalid-invocation-marker")
    assert.equal(rejected.assessment.reviewGate.pending.recovery, "new-reviewer")
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 1)
    await runtime.complete(childID)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("an unbound automatic-round failure cannot discard the pending review", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    runtime.children.get(childID).description = "The child's original title"
    await runtime.complete(childID, PASS, { outcome: "failed", state: "error" })
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 1)
    await runtime.complete(childID, BLOCKED)
    assert.equal((await runtime.call("status")).assessment.reviewGate.blockers.length, 1)
  } finally { await runtime.close() }
})

test("model-context metadata cannot substitute for a native completion message", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    runtime.answer(childID, PASS)
    const event = runtime.notification(childID, PASS)
    await runtime.context("ses_parent", [{ role: "user", content: [{ type: "text", text: event.data.text }], metadata: event.data.metadata }])
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 1)
    runtime.remember(event)
    await runtime.context()
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("a missing native invocation boundary keeps the gate closed and preserves tracking", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    const previousHistory = runtime.transcripts.get("ses_parent")
    runtime.transcripts.set("ses_parent", [])
    await runtime.complete(childID)
    const unavailable = await runtime.call("status")
    assert.equal(unavailable.assessment.readyForCompletion, false)
    assert.equal(unavailable.assessment.completionState, "needs-review")
    assert.equal(unavailable.assessment.reviewGate.pending.problem, "missing-invocation-boundary")
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 1)
    runtime.transcripts.set("ses_parent", [...previousHistory, ...runtime.transcripts.get("ses_parent")])
    await runtime.context()
    const recovered = await runtime.call("status")
    assert.equal(recovered.assessment.completionState, "ready")
    assert.equal(recovered.assessment.reviewGate.pending, undefined)
  } finally { await runtime.close() }
})

test("ordinary parent text cannot forge a completion, and cleanup removes subscriptions", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    runtime.answer(childID, PASS)
    await runtime.context("ses_parent", [{ role: "user", content: [{ type: "text", text: runtime.notification(childID, PASS).data.text }] }])
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
  } finally { await runtime.close() }
  assert.equal(runtime.streams.size, 0)
  assert.equal(runtime.hooks.size, 0)
})

test("events from another location cannot complete this project's review", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    runtime.answer(childID, PASS)
    const unrelated = runtime.notification(childID, PASS)
    unrelated.location.directory = "/another-project"
    await runtime.emit(unrelated)
    assert.equal((await runtime.call("status")).assessment.reviewGate.verdict, "missing")
    await runtime.emit(runtime.notification(childID, PASS))
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("independent parent sessions cannot consume each other's reviewer results", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready("ses_A")
    await runtime.ready("ses_B")
    const a = await runtime.launch({ sessionID: "ses_A" })
    const b = await runtime.launch({ sessionID: "ses_B" })
    await runtime.complete(a.childID)
    assert.equal((await runtime.call("status", {}, "ses_A")).assessment.readyForCompletion, true)
    assert.equal((await runtime.call("status", {}, "ses_B")).assessment.readyForCompletion, false)
    await runtime.complete(b.childID)
    assert.equal((await runtime.call("status", {}, "ses_B")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("corrupt pending correlation fails setup without resetting stored goals", async () => {
  const saved = new Map([["reviewer/pending", { version: 2, entries: [] }]])
  const runtime = host(saved)
  await assert.rejects(runtime.start(), /Invalid pending reviewer state/)
  assert.deepEqual(saved.get("reviewer/pending"), { version: 2, entries: [] })
  assert.equal(runtime.tools.size, 0)
  assert.equal(runtime.hooks.size, 0)
})

for (const target of ["parent", "child"]) test(`deleting the ${target} removes pending correlation without granting a pass`, async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const { childID } = await runtime.launch()
    const sessionID = target === "parent" ? "ses_parent" : childID
    runtime.deleted.add(sessionID)
    await runtime.emit({ type: "session.deleted", location: { directory }, data: { sessionID } })
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 0)
    const state = await runtime.call("status")
    assert.equal(state.assessment.completionState, "needs-review")
    assert.equal(state.assessment.reviewGate.pending, undefined)
    assert.equal(state.assessment.readyForCompletion, false)
  } finally { await runtime.close() }
})

test("deleting the parent before the launch handle returns retires its checkpoint", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const first = await runtime.launch()
    await runtime.complete(first.childID, BLOCKED)
    const invocation = await runtime.launch({ beforeReturn: async () => {
      const running = await runtime.call("status")
      assert.equal(running.assessment.completionState, "awaiting-review")
      runtime.deleted.add("ses_parent")
      await runtime.emit({ type: "session.deleted", location: { directory }, data: { sessionID: "ses_parent" } })
      const retired = await runtime.call("status")
      assert.equal(retired.goal.revision, running.goal.revision)
      assert.equal(retired.assessment.completionState, "needs-review")
      assert.equal(retired.assessment.reviewGate.pending, undefined)
      assert.deepEqual(retired.goal.review, running.goal.review)
    } })
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 0)
    await runtime.complete(invocation.childID, RESOLVED)
    const final = await runtime.call("status")
    assert.equal(final.assessment.completionState, "needs-review")
    assert.equal(final.assessment.reviewGate.blockers.length, 1)
  } finally { await runtime.close() }
})

test("deleting an older reviewer leaves the newer checkpoint and known blocker intact", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    const blocked = await runtime.launch()
    await runtime.complete(blocked.childID, BLOCKED)
    const older = await runtime.launch()
    const newer = await runtime.launch()
    const pending = await runtime.call("status")
    runtime.deleted.add(older.childID)
    await runtime.emit({ type: "session.deleted", location: { directory }, data: { sessionID: older.childID } })
    assert.deepEqual(await runtime.call("status"), pending)
    assert.equal(pending.assessment.completionState, "awaiting-review")
    assert.equal(pending.assessment.reviewGate.blockers.length, 1)
    await runtime.complete(newer.childID, RESOLVED)
    assert.equal((await runtime.call("status")).assessment.completionState, "ready")
  } finally { await runtime.close() }
})

test("reload reclaims a full index of sessions deleted while the plugin was offline", async () => {
  const saved = new Map()
  const first = host(saved)
  await first.start()
  await first.ready()
  for (let index = 0; index < 128; index++) await first.launch()
  assert.equal(saved.get("reviewer/pending").entries.length, 128)
  await first.close()
  const second = host(saved)
  await second.start()
  try {
    assert.equal(saved.get("reviewer/pending").entries.length, 0)
    assert.equal((await second.call("status")).assessment.completionState, "needs-review")
    await second.launch()
    assert.equal(saved.get("reviewer/pending").entries.length, 1)
    assert.equal((await second.call("status")).assessment.readyForCompletion, false)
  } finally { await second.close() }
})

test("a full index reclaims missing sessions before tracking another launch", async () => {
  const runtime = host()
  await runtime.start()
  try {
    await runtime.ready()
    for (let index = 0; index < 128; index++) await runtime.launch()
    for (const childID of runtime.children.keys()) runtime.deleted.add(childID)
    const next = await runtime.launch()
    assert.equal(runtime.saved.get("reviewer/pending").entries.length, 1)
    assert.equal(runtime.saved.get("reviewer/pending").entries[0].childID, next.childID)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, false)
    await runtime.complete(next.childID)
    assert.equal((await runtime.call("status")).assessment.readyForCompletion, true)
  } finally { await runtime.close() }
})

test("transport failures do not discard a valid pending review during reload", async () => {
  const saved = new Map()
  const first = host(saved)
  await first.start()
  await first.ready()
  const { childID } = await first.launch()
  await first.close()
  const second = host(saved)
  second.children.set(childID, first.children.get(childID))
  const get = second.ctx.session.get
  second.ctx.session.get = async () => { throw new Error("Temporary transport failure") }
  const warn = console.warn
  console.warn = () => {}
  try {
    await second.start()
    assert.equal(saved.get("reviewer/pending").entries.length, 1)
    assert.equal((await second.call("status")).assessment.readyForCompletion, false)
  } finally {
    console.warn = warn
    second.ctx.session.get = get
    await second.close()
  }
})

for (const field of ["parentMessageID", "notificationToken"]) test(`old correlation without ${field} is retired with the gate closed`, async () => {
  const saved = new Map()
  const first = host(saved)
  await first.start()
  await first.ready()
  await first.launch()
  await first.close()
  for (const entry of saved.get("reviewer/pending").entries) delete entry[field]
  const second = host(saved)
  const warn = console.warn
  console.warn = () => {}
  try {
    await second.start()
    assert.equal(saved.get("reviewer/pending").entries.length, 0)
    assert.equal((await second.call("status")).assessment.readyForCompletion, false)
  } finally { console.warn = warn; await second.close() }
})

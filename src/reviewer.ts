import type { Context } from "@opencode/plugin/promise/plugin"
import { z } from "zod"
import { beginReview, recordReview, type GoalState, type ReviewTrackingProblem } from "./core.js"
import { parseReviewReport, reviewText, type ReviewReport } from "./review.js"
import { time } from "./schema.js"
import type { GoalStore } from "./store.js"

interface Checkpoint {
  parentID: string
  goalID: string
  revision: number
  startedAt: number
  parentMessageID?: string
  notificationToken?: string
  previousMessageID?: string
}

interface PendingReview extends Checkpoint {
  parentMessageID: string
  notificationToken: string
  childID: string
  callID: string
  reviewer: string
}

interface Notice {
  id: string
  parentID: string
  text: string
  metadata: Record<string, unknown>
  created: number
}

const pendingKey = "reviewer/pending"
const limit = 128
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
const record = (value: unknown) => isRecord(value) ? value : {}
const identity = z.string().max(256).refine(value => Boolean(value.trim()))
const savedPending = z.object({
  version: z.literal(1),
  entries: z.array(z.object({
    parentID: identity, childID: identity, callID: identity, goalID: identity, reviewer: identity,
    revision: time, startedAt: time, previousMessageID: identity.optional(),
    parentMessageID: identity.optional(),
    notificationToken: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/).optional(),
  })).max(limit),
})

function decodePending(value: unknown) {
  if (value === undefined) return []
  const saved = savedPending.safeParse(value)
  if (!saved.success) throw new Error("Invalid pending reviewer state")
  const entries = saved.data.entries
  if (new Set(entries.map((entry) => entry.childID)).size !== entries.length) throw new Error("Duplicate pending reviewer session")
  return entries
}

export async function installReviewer(ctx: Context, store: GoalStore, reviewer: string) {
  const loaded = decodePending(await ctx.storage.get(pendingKey))
  const pending = new Map<string, PendingReview>()
  for (const { previousMessageID, parentMessageID, notificationToken, ...entry } of loaded) {
    if (parentMessageID && notificationToken) pending.set(entry.childID, {
      ...entry, parentMessageID, notificationToken, ...(previousMessageID ? { previousMessageID } : {}),
    })
  }
  const starts = new Map<string, Checkpoint>()
  const controller = new AbortController()
  let closed = false
  let operations = Promise.resolve()
  let stream: Promise<void> | undefined
  const registrations: Array<{ dispose(): Promise<void> }> = []
  const warn = () => { if (!closed) console.warn("Goal Lite could not capture a reviewer completion. The review gate remains closed; inspect goal.status before requesting another review.") }
  const serialize = (operation: () => Promise<void>): Promise<void> => {
    const next = operations.then(() => closed ? undefined : operation())
    operations = next.catch(() => {})
    return next
  }
  const save = () => ctx.storage.set(pendingKey, z.json().parse({ version: 1, entries: [...pending.values()] }))

  async function updateTracking(checkpoint: Pick<Checkpoint, "parentID" | "goalID" | "revision">, action: "restore" | "retire" | "found-boundary" | ReviewTrackingProblem) {
    const transition = (goal: GoalState | undefined) => {
      if (!goal || goal.id !== checkpoint.goalID || goal.status !== "active") return goal
      const tracking = goal.awaitingReview
      if (action === "restore") {
        if (tracking || goal.revision < checkpoint.revision || goal.review?.verdict === "pass") return goal
        return { ...goal, awaitingReview: { reviewer, revision: checkpoint.revision } }
      }
      if (tracking?.reviewer !== reviewer || tracking.revision !== checkpoint.revision) return goal
      if (action === "retire") return { ...goal, awaitingReview: undefined }
      if (action === "found-boundary" && tracking.problem !== "missing-invocation-boundary") return goal
      const problem = action === "found-boundary" ? undefined : action
      return tracking.problem === problem ? goal : { ...goal, awaitingReview: { ...tracking, problem } }
    }
    const active = await store.get(checkpoint.parentID)
    if (transition(active) === active) return
    await store.update(checkpoint.parentID, (current) => {
      if (!current) throw new Error("Goal disappeared while updating review tracking")
      return transition(current) ?? current
    })
  }

  async function removeSessions(ids: Set<string>) {
    let changed = false
    for (const [childID, entry] of pending) {
      if (!ids.has(childID) && !ids.has(entry.parentID)) continue
      await updateTracking(entry, "retire")
      pending.delete(childID)
      changed = true
    }
    for (const [key, start] of starts) {
      if (!ids.has(start.parentID)) continue
      await updateTracking(start, "retire")
      starts.delete(key)
    }
    if (changed) await save()
  }

  async function pruneMissingSessions() {
    const missing = new Set<string>()
    for (const sessionID of new Set([...pending.values()].flatMap((entry) => [entry.parentID, entry.childID]))) {
      try { await ctx.session.get({ sessionID }, { signal: controller.signal }) }
      catch (error) {
        const failure = record(error)
        if (failure["_tag"] === "SessionNotFoundError" && failure["sessionID"] === sessionID) missing.add(sessionID)
        else warn()
      }
    }
    await removeSessions(missing)
  }

  async function apply(checkpoint: Checkpoint, callID: string, report: ReviewReport) {
    const active = await store.get(checkpoint.parentID)
    if (!active || active.id !== checkpoint.goalID || active.status !== "active" || active.review?.callID === callID) return
    await store.update(checkpoint.parentID, (current) => {
      if (!current) throw new Error("Goal disappeared while saving review")
      if (current.id !== checkpoint.goalID || current.status !== "active" || current.review?.callID === callID) return current
      return recordReview(current, checkpoint.revision, reviewer, callID, report.verdict, report.findings, Date.now())
    })
  }

  async function accept(notice: Notice) {
    const { source, childID, state } = notice.metadata
    if (source !== "subagent" || typeof childID !== "string") return
    const checkpoint = pending.get(childID)
    if (!checkpoint || checkpoint.parentID !== notice.parentID || checkpoint.reviewer !== reviewer || notice.created < checkpoint.startedAt) return
    const header = notice.text.match(/^<(subagent|background-result kind="subagent") sessionID="([^"]+)" state="([^"]+)"[ >]/)
    if (!header || header[2] !== childID) {
      await updateTracking(checkpoint, "unsupported-completion-envelope")
      return
    }
    const closing = header[1] === "subagent" ? "</subagent>" : "</background-result>"
    if (!notice.text.endsWith(closing)) {
      await updateTracking(checkpoint, "unsupported-completion-envelope")
      return
    }
    if (header[3] === "running") return
    if ((state !== "completed" && state !== "error" && state !== "cancelled") || header[3] !== state) return
    const described = notice.text.slice(0, notice.text.indexOf("\n")).endsWith(` [goal-lite:${checkpoint.notificationToken}]">`)
    if (state === "completed" && !described
      && !notice.text.split("\n").includes(`GOAL_LITE_REVIEW_INVOCATION: ${checkpoint.notificationToken}`)) return
    let child: Awaited<ReturnType<typeof ctx.session.get>>
    try { child = await ctx.session.get({ sessionID: checkpoint.childID }, { signal: controller.signal }) }
    catch {
      await updateTracking(checkpoint, "child-session-unavailable")
      return
    }
    if (child.parentID !== checkpoint.parentID || child.agent !== reviewer || child.location.directory !== ctx.location.directory) return
    if (child.time.idle === undefined || child.time.idle < checkpoint.startedAt || child.time.idle < (child.time.busy ?? 0) || child.time.idle > notice.created) return
    let report: ReviewReport = { verdict: "blocked", findings: [] }
    if (state === "completed") {
      if (child.outcome !== "succeeded") return
      let messages: Awaited<ReturnType<typeof ctx.session.context>>
      try { messages = await ctx.session.context({ sessionID: checkpoint.childID }, { signal: controller.signal }) }
      catch {
        await updateTracking(checkpoint, "child-output-unavailable")
        return
      }
      let assistant: Extract<(typeof messages)[number], { type: "assistant" }> | undefined
      for (const message of messages) {
        if (message.type === "user") assistant = undefined
        else if (message.type === "assistant") assistant = message
      }
      if (!assistant || assistant.id === checkpoint.previousMessageID || assistant.agent !== reviewer
        || assistant.time.completed === undefined || assistant.time.completed < checkpoint.startedAt
        || assistant.time.completed < (child.time.busy ?? 0) || assistant.time.completed > notice.created) return
      const output = reviewText(assistant.content, "\n\n")
      const markers = [...output.matchAll(/^GOAL_LITE_REVIEW_INVOCATION: ([^\n]+)$/gm)]
      if (markers.length !== 1 || markers[0]?.[1] !== checkpoint.notificationToken) {
        if (described) {
          await updateTracking(checkpoint, "invalid-invocation-marker")
        }
        return
      }
      if (!notice.text.endsWith(`\n${output}\n${closing}`)) {
        await updateTracking(checkpoint, "completion-output-mismatch")
        return
      }
      const reportStart = output.search(/^GOAL_LITE_REVIEW_JSON:/m)
      if (reportStart >= 0 && markers[0].index > reportStart) {
        await updateTracking(checkpoint, "misordered-invocation-marker")
        return
      }
      if (!assistant.error && !["length", "tool-calls", "error"].includes(assistant.finish ?? "")) {
        try { report = parseReviewReport(assistant.content) } catch { report = { verdict: "blocked", findings: [] } }
      }
    } else {
      if (!described) return
      if (child.outcome !== (state === "error" ? "failed" : "interrupted")) return
    }
    if (closed) return
    await apply(checkpoint, checkpoint.callID, report)
    pending.delete(checkpoint.childID)
    await save()
  }

  async function reconcileParent(parentID: string) {
    const reviews = [...pending.values()].filter((entry) => entry.parentID === parentID)
    if (!reviews.length) return
    let messages: Awaited<ReturnType<typeof ctx.session.context>>
    try { messages = await ctx.session.context({ sessionID: parentID }, { signal: controller.signal }) }
    catch {
      for (const review of reviews) await updateTracking(review, "parent-history-unavailable")
      return
    }
    for (const review of reviews) {
      const boundary = messages.findIndex((message) => message.id === review.parentMessageID && message.type === "assistant")
      if (boundary < 0) {
        await updateTracking(review, "missing-invocation-boundary")
        continue
      }
      await updateTracking(review, "found-boundary")
      for (const message of messages.slice(boundary + 1)) {
        if (message.type !== "synthetic" || record(message.metadata)["childID"] !== review.childID) continue
        await accept({ id: message.id, parentID, text: message.text, metadata: record(message.metadata), created: message.time.created })
      }
    }
  }

  async function dispose() {
    closed = true
    controller.abort()
    await Promise.all(registrations.map((registration) => registration.dispose()))
    await stream
    await operations
    starts.clear()
  }

  try {
    if (pending.size !== loaded.length) {
      for (const entry of loaded) if (!pending.has(entry.childID)) await updateTracking(entry, "retire")
      await save()
      warn()
    }
    await pruneMissingSessions()
    const latest = new Map<string, PendingReview>()
    for (const entry of pending.values()) {
      if (entry.reviewer === reviewer && (latest.get(entry.parentID)?.revision ?? -1) < entry.revision) latest.set(entry.parentID, entry)
    }
    for (const entry of latest.values()) {
      if ((await store.get(entry.parentID))?.review?.callID !== entry.callID) await updateTracking(entry, "restore")
    }
    registrations.push(await ctx.tool.hook("execute.before", async (event) => {
      const input = record(event.input)
      if (event.tool !== "subagent" || input["agent"] !== reviewer) return
      const childID = input["sessionID"]
      await serialize(async () => {
        const active = await store.get(event.sessionID)
        if (!active || active.status !== "active") return
        if (typeof childID === "string" && pending.has(childID)) throw new Error("This reviewer session has a pending Goal Lite review; wait for its completion report before starting a follow-up")
        const goal = await store.update(event.sessionID, (current) => {
          if (!current) throw new Error("Goal disappeared while starting review")
          return beginReview(current, reviewer, Date.now())
        })
        if (goal.status !== "active") return
        const checkpoint = { parentID: event.sessionID, goalID: goal.id, revision: goal.revision }
        try {
          let previousMessageID: string | undefined
          if (typeof childID === "string" && childID) {
            const messages = await ctx.session.context({ sessionID: childID }, { signal: controller.signal })
            previousMessageID = [...messages].reverse().find((message) => message.type === "assistant")?.id
          }
          const notificationToken = crypto.randomUUID()
          const description = (typeof input["description"] === "string" ? input["description"] : "Goal Lite review").replace(/[\r\n]+/g, " ")
          const prompt = typeof input["prompt"] === "string" ? input["prompt"] : ""
          event.input = {
            ...input, description: `${description} [goal-lite:${notificationToken}]`,
            prompt: `${prompt}\n\nGoal Lite invocation binding: include exactly this line once before your final GOAL_LITE_REVIEW_JSON line:\nGOAL_LITE_REVIEW_INVOCATION: ${notificationToken}\nDo not repeat an invocation marker from earlier messages.`,
          }
          starts.set(`${event.sessionID}:${event.id}`, {
            ...checkpoint, startedAt: Date.now(), parentMessageID: event.messageID, notificationToken,
            ...(previousMessageID ? { previousMessageID } : {}),
          })
        } catch (error) {
          await updateTracking(checkpoint, "retire")
          throw error
        }
      })
    }))
    registrations.push(await ctx.tool.hook("execute.after", async (event) => {
      if (event.tool !== "subagent" || record(event.input)["agent"] !== reviewer) return
      await serialize(async () => {
        const key = `${event.sessionID}:${event.id}`
        const start = starts.get(key)
        starts.delete(key)
        if (!start) return
        const { status, sessionID: childID } = record(event.status === "completed" ? event.result.metadata : undefined)
        if (status === "running") {
          if (typeof childID !== "string" || !childID) {
            await apply(start, event.id, { verdict: "blocked", findings: [] })
            return
          }
          const active = await store.get(event.sessionID)
          if (!active || active.id !== start.goalID || active.status !== "active") return
          if (!start.parentMessageID || !start.notificationToken) {
            await apply(start, event.id, { verdict: "blocked", findings: [] })
            return
          }
          if (!pending.has(childID) && pending.size >= limit) await pruneMissingSessions()
          if (!pending.has(childID) && pending.size >= limit) {
            await updateTracking(start, "retire")
            throw new Error("Too many pending reviewer sessions")
          }
          pending.set(childID, { ...start, parentMessageID: start.parentMessageID, notificationToken: start.notificationToken, childID, callID: event.id, reviewer })
          await save()
          await reconcileParent(event.sessionID)
          return
        }
        let report: ReviewReport = { verdict: "blocked", findings: [] }
        if (event.status === "completed") {
          try { report = parseReviewReport(event.result.content) } catch { report = { verdict: "blocked", findings: [] } }
        }
        await apply(start, event.id, report)
      })
    }))
    stream = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ types: ["session.synthetic", "session.inbox.delivered", "session.deleted"], signal: controller.signal })) {
          if (event.type === "session.deleted") {
            try { await serialize(() => removeSessions(new Set([event.data.sessionID]))) } catch { warn() }
            continue
          }
          if (event.location?.directory && event.location.directory !== ctx.location.directory) continue
          try { await serialize(() => reconcileParent(event.data.sessionID)) } catch { warn() }
        }
      } catch { warn() }
    })()
    return {
      dispose,
      async reconcile(parentID: string) {
        if (![...pending.values()].some((entry) => entry.parentID === parentID)) return
        try { await serialize(() => reconcileParent(parentID)) } catch { warn() }
      },
    }
  } catch (error) {
    await dispose()
    throw error
  }
}

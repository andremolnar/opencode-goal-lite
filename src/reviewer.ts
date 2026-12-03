import type { Context } from "@opencode/plugin/promise/plugin"
import { beginReview, recordReview, type GoalState, type ReviewTrackingProblem } from "./core.js"
import { parseReviewReport, type ReviewReport } from "./review.js"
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
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
  ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n\n") : ""

function decodePending(value: unknown): PendingReview[] {
  if (value === undefined) return []
  const saved = record(value)
  if (saved.version !== 1 || !Array.isArray(saved.entries) || saved.entries.length > limit) throw new Error("Invalid pending reviewer state")
  const entries = saved.entries.map((value) => {
    const entry = record(value)
    for (const key of ["parentID", "childID", "callID", "goalID", "reviewer"]) {
      if (typeof entry[key] !== "string" || !entry[key].trim() || entry[key].length > 256) throw new Error("Invalid pending reviewer identity")
    }
    for (const key of ["revision", "startedAt"]) {
      if (!Number.isSafeInteger(entry[key]) || (entry[key] as number) < 0) throw new Error("Invalid pending reviewer checkpoint")
    }
    if (entry.previousMessageID !== undefined && (typeof entry.previousMessageID !== "string" || !entry.previousMessageID || entry.previousMessageID.length > 256)) throw new Error("Invalid pending reviewer checkpoint")
    if (entry.parentMessageID !== undefined && (typeof entry.parentMessageID !== "string" || !entry.parentMessageID || entry.parentMessageID.length > 256)) throw new Error("Invalid pending reviewer invocation boundary")
    if (entry.notificationToken !== undefined && (typeof entry.notificationToken !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(entry.notificationToken))) throw new Error("Invalid pending reviewer notification token")
    return entry as unknown as PendingReview
  })
  if (new Set(entries.map((entry) => entry.childID)).size !== entries.length) throw new Error("Duplicate pending reviewer session")
  return entries
}

/** Correlate host notifications with observed launches. Never poll a child or accept parent-authored review text. */
export async function installReviewer(ctx: Context, store: GoalStore, reviewer: string) {
  const loaded = decodePending(await ctx.storage.get(pendingKey))
  // Earlier tracking records lack a per-invocation report binding. Retire them without granting a pass.
  const pending = new Map(loaded.filter((entry) => entry.parentMessageID && entry.notificationToken).map((entry) => [entry.childID, entry]))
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
  const save = () => ctx.storage.set(pendingKey, JSON.parse(JSON.stringify({ version: 1, entries: [...pending.values()] })))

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
    // Host tracking metadata never advances the goal revision or changes a receipt.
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
        if (failure._tag === "SessionNotFoundError" && failure.sessionID === sessionID) missing.add(sessionID)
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
    const metadata = notice.metadata
    if (metadata.source !== "subagent" || typeof metadata.childID !== "string") return
    const checkpoint = pending.get(metadata.childID)
    if (!checkpoint || checkpoint.parentID !== notice.parentID || checkpoint.reviewer !== reviewer || notice.created < checkpoint.startedAt) return
    // OpenCode 2.4 wraps native notices in background-result; 2.3 uses subagent.
    const header = notice.text.match(/^<(subagent|background-result kind="subagent") sessionID="([^"]+)" state="([^"]+)"[ >]/)
    if (!header || header[2] !== metadata.childID) {
      await updateTracking(checkpoint, "unsupported-completion-envelope")
      return
    }
    const closing = header[1] === "subagent" ? "</subagent>" : "</background-result>"
    if (!notice.text.endsWith(closing)) {
      await updateTracking(checkpoint, "unsupported-completion-envelope")
      return
    }
    // A completed busy period can still have outstanding background work.
    if (header[3] === "running") return
    if (!["completed", "error", "cancelled"].includes(String(metadata.state)) || header[3] !== metadata.state) return
    const described = notice.text.slice(0, notice.text.indexOf("\n")).endsWith(` [goal-lite:${checkpoint.notificationToken}]">`)
    // Do not diagnose an older queued notice against a newer child's partial output.
    if (metadata.state === "completed" && !described
      && !notice.text.split("\n").includes(`GOAL_LITE_REVIEW_INVOCATION: ${checkpoint.notificationToken}`)) return
    // The event stream is server-wide. Check identity and completion against live child data.
    let child: Awaited<ReturnType<typeof ctx.session.get>>
    try { child = await ctx.session.get({ sessionID: checkpoint.childID }, { signal: controller.signal }) }
    catch {
      await updateTracking(checkpoint, "child-session-unavailable")
      return
    }
    if (child.parentID !== checkpoint.parentID || child.agent !== reviewer || child.location.directory !== ctx.location.directory) return
    if (child.time.idle === undefined || child.time.idle < checkpoint.startedAt || child.time.idle < (child.time.busy ?? 0) || child.time.idle > notice.created) return
    let report: ReviewReport = { verdict: "blocked", findings: [] }
    if (metadata.state === "completed") {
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
      const output = text(assistant.content)
      // Delivery time cannot identify the invocation. An older queued report cannot contain this fresh challenge.
      const markers = [...output.matchAll(/^GOAL_LITE_REVIEW_INVOCATION: ([^\n]+)$/gm)]
      if (markers.length !== 1 || markers[0]?.[1] !== checkpoint.notificationToken) {
        // An older queued notice is not evidence that this invocation produced invalid output.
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
        try { report = parseReviewReport(assistant.content) } catch { /* Missing or malformed reports fail closed. */ }
      }
    } else {
      // Failed executions may have no assistant output. Accept only the host's echoed invocation description.
      // Later automatic rounds can use the child's original title instead; an unmatched failure stays pending.
      if (!described) return
      if (child.outcome !== (metadata.state === "error" ? "failed" : "interrupted")) return
    }
    if (closed) return
    await apply(checkpoint, checkpoint.callID, report)
    pending.delete(checkpoint.childID)
    await save()
  }

  async function reconcileParent(parentID: string) {
    const reviews = [...pending.values()].filter((entry) => entry.parentID === parentID)
    if (!reviews.length) return
    // Model context is only a wake-up signal. Read ordered, timestamped host messages as the authority.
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
        if (message.type !== "synthetic" || record(message.metadata).childID !== review.childID) continue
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
    // Recover legacy goals without a tracking marker from the surviving native checkpoints.
    const latest = new Map<string, PendingReview>()
    for (const entry of pending.values()) {
      if (entry.reviewer === reviewer && (latest.get(entry.parentID)?.revision ?? -1) < entry.revision) latest.set(entry.parentID, entry)
    }
    for (const entry of latest.values()) {
      if ((await store.get(entry.parentID))?.review?.callID !== entry.callID) await updateTracking(entry, "restore")
    }
    registrations.push(await ctx.tool.hook("execute.before", async (event) => {
      const input = record(event.input)
      if (event.tool !== "subagent" || input.agent !== reviewer) return
      await serialize(async () => {
        const active = await store.get(event.sessionID)
        if (!active || active.status !== "active") return
        if (typeof input.sessionID === "string" && pending.has(input.sessionID)) throw new Error("This reviewer session has a pending Goal Lite review; wait for its completion report before starting a follow-up")
        // Close a previous pass before the tool runs, including parallel finish attempts.
        const goal = await store.update(event.sessionID, (current) => {
          if (!current) throw new Error("Goal disappeared while starting review")
          return beginReview(current, reviewer, Date.now())
        })
        if (goal.status !== "active") return
        const checkpoint = { parentID: event.sessionID, goalID: goal.id, revision: goal.revision }
        try {
          let previousMessageID: string | undefined
          if (typeof input.sessionID === "string" && input.sessionID) {
            const messages = await ctx.session.context({ sessionID: input.sessionID }, { signal: controller.signal })
            previousMessageID = [...messages].reverse().find((message) => message.type === "assistant")?.id
          }
          const notificationToken = crypto.randomUUID()
          const description = (typeof input.description === "string" ? input.description : "Goal Lite review").replace(/[\r\n]+/g, " ")
          const prompt = typeof input.prompt === "string" ? input.prompt : ""
          // Direct Job reports echo description, but later automatic rounds can fall back to the child's old title.
          // Bind successful output with a fresh challenge as well, without changing the review JSON contract.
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
      if (event.tool !== "subagent" || record(event.input).agent !== reviewer) return
      await serialize(async () => {
        const key = `${event.sessionID}:${event.id}`
        const start = starts.get(key)
        starts.delete(key)
        if (!start) return
        const metadata = event.status === "completed" ? record(event.result.metadata) : {}
        if (metadata.status === "running") {
          if (typeof metadata.sessionID !== "string" || !metadata.sessionID) {
            await apply(start, event.id, { verdict: "blocked", findings: [] })
            return
          }
          const active = await store.get(event.sessionID)
          if (!active || active.id !== start.goalID || active.status !== "active") return
          if (!start.parentMessageID || !start.notificationToken) {
            await apply(start, event.id, { verdict: "blocked", findings: [] })
            return
          }
          if (!pending.has(metadata.sessionID) && pending.size >= limit) await pruneMissingSessions()
          if (!pending.has(metadata.sessionID) && pending.size >= limit) {
            await updateTracking(start, "retire")
            throw new Error("Too many pending reviewer sessions")
          }
          pending.set(metadata.sessionID, { ...start, parentMessageID: start.parentMessageID, notificationToken: start.notificationToken, childID: metadata.sessionID, callID: event.id, reviewer })
          await save()
          await reconcileParent(event.sessionID)
          return
        }
        // Older V2 hosts return the completed review in the tool result.
        let report: ReviewReport = { verdict: "blocked", findings: [] }
        if (event.status === "completed") {
          try { report = parseReviewReport(event.result.content) } catch { /* Invalid output fails closed. */ }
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

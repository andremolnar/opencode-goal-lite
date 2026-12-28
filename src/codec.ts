import { z } from "zod"
import type { Change, GoalState } from "./core.js"
import { evidence, id, item, paths, prose, storedGoal, taskStatus, time } from "./schema.js"

export const startInput = z.strictObject({
  objective: prose("Objective"),
  criteria: z.array(item).min(1, "At least one success criterion is required").max(30),
  constraints: z.array(item).max(30).default([]),
  tasks: z.array(item.extend({ required: z.boolean().default(true) })).max(100).default([]),
})
const edit = <T extends string>(type: T) => item.extend({ type: z.literal(type) })
const remove = <T extends string>(type: T) => z.object({ type: z.literal(type), id })
const change = z.discriminatedUnion("type", [
  z.object({ type: z.literal("objective.set"), text: prose("Objective") }),
  edit("criterion.add"), edit("criterion.edit"), remove("criterion.remove"), remove("criterion.clear"),
  remove("criterion.record").extend({ evidence: evidence.omit({ recordedAt: true }) }),
  edit("constraint.add"), edit("constraint.edit"), remove("constraint.remove"),
  remove("constraint.review").extend({ note: prose("Review note", 1000) }),
  edit("task.add").extend({ required: z.boolean().default(true) }), edit("task.edit"),
  remove("task.status").extend({ status: taskStatus, reason: prose("Reason").optional() }),
  z.object({ type: z.literal("task.order"), ids: z.array(id).max(100) }),
  remove("task.remove").extend({ reason: prose("Removal reason") }),
  z.object({ type: z.literal("policy.set"), adrs: paths, review: paths }),
  z.object({ type: z.literal("goal.pause") }), z.object({ type: z.literal("goal.resume") }),
])
const revision = z.strictObject({ expectedRevision: time })
export const reopenInput = revision.extend({ reason: prose("Reopening reason", 1000) })
export const updateInput = revision.extend({ change, allowReviewInvalidation: z.boolean().optional() })
export const finishInput = revision.extend({ summary: prose("Completion summary", 1000), prHandoff: z.enum(["open", "pending", "not-applicable"]).optional() })

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  throw new Error(issue?.path[0] === "type" ? "Unsupported change type" : issue?.message ?? "Invalid goal data")
}

function unique(items: { id: string }[]) {
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("IDs must be unique")
}

export function decodeStart(value: unknown) {
  const result = parse(startInput, value)
  unique([...result.criteria, ...result.constraints, ...result.tasks])
  return result
}

export function decodeChange(value: unknown, now: number): Change {
  return stampChange(parse(change, value), now)
}

export function stampChange(result: z.infer<typeof change>, now: number): Change {
  if (result.type === "criterion.record") return { ...result, evidence: { ...result.evidence, recordedAt: parse(time, now) } }
  if (result.type === "task.status") {
    const { reason, ...task } = result
    return reason === undefined ? task : { ...task, reason }
  }
  return result
}

export function decodeState(value: unknown, sessionID: string): GoalState {
  if (!value || typeof value !== "object" || !("schemaVersion" in value) || value.schemaVersion !== 1 ||
    !("sessionID" in value) || value.sessionID !== sessionID) throw new Error("Incompatible or mismatched stored goal")
  const state = parse(storedGoal, value)
  unique([...state.criteria, ...state.constraints, ...state.tasks, ...state.removedTasks])
  if ((state.status === "complete") !== Boolean(state.completion)) throw new Error("Completion/status mismatch")
  if (state.awaitingReview && (state.awaitingReview.revision > state.revision || state.status !== "active" || state.review?.verdict === "pass")) {
    throw new Error("Invalid awaiting review state")
  }
  return state
}

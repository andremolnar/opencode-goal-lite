import { z } from "zod"
import type { Inspection as PanelData } from "./gui/model/contract.js"

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/, "Invalid ID")
export const time = z.int({ error: "Invalid timestamp" }).nonnegative("Invalid timestamp")
export const prose = (label: string, limit = 2000) => z.string({ error: `${label} is required` })
  .max(limit, `${label} exceeds ${limit} characters`).trim().min(1, `${label} must not be empty`)
export const item = z.object({ id, text: prose("Text") })
export const taskStatus = z.enum(["todo", "doing", "blocked", "done", "cancelled"], { error: "Invalid task status" })
export const evidence = z.object({
  kind: z.enum(["command", "file", "review", "manual"], { error: "Invalid evidence kind" }),
  reference: prose("Evidence reference", 1000),
  summary: prose("Evidence summary", 1000),
  recordedAt: time,
})
export const paths = z.array(prose("Path", 240).refine(path =>
  !path.startsWith("/") && !/^[A-Za-z]:/.test(path) && !path.includes("\\") &&
  !Array.from(path).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
  path.split("/").every(part => part && part !== "." && part !== ".."),
"Use relative project paths without traversal")).max(10, "Provide at most 10 paths")
  .refine(entries => new Set(entries).size === entries.length, "Paths must be unique")
const policy = z.object({ adrs: paths, review: paths })
const stale = z.object({ expectedRevision: time, actualRevision: time })
export const blocker = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,119}$/),
  summary: z.string().max(500).refine(value => Boolean(value.trim())),
})
const review = z.object({
  reviewer: id, verdict: z.enum(["pass", "blocked"]), blockers: z.array(blocker).max(100),
  at: time, stale: stale.optional(),
})
const receipt = review.extend({ callID: z.string().max(256).refine(value => Boolean(value.trim())) })
  .refine(value => (value.verdict !== "pass" || (!value.stale && !value.blockers.length)) &&
    (!value.stale || value.stale.actualRevision > value.stale.expectedRevision), "Invalid stored review")
const problem = z.enum([
  "missing-invocation-boundary", "misordered-invocation-marker",
  "parent-history-unavailable", "child-session-unavailable", "child-output-unavailable",
  "unsupported-completion-envelope", "completion-output-mismatch", "invalid-invocation-marker",
])
const completion = z.object({ actor: z.enum(["agent", "user"]), summary: prose("Completion summary", 1000), at: time })
const prior = z.object({ completion, reason: prose("Reopening reason", 1000), reopenedAt: time })
const progress = z.object({
  objective: prose("Objective"),
  status: z.enum(["active", "paused", "complete"]),
  revision: time, updatedAt: time,
  criteria: z.array(item.extend({ evidence: evidence.optional() })).min(1).max(30),
  constraints: z.array(item.extend({ review: z.object({ note: prose("Review note", 1000), at: time }).optional() })).max(30),
  tasks: z.array(item.extend({ status: taskStatus, required: z.boolean(), reason: prose("Reason").optional() })).max(100),
  removedTasks: z.array(z.object({ id, reason: prose("Removal reason"), removedAt: time })).max(1000),
  policy: policy.optional(),
  completion: completion.optional(),
})
export const storedGoal = progress.extend({
  schemaVersion: z.literal(1), id, sessionID: z.string(),
  review: receipt.optional(),
  awaitingReview: z.object({ reviewer: id, revision: time, problem: problem.optional() }).optional(),
  completionHistory: z.array(prior.extend({ review: receipt.optional() })).max(50).optional(),
})
export type GoalState = z.infer<typeof storedGoal>
export type ReviewTrackingProblem = z.infer<typeof problem>

const assessment = z.object({
  completionState: z.enum(["complete", "paused", "preparing", "awaiting-review", "needs-review", "ready"]),
  missingCriteria: z.array(id), openRequiredTasks: z.array(id), unreviewedConstraints: z.array(id),
  reviewGate: z.object({
    reviewer: id, verdict: z.enum(["pass", "blocked", "missing"]),
    pending: z.object({
      revision: time, stale: stale.optional(), problem: problem.optional(),
      recovery: z.enum(["wait", "retry-capture", "new-reviewer"]),
    }).optional(),
  }).optional(),
})
const visibleGoal = progress.extend({
  review: review.optional(),
  completionHistory: z.array(prior.extend({ review: review.optional() })).optional(),
})
export const inspection = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["empty", "unavailable", "unreadable"]), sessionID: z.string() }),
  z.object({ state: z.literal("goal"), sessionID: z.string(), goal: visibleGoal, assessment }),
]) satisfies z.ZodType<PanelData>
export type Inspection = z.infer<typeof inspection>

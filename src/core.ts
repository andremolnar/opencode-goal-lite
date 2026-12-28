import type { GoalState } from "./schema.js"
export type { GoalState, ReviewTrackingProblem } from "./schema.js"
export type Criterion = GoalState["criteria"][number]
export type Constraint = GoalState["constraints"][number]
export type Task = GoalState["tasks"][number]
export type TaskStatus = Task["status"]
export type Evidence = NonNullable<Criterion["evidence"]>
export type Completion = NonNullable<GoalState["completion"]>
export type ReviewReceipt = NonNullable<GoalState["review"]>
type StaleReview = NonNullable<ReviewReceipt["stale"]>
type ReviewTracking = NonNullable<GoalState["awaitingReview"]>

export type Change =
  | { type: "objective.set"; text: string }
  | { type: "criterion.add"; id: string; text: string }
  | { type: "criterion.edit"; id: string; text: string }
  | { type: "criterion.remove"; id: string }
  | { type: "criterion.record"; id: string; evidence: Evidence }
  | { type: "criterion.clear"; id: string }
  | { type: "constraint.add"; id: string; text: string }
  | { type: "constraint.edit"; id: string; text: string }
  | { type: "constraint.review"; id: string; note: string }
  | { type: "constraint.remove"; id: string }
  | { type: "task.add"; id: string; text: string; required?: boolean }
  | { type: "task.edit"; id: string; text: string }
  | { type: "task.status"; id: string; status: TaskStatus; reason?: string }
  | { type: "task.order"; ids: string[] }
  | { type: "task.remove"; id: string; reason: string }
  | { type: "policy.set"; adrs: string[]; review: string[] }
  | { type: "goal.pause" }
  | { type: "goal.resume" }

function nonempty(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must not be empty`)
  return value.trim()
}

function unique(ids: string[]): void {
  if (new Set(ids).size !== ids.length) throw new Error("IDs must be unique")
}

function timestamp(now: number): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid timestamp")
  return now
}

function find<T extends { id: string }>(items: T[], id: string, label: string): T {
  const item = items.find((candidate) => candidate.id === id)
  if (!item) throw new Error(`${label} not found: ${id}`)
  return item
}

export function createGoal(input: {
  id: string
  sessionID: string
  objective: string
  criteria: Array<{ id: string; text: string }>
  constraints?: Array<{ id: string; text: string }>
  now: number
}): GoalState {
  if (!input.criteria?.length) throw new Error("At least one success criterion is required")
  const criteria = input.criteria.map((item) => ({ id: nonempty(item.id, "criterion ID"), text: nonempty(item.text, "criterion") }))
  const constraints = (input.constraints ?? []).map((item) => ({ id: nonempty(item.id, "constraint ID"), text: nonempty(item.text, "constraint") }))
  unique([...criteria.map((item) => item.id), ...constraints.map((item) => item.id)])
  return {
    schemaVersion: 1,
    id: nonempty(input.id, "goal ID"),
    sessionID: nonempty(input.sessionID, "session ID"),
    objective: nonempty(input.objective, "objective"),
    status: "active",
    revision: 0,
    updatedAt: timestamp(input.now),
    criteria,
    constraints,
    tasks: [],
    removedTasks: [],
  }
}

export function assess(goal: GoalState, requiredReviewer?: string): {
  completionState: "complete" | "paused" | "preparing" | "awaiting-review" | "needs-review" | "ready"
  readyForCompletion: boolean
  missingCriteria: string[]
  openRequiredTasks: string[]
  unreviewedConstraints: string[]
  reviewGate?: {
    reviewer: string; observed: boolean; verdict: "pass" | "blocked" | "missing"; blockers: Array<{ id: string; summary: string }>
    stale?: StaleReview
    pending?: { revision: number; stale?: StaleReview; problem?: ReviewTracking["problem"]; recovery: "wait" | "retry-capture" | "new-reviewer" }
  }
} {
  const missingCriteria = goal.criteria.filter((item) => !item.evidence).map((item) => item.id)
  const openRequiredTasks = goal.tasks.filter((item) => item.required && item.status !== "done").map((item) => item.id)
  const unreviewedConstraints = goal.constraints.filter((item) => !item.review).map((item) => item.id)
  const receipt = goal.review?.reviewer === requiredReviewer ? goal.review : undefined
  const tracking = goal.awaitingReview?.reviewer === requiredReviewer ? goal.awaitingReview : undefined
  const pending = tracking && {
    revision: tracking.revision,
    ...(tracking.revision !== goal.revision ? { stale: { expectedRevision: tracking.revision, actualRevision: goal.revision } } : {}),
    ...(tracking.problem ? { problem: tracking.problem } : {}),
    recovery: !tracking.problem ? "wait" as const
      : ["missing-invocation-boundary", "misordered-invocation-marker", "invalid-invocation-marker"].includes(tracking.problem)
        ? "new-reviewer" as const : "retry-capture" as const,
  }
  const reviewGate = requiredReviewer ? {
    reviewer: requiredReviewer,
    observed: receipt !== undefined,
    verdict: receipt?.verdict ?? "missing" as const,
    blockers: receipt?.blockers ?? [],
    ...(receipt?.stale && !pending ? { stale: receipt.stale } : {}),
    ...(pending ? { pending } : {}),
  } : undefined
  const completionState = goal.status !== "active" ? goal.status
    : missingCriteria.length || openRequiredTasks.length || unreviewedConstraints.length ? "preparing"
    : !reviewGate || (reviewGate.verdict === "pass" && reviewGate.blockers.length === 0) ? "ready"
    : pending && !pending.problem ? "awaiting-review" : "needs-review"
  return {
    completionState,
    readyForCompletion: completionState === "ready",
    missingCriteria,
    openRequiredTasks,
    unreviewedConstraints,
    ...(reviewGate ? { reviewGate } : {}),
  }
}

export function completeGoal(goal: GoalState, expectedRevision: number, input: { actor: "agent" | "user"; summary: string }, now: number, requiredReviewer?: string): GoalState {
  if (goal.revision !== expectedRevision) throw new Error("Goal changed; refresh before completing")
  if (!assess(goal, requiredReviewer).readyForCompletion) throw new Error("Goal is not ready for completion; check review gate and recorded work")
  if (input.actor !== "agent" && input.actor !== "user") throw new Error("Invalid completion actor")
  return {
    ...goal,
    status: "complete",
    revision: goal.revision + 1,
    updatedAt: timestamp(now),
    completion: { actor: input.actor, summary: nonempty(input.summary, "completion summary"), at: now },
  }
}

export function reopenGoal(goal: GoalState, expectedRevision: number, reason: string, now: number): GoalState {
  if (goal.revision !== expectedRevision) throw new Error("Goal changed; refresh before reopening")
  if (goal.status !== "complete" || !goal.completion) throw new Error("Only a completed goal can be reopened")
  if ((goal.completionHistory?.length ?? 0) >= 50) throw new Error("Completion history limit reached")
  const at = timestamp(now)
  const prior = {
    completion: { ...goal.completion }, reason: nonempty(reason, "reopening reason"), reopenedAt: at,
    ...(goal.review ? { review: { ...goal.review, blockers: goal.review.blockers.map((item) => ({ ...item })) } } : {}),
  }
  return {
    ...goal, status: "active", revision: goal.revision + 1, updatedAt: at,
    criteria: goal.criteria.map(({ id, text }) => ({ id, text })),
    constraints: goal.constraints.map(({ id, text }) => ({ id, text })),
    review: goal.review && { ...goal.review, verdict: "blocked", blockers: goal.review.blockers.map((item) => ({ ...item })) },
    completion: undefined,
    completionHistory: [...(goal.completionHistory ?? []), prior],
  }
}

export function beginReview(goal: GoalState, reviewer: string, now: number): GoalState {
  if (goal.status !== "active") return goal
  return {
    ...goal, revision: goal.revision + 1, updatedAt: timestamp(now),
    review: goal.review && { ...goal.review, verdict: "blocked", blockers: goal.review.blockers.map((item) => ({ ...item })) },
    awaitingReview: { reviewer, revision: goal.revision + 1 },
  }
}

export function recordReview(goal: GoalState, expectedRevision: number, reviewer: string, callID: string, verdict: "pass" | "blocked", findings: Array<{ id: string; summary: string; severity: string; status: "open" | "resolved" }>, now: number): GoalState {
  if (goal.status !== "active") return goal
  const stale = expectedRevision !== goal.revision
  const outstanding = new Map((goal.review?.blockers ?? []).map((item) => [item.id, item]))
  for (const finding of findings) {
    if (finding.status === "resolved") {
      if (!stale) outstanding.delete(finding.id)
    } else if (["P0", "P1", "high"].includes(finding.severity)) outstanding.set(finding.id, { id: finding.id, summary: finding.summary })
  }
  return {
    ...goal, revision: goal.revision + 1, updatedAt: timestamp(now),
    awaitingReview: goal.awaitingReview?.revision === expectedRevision ? undefined : goal.awaitingReview,
    review: {
      reviewer, callID, verdict: !stale && verdict === "pass" && outstanding.size === 0 ? "pass" : "blocked",
      blockers: [...outstanding.values()], at: now,
      ...(stale ? { stale: { expectedRevision, actualRevision: goal.revision } } : {}),
    },
  }
}

export function changeGoal(goal: GoalState, expectedRevision: number, change: Change, now: number): GoalState {
  if (goal.revision !== expectedRevision) throw new Error("Goal changed; refresh before editing")
  if (goal.status === "complete") throw new Error("Completed goals cannot be changed")
  if (goal.status === "paused" && change.type !== "goal.resume") throw new Error("Resume the goal before editing")
  const next: GoalState = {
    ...goal,
    criteria: goal.criteria.map((item) => ({ ...item, evidence: item.evidence && { ...item.evidence } })),
    constraints: goal.constraints.map((item) => ({ ...item, review: item.review && { ...item.review } })),
    tasks: goal.tasks.map((item) => ({ ...item })),
    removedTasks: goal.removedTasks.map((item) => ({ ...item })),
    policy: goal.policy && { adrs: [...goal.policy.adrs], review: [...goal.policy.review] },
    review: goal.review && { ...goal.review, blockers: goal.review.blockers.map((item) => ({ ...item })) },
    awaitingReview: change.type === "goal.pause" ? undefined : goal.awaitingReview,
    revision: goal.revision + 1,
    updatedAt: timestamp(now),
  }
  if (next.review?.verdict === "pass") {
    next.review.verdict = "blocked"
    next.review.stale = { expectedRevision: goal.revision, actualRevision: next.revision }
  }
  const idInUse = (id: string) => [...next.criteria, ...next.constraints, ...next.tasks, ...next.removedTasks].some((item) => item.id === id)
  switch (change.type) {
    case "objective.set":
      next.objective = nonempty(change.text, "objective")
      next.criteria = next.criteria.map(({ id, text }) => ({ id, text }))
      next.constraints = next.constraints.map(({ id, text }) => ({ id, text }))
      next.tasks = next.tasks.map((item) => ({ ...item, status: "todo", reason: undefined }))
      break
    case "criterion.add":
      if (idInUse(change.id)) throw new Error("ID already used")
      next.criteria.push({ id: nonempty(change.id, "criterion ID"), text: nonempty(change.text, "criterion") })
      break
    case "criterion.edit": {
      const item = find(next.criteria, change.id, "Criterion")
      item.text = nonempty(change.text, "criterion")
      delete item.evidence
      break
    }
    case "criterion.remove":
      find(next.criteria, change.id, "Criterion")
      if (next.criteria.length === 1) throw new Error("At least one success criterion is required")
      next.criteria = next.criteria.filter((item) => item.id !== change.id)
      break
    case "criterion.record": {
      const item = find(next.criteria, change.id, "Criterion")
      const evidence = change.evidence
      if (!["command", "file", "review", "manual"].includes(evidence?.kind)) throw new Error("Invalid evidence kind")
      item.evidence = {
        kind: evidence.kind,
        reference: nonempty(evidence.reference, "evidence reference"),
        summary: nonempty(evidence.summary, "evidence summary"),
        recordedAt: timestamp(evidence.recordedAt),
      }
      break
    }
    case "criterion.clear":
      delete find(next.criteria, change.id, "Criterion").evidence
      break
    case "constraint.add":
      if (idInUse(change.id)) throw new Error("ID already used")
      next.constraints.push({ id: nonempty(change.id, "constraint ID"), text: nonempty(change.text, "constraint") })
      break
    case "constraint.edit":
      find(next.constraints, change.id, "Constraint").text = nonempty(change.text, "constraint")
      delete find(next.constraints, change.id, "Constraint").review
      break
    case "constraint.review":
      find(next.constraints, change.id, "Constraint").review = { note: nonempty(change.note, "review note"), at: now }
      break
    case "constraint.remove":
      find(next.constraints, change.id, "Constraint")
      next.constraints = next.constraints.filter((item) => item.id !== change.id)
      break
    case "task.add":
      if (idInUse(change.id)) throw new Error("ID already used")
      next.tasks.push({ id: nonempty(change.id, "task ID"), text: nonempty(change.text, "task"), status: "todo", required: change.required !== false })
      break
    case "task.edit": {
      const task = find(next.tasks, change.id, "Task")
      const text = nonempty(change.text, "task")
      if (text !== task.text) {
        task.status = "todo"
        delete task.reason
      }
      task.text = text
      break
    }
    case "task.status": {
      const task = find(next.tasks, change.id, "Task")
      if (!["todo", "doing", "blocked", "done", "cancelled"].includes(change.status)) throw new Error("Invalid task status")
      if (change.status === "blocked" || change.status === "cancelled") task.reason = nonempty(change.reason ?? "", "status reason")
      else delete task.reason
      task.status = change.status
      break
    }
    case "task.order":
      unique(change.ids)
      if (change.ids.length !== next.tasks.length || change.ids.some((id) => !next.tasks.some((task) => task.id === id))) throw new Error("Task order must include every current task exactly once")
      next.tasks = change.ids.map((id) => find(next.tasks, id, "Task"))
      break
    case "task.remove":
      find(next.tasks, change.id, "Task")
      next.removedTasks.push({ id: change.id, reason: nonempty(change.reason, "removal reason"), removedAt: now })
      next.tasks = next.tasks.filter((item) => item.id !== change.id)
      break
    case "policy.set":
      next.policy = { adrs: [...change.adrs], review: [...change.review] }
      break
    case "goal.pause":
      next.status = "paused"
      break
    case "goal.resume":
      if (goal.status !== "paused") throw new Error("Goal is not paused")
      next.status = "active"
      break
  }
  return next
}

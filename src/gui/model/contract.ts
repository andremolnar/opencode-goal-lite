type Item = { id: string; text: string }
type Stale = { expectedRevision: number; actualRevision: number }
type Completion = { actor: "agent" | "user"; summary: string; at: number }
export type Criterion = Item & {
  evidence?: { kind: "file" | "command" | "manual" | "review"; reference: string; summary: string; recordedAt: number } | undefined
}
export type Review = {
  reviewer: string
  verdict: "pass" | "blocked"
  blockers: { id: string; summary: string }[]
  at: number
  stale?: Stale | undefined
}
export type CaptureProblem =
  | "missing-invocation-boundary" | "misordered-invocation-marker" | "invalid-invocation-marker"
  | "parent-history-unavailable" | "child-session-unavailable" | "child-output-unavailable"
  | "unsupported-completion-envelope" | "completion-output-mismatch"
export type Goal = {
  objective: string
  status: "active" | "paused" | "complete"
  revision: number
  updatedAt: number
  criteria: Criterion[]
  tasks: (Item & { required: boolean; status: "todo" | "doing" | "done" | "blocked" | "cancelled"; reason?: string | undefined })[]
  removedTasks: { id: string; reason: string; removedAt: number }[]
  constraints: (Item & { review?: { note: string; at: number } | undefined })[]
  policy?: { adrs: string[]; review: string[] } | undefined
  completion?: Completion | undefined
  completionHistory?: { completion: Completion; reason: string; reopenedAt: number; review?: Review | undefined }[] | undefined
  review?: Review | undefined
}
export type Gate = {
  reviewer: string
  verdict: "missing" | "blocked" | "pass"
  pending?: {
    revision: number
    stale?: Stale | undefined
    problem?: CaptureProblem | undefined
    recovery: "wait" | "retry-capture" | "new-reviewer"
  } | undefined
}
export type Snapshot = {
  state: "goal"
  sessionID: string
  goal: Goal
  assessment: {
    completionState: "complete" | "paused" | "preparing" | "awaiting-review" | "needs-review" | "ready"
    missingCriteria: string[]
    openRequiredTasks: string[]
    unreviewedConstraints: string[]
    reviewGate?: Gate | undefined
  }
}
export type Inspection = Snapshot | { state: "empty" | "unavailable" | "unreadable"; sessionID: string }
export type Scope = { server: string; directory: string; sessionID: string }
export type Tab = "Criteria" | "Tasks" | "Review" | "History"
export type Screen =
  | { tab: Tab }
  | { tab: "Criteria"; criterion: string; file?: string }
  | { tab: "Review"; file: string }

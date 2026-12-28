import type { CaptureProblem, Criterion, Gate, Goal, Screen, Snapshot } from "./contract"

export const captureProblem: Record<CaptureProblem, string> = {
  "missing-invocation-boundary": "The review request is missing from the session history.",
  "misordered-invocation-marker": "The reviewer’s identifier appears after the report.",
  "invalid-invocation-marker": "The report does not identify this review request reliably.",
  "parent-history-unavailable": "Goal Lite could not read the session history.",
  "child-session-unavailable": "Goal Lite could not read the reviewer session.",
  "child-output-unavailable": "Goal Lite could not read the reviewer’s output.",
  "unsupported-completion-envelope": "Goal Lite could not read the host’s completion notice.",
  "completion-output-mismatch": "The completion notice differs from the reviewer’s output.",
}

export function projectPath(reference: string) {
  if (!reference || /[:\\?#%]/.test(reference) || reference.length > 1000) return false
  for (const char of reference) {
    if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) return false
  }
  return reference.split("/").every(part => part && part.trim() === part && part !== "." && part !== "..")
}

export function fileFor(item: Criterion) {
  const evidence = item.evidence
  return evidence?.kind === "file" && projectPath(evidence.reference) ? evidence.reference : undefined
}

export function references(goal: Goal, path: string) {
  return goal.criteria.filter(item => fileFor(item) === path)
}

export function currentScreen(goal: Goal, screen: Screen): Screen {
  if ("criterion" in screen) {
    const item = goal.criteria.find(entry => entry.id === screen.criterion)
    if (!item) return { tab: "Criteria" }
    if (screen.file && fileFor(item) !== screen.file) return { tab: "Criteria", criterion: item.id }
  } else if ("file" in screen && !goal.policy?.adrs.includes(screen.file) && !goal.policy?.review.includes(screen.file)) {
    return { tab: "Review" }
  }
  return screen
}

export function reviewStatus(gate?: Gate, review?: Goal["review"]) {
  if (!gate) return "Review optional"
  if (gate.pending?.recovery === "new-reviewer") return "Review unverifiable"
  if (gate.pending?.problem) return "Review capture failed"
  if (gate.pending?.stale) return "Pending review is stale"
  if (gate.pending) return "Review pending"
  if (gate.reviewer === review?.reviewer && review.stale) return "Review is stale"
  if (gate.verdict === "pass") return "Review passed"
  if (gate.verdict === "missing") return "Review required"
  return "Review blocked"
}

export function recovery(pending: NonNullable<Gate["pending"]>) {
  switch (pending.recovery) {
    case "wait": return "Wait for the host to deliver the review. Pending status does not confirm the reviewer is running."
    case "retry-capture": return "Fix the capture problem, then ask the session to call goal.status once to recover the existing result."
    case "new-reviewer": return "Goal Lite cannot verify this invocation. Ask the session for a new reviewer when the work is final."
  }
}

export function gaps({ assessment }: Snapshot) {
  const open = assessment.openRequiredTasks.length
  const unchecked = assessment.unreviewedConstraints.length
  return [
    open && `${open} required task${open === 1 ? "" : "s"} open`,
    unchecked && `${unchecked} constraint${unchecked === 1 ? "" : "s"} unchecked`,
  ].filter(Boolean).join(" · ")
}

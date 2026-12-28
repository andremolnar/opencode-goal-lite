import ui from "@opencode/ui"
import type { Criterion, Goal, Review, Screen, Snapshot, Tab } from "./model/contract"
import { captureProblem, fileFor, gaps, projectPath, recovery, references, reviewStatus } from "./model/progress"
import type { PanelSession } from "./model/session"

interface Actions {
  date: (at: number) => string
  navigate: (screen: Screen, focus?: string) => void
  refresh(): void
  openFile(path: string): void
}

const states = {
  loading: ["Loading goal…", "Reading this session’s saved progress."],
  empty: ["No goal in this session", "Use /goal in the conversation to start one."],
  unavailable: ["Goal Lite unavailable", "Check the connection and the server plugin for this workspace, then refresh."],
  unreadable: ["Saved goal unreadable", "Check the plugin version and saved state. Refresh after correcting the problem."],
} as const
const completion = {
  preparing: "Preparing", "awaiting-review": "Awaiting review", "needs-review": "Needs review",
  ready: "Ready to finish", paused: "Paused", complete: "Complete",
}
const kinds = { file: "File reference", manual: "Manual observation", command: "Command cited", review: "Review cited" }
const tabs: Tab[] = ["Criteria", "Tasks", "Review", "History"]
const heading = (text: string) => ui.text(text, { w: "full", wrap: true, role: "heading", size: 14, weight: "semibold", color: "text-strong" })
const copy = (text: string) => ui.text(text, { w: "full", wrap: true, size: 13, color: "text-base", selectable: true })
const note = (text: string, color: Color = "text-base") => ui.text(text, { w: "full", wrap: true, size: 12, color })
const group = (children: (UiNode | false | undefined)[]) => ui.col({ w: "full", gap: 6, py: 12, shrink: false }, children)
const section = (title: string, empty?: string) => ui.col({ w: "full", pt: 16, gap: 6, pb: empty ? 12 : 0, shrink: false }, [
  heading(title), empty ? note(empty) : undefined,
])
const staleText = (stale: NonNullable<Review["stale"]>) =>
  `Stale review: expected goal revision ${stale.expectedRevision}, found ${stale.actualRevision}. A fresh review is needed for the final work.`

function receipt(review: Review, date: Actions["date"]) {
  return [
    note(`${review.reviewer} · ${review.verdict === "pass" ? "Pass" : "No current pass"} · ${date(review.at)}`),
    review.stale && note(staleText(review.stale), "status-warning"),
    ...review.blockers.map(item => copy(`Open finding ${item.id} · ${item.summary}`)),
  ]
}

function list<T>(key: string, version: string, rows: T[], render: (item: T) => UiNode) {
  return ui.virtualList({
    key, version, w: "full", scrollY: false, estimatedRowHeight: 76, count: rows.length,
    renderRow: index => {
      const item = rows[index]
      return item === undefined ? ui.spacer() : render(item)
    },
  })
}

function tasks(goal: Goal, date: Actions["date"], version: string) {
  const labels = { todo: "To do", doing: "In progress", blocked: "Blocked", done: "Done", cancelled: "Cancelled" }
  return [
    !goal.tasks.length && group([note("No tasks in the current plan.")]),
    goal.tasks.length > 0 && list("tasks", version, goal.tasks, item => group([
      note(`${labels[item.status]} · ${item.required ? "Required" : "Optional"} · ${item.id}`,
        item.status === "blocked" ? "status-danger-strong" : item.status === "doing" ? "text-strong" : "text-base"),
      copy(item.text),
      (item.status === "blocked" || item.status === "cancelled") && note(item.reason ?? "No reason recorded."),
    ])),
    goal.removedTasks.length > 0 && ui.divider(),
    goal.removedTasks.length > 0 && section("Removed tasks"),
    goal.removedTasks.length > 0 && list("removed", version, goal.removedTasks.slice().reverse(), item => group([
      note(`${item.id} · Removed ${date(item.removedAt)}`), copy(item.reason),
    ])),
  ]
}

function history(goal: Goal, date: Actions["date"], version: string) {
  const past = goal.completionHistory ?? []
  return [
    goal.completion && group([
      heading("Current completion"), note(`Recorded by ${goal.completion.actor} · ${date(goal.completion.at)}`),
      copy(goal.completion.summary), note("Completion records an attestation. Approval and merge are separate."),
    ]),
    !goal.completion && !past.length && group([note("No previous completions recorded.")]),
    past.length > 0 && list("history", version, past.slice().reverse(), entry => group([
      heading(`Reopened ${date(entry.reopenedAt)}`), copy(entry.reason),
      note(`Previous completion by ${entry.completion.actor} · ${date(entry.completion.at)}`),
      copy(entry.completion.summary),
      ...(entry.review ? receipt(entry.review, date) : [note("No review saved with this completion.")]),
      ui.divider(),
    ])),
    note("Goal Lite keeps prior completions and reopening reasons. It does not keep every edit or earlier evidence record."),
  ]
}

export function panel(page: PanelSession, view: View, props: PanelProps, actions: Actions) {
  const data = page.data
  const screen = page.screen
  const { navigate, date } = actions
  const padding = props.width < 360 ? 12 : 18
  const refresh = ui.iconButton({
    key: "goal-refresh", icon: "refresh", label: "Refresh goal", help: "Refresh saved goal",
    variant: "ghost", disabled: page.loading, onPress: view.Handler(() => actions.refresh()),
  })
  if (!data || data.state !== "goal") {
    const message = states[data?.state ?? "loading"]
    return ui.col({ w: "full", h: "full", pad: padding, gap: 10 }, [
      ui.row({ w: "full", align: "center", gap: 8 }, [
        ui.text(message[0], { role: "status", w: 0, grow: 1, wrap: true, weight: "semibold" }), refresh,
      ]),
      note(message[1]),
      page.loading && ui.progressBar({ indeterminate: true, height: 3, tone: "neutral" }),
    ])
  }

  const { goal, assessment } = data
  const version = `${JSON.stringify(page.scope)}:${goal.revision}:${props.width}:${view.dark}`
  const gate = assessment.reviewGate
  const pending = gate?.pending
  const count = goal.criteria.length - assessment.missingCriteria.length
  const prior = goal.completionHistory?.at(-1)
  const detail = "criterion" in screen ? goal.criteria.find(item => item.id === screen.criterion) : undefined
  const path = "file" in screen ? screen.file : undefined
  const tab = screen.tab
  const back = () => {
    if (detail && path) navigate({ tab: "Criteria", criterion: detail.id }, "evidence-link")
    else navigate({ tab }, detail ? `criterion-${detail.id}` : path ? `policy-${path}` : "goal-tabs")
  }

  function row(key: string, label: string, action: () => void, title: string, caption: string, icon: IconName, color: Color) {
    return ui.frame({
      key, label, role: "button", direction: "row", w: "full", shrink: false, gap: 10, px: 8, py: 11,
      hover: "surface-hover", press: "surface-press", radius: 6, focusable: true, cursor: "pointer",
      onPress: view.Handler(action),
    }, [
      ui.icon(icon, { size: 16, color, mt: 2 }),
      ui.col({ w: 0, grow: 1, gap: 4 }, [
        ui.text(title, { w: "full", wrap: true, size: 13, weight: "medium", color: "text-strong" }),
        note(caption),
      ]),
      ui.icon("chevron-right", { size: 14, color: "icon-weak", mt: 3 }),
    ])
  }

  function criterion(item: Criterion) {
    const evidence = item.evidence
    const caption = evidence ? `${kinds[evidence.kind]} · ${date(evidence.recordedAt)}` : "No evidence recorded"
    const target = fileFor(item) ? "evidence-link" : "goal-back"
    return row(`criterion-${item.id}`, `Inspect ${item.text}`, () => navigate({ tab: "Criteria", criterion: item.id }, target),
      item.text, caption, evidence ? "file-document" : "circle-exclamation", evidence ? "text-interactive" : "status-warning")
  }

  function evidenceView(item: Criterion) {
    const evidence = item.evidence
    const file = fileFor(item)
    return [
      group([heading(item.text), note(`Criterion · ${item.id}`)]),
      ui.divider(),
      evidence ? group([
        heading(kinds[evidence.kind]), note(`Recorded ${date(evidence.recordedAt)}`),
        file ? row("evidence-link", `Inspect ${file}`, () => navigate({ tab: "Criteria", criterion: item.id, file }, "open-file"),
          file, "See linked criteria", "link", "text-interactive") : copy(evidence.reference),
        evidence.kind === "file" && !file && note("No safe workspace link for this reference."),
        heading("Recorded summary"), copy(evidence.summary),
      ]) : group([heading("No evidence recorded"), note("This criterion has no current reference or observation.")]),
      ui.divider(),
      group([
        heading("Verification"),
        copy("No verified result or Git commit recorded. Goal revisions track edits to the goal."),
        evidence?.kind === "command" && note("A command citation does not establish that it ran or passed."),
        evidence?.kind === "review" && note("This citation is separate from the independent review."),
      ]),
    ]
  }

  function fileView(goal: Goal, file: string) {
    const linked = references(goal, file)
    return [
      group([
        heading(file),
        ui.button({ key: "open-file", text: "Open in workspace", icon: "file-document", size: "small",
          onPress: view.Handler(() => actions.openFile(file)) }),
        Boolean(page.error) && note(page.error, "status-danger-strong"),
        note("The workspace opens the current file. Goal Lite has no saved Git commit for this link."),
      ]),
      ui.divider(),
      group([heading("Criteria citing this file"), !linked.length && note("No criterion links to this policy file.")]),
      ...linked.map(criterion),
    ]
  }

  function reviewView(snapshot: Snapshot) {
    const { goal } = snapshot
    const { adrs = [], review = [] } = goal.policy ?? {}
    const policies = [...new Set([...adrs, ...review])].map(file => ({
      file, kind: [adrs.includes(file) && "Architecture decision", review.includes(file) && "Review policy"].filter(Boolean).join(" · "),
    }))
    return [
      group([
        heading(reviewStatus(gate, goal.review)),
        gate ? note(`Required reviewer · ${gate.reviewer}`) : note("No reviewer is required for completion."),
        pending && copy(`Pending at goal revision ${pending.revision}`),
        pending?.problem ? note(captureProblem[pending.problem], "status-danger-strong") : undefined,
        pending?.stale && note(staleText(pending.stale), "status-warning"),
        pending && copy(recovery(pending)),
        gate && !pending && gate.verdict !== "pass" && goal.status === "active" &&
          copy("Resolve any open findings and prepare the final work before requesting review in the conversation."),
        goal.review && heading("Latest saved review"),
        ...(goal.review ? receipt(goal.review, date) : [note("No independent review recorded.")]),
      ]),
      ui.divider(),
      section("Constraints", goal.constraints.length ? undefined : "No constraints recorded."),
      ...goal.constraints.map(item => group([
        copy(item.text), item.review ? note(`Reviewed ${date(item.review.at)}`) : note("No review note recorded."),
        item.review && copy(item.review.note),
      ])),
      ui.divider(),
      section("Project guidance", policies.length ? undefined : "No saved policy references."),
      ...policies.map(({ file, kind }) => projectPath(file) ?
        row(`policy-${file}`, `Inspect ${file}`, () => navigate({ tab: "Review", file }, "open-file"), file, kind, "link", "text-interactive") :
        group([copy(file), note(`${kind} · No safe workspace link`)])),
    ]
  }

  function contents(snapshot: Snapshot) {
    if (path) return fileView(snapshot.goal, path)
    if (detail) return evidenceView(detail)
    switch (tab) {
      case "Criteria": return [ui.frame({ w: "full", direction: "col", focusGroup: true, role: "list", label: "Success criteria" },
        snapshot.goal.criteria.map(criterion))]
      case "Tasks": return tasks(snapshot.goal, date, version)
      case "Review": return reviewView(snapshot)
      case "History": return history(snapshot.goal, date, version)
    }
  }

  const summary = gaps(data)
  const status = goal.status === "active" ? `Active · ${completion[assessment.completionState]}` : completion[assessment.completionState]
  const blockerCount = goal.review?.blockers.length ?? 0
  const review = reviewStatus(gate, goal.review)
  const navigation = ui.tabs({
    key: "goal-tabs", value: tab, variant: "underline", size: "small",
    items: tabs.map(name => ({ id: name, label: name })),
    onChange: view.Handler(event => {
      const selected = tabs.find(name => name === event.value)
      if (selected) navigate({ tab: selected })
    }),
  })

  return ui.frame({
    key: `goal-${page.scope.sessionID}-${path ?? detail?.id ?? tab}`,
    w: "full", h: "full", direction: "col", scrollY: true, px: padding, pt: 12, pb: 20,
    ...(detail || path ? { keys: ["Escape"], onKey: view.Handler(back) } : {}),
  }, [
    ui.row({ w: "full", gap: 8, align: "start", shrink: false }, [
      detail || path ? ui.button({
        key: "goal-back", text: path && detail ? "Back to criterion" : `Back to ${tab.toLowerCase()}`,
        icon: "arrow-left", variant: "ghost", size: "small", onPress: view.Handler(back),
      }) : ui.text(goal.objective, { w: 0, grow: 1, size: 17, weight: "semibold", wrap: true, role: "heading", color: "text-strong" }),
      (detail || path) && ui.spacer(), refresh,
    ]),
    !detail && !path && group([
      note(`${status} · Goal revision ${goal.revision}`),
      ui.text(`${count} of ${goal.criteria.length} ${goal.criteria.length === 1 ? "criterion" : "criteria"} with recorded evidence`, { w: "full", wrap: true, size: 13, weight: "medium" }),
      ui.progressBar({ w: "full", value: count, max: goal.criteria.length, height: 4, tone: "accent" }),
      Boolean(summary) && note(summary),
      note(blockerCount ? `${review} · ${blockerCount} open finding${blockerCount === 1 ? "" : "s"}` : review,
        blockerCount || pending?.problem ? "status-danger-strong" : "text-base"),
      prior && goal.status !== "complete" && tab !== "History" && note(`Reopened · ${prior.reason}`),
      goal.completion && tab !== "History" && copy(goal.completion.summary),
      goal.completion && tab !== "History" && note("Completion does not establish PR approval or merge."),
    ]),
    !detail && !path && navigation,
    ...contents(data),
    group([note(`Goal updated ${date(goal.updatedAt)}`)]),
  ])
}

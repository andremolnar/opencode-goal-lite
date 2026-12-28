import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import test from "node:test"

const desktop = process.env.OPENCODE_DESKTOP ?? "/Applications/OpenCode.app/Contents/MacOS/OpenCode"
const at = Date.UTC(2026, 11, 20, 14, 30)
const path = "src/settingsDialog.tsx"
const objective = "Make the settings dialog keyboard accessible"
const first = "Escape returns focus to the button that opened the dialog"
const second = "Tab stays inside the settings dialog"
const file = { kind: "file", reference: path, summary: "Focus returned to the trigger on commit A.", recordedAt: at }
const prior = {
  completion: { actor: "agent", summary: "Tested keyboard navigation. PR handoff pending.", at: at - 7200000 },
  reason: "Focus was lost on the second open.", reopenedAt: at - 3600000,
  review: { reviewer: "reviewer", verdict: "pass", at: at - 7500000, blockers: [] },
}
const sample = {
  state: "goal",
  goal: {
    objective, revision: 12, updatedAt: at, status: "active",
    criteria: [
      { id: "escape", text: first, evidence: file },
      { id: "tab", text: second, evidence: { ...file, summary: "Checked the focus trap." } },
      { id: "name", text: "Screen readers announce the dialog title" },
    ],
    tasks: [
      { id: "focus", text: "Restore focus when the dialog closes", required: true, status: "doing" },
      { id: "keyboard", text: "Check keyboard behavior", required: true, status: "blocked", reason: "Waiting for the focus fix." },
    ],
    removedTasks: [{ id: "old", reason: "Covered by the focus test.", removedAt: at }],
    constraints: [{ id: "access", text: "Preserve the tab order" }],
    policy: { adrs: [], review: ["CONTRIBUTING.md"] },
    review: { reviewer: "reviewer", verdict: "blocked", at, blockers: [{ id: "F7", summary: "Focus is lost when the dialog reopens." }] },
  },
  assessment: {
    completionState: "preparing", missingCriteria: ["name"], openRequiredTasks: ["focus", "keyboard"],
    unreviewedConstraints: ["access"], reviewGate: { reviewer: "reviewer", verdict: "blocked" },
  },
}

function click(elements, name, t) {
  const target = elements.find(item => item.label === name && item.focusable)
  assert.ok(target, `Missing ${name}: ${elements.filter(item => item.focusable).map(item => item.label).join(", ")}`)
  const [x, y, w, h] = target.rect
  return { type: "click", x: x + w / 2, y: y + h / 2, t }
}

for (const [theme, size] of [["dark", "1320x880"], ["light", "960x740"]]) {
  test(`Desktop Goal Lite navigation · ${theme} · ${size}`, t => {
    const directory = mkdtempSync(join(tmpdir(), "goal-desktop-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const gui = join(directory, "gui")
    cpSync(resolve("src/gui"), gui, { recursive: true })
    const entry = join(gui, "init.ts")
    const source = readFileSync(entry, "utf8")
    writeFileSync(entry, `import { fixtureServer } from "./fixture"\n` +
      source.replace('ctx.GetService("Server")', "fixtureServer"))
    writeFileSync(join(gui, "fixture.ts"), `
      const signal = { Connect() {} }
      let reads = 0
      export const fixtureServer = {
        Connected: signal, OnEvent() { return signal },
        async RpcAsync(id, method, input) {
          if (id !== "goal-lite" || method !== "inspect") throw new Error("Unexpected request")
          const snapshot = ${JSON.stringify(sample)}
          snapshot.sessionID = input.sessionID
          if (++reads > 1) {
            snapshot.goal.revision = 13
            snapshot.goal.completionHistory = [${JSON.stringify(prior)}]
          }
          if (reads > 2) return { ok: true, json: { output: { state: reads === 3 ? "empty" : "unreadable", sessionID: input.sessionID } } }
          return { ok: true, json: { output: snapshot } }
        }
      }
    `)
    const script = join(directory, "actions.json")
    const output = join(directory, "tree.json")
    const captures = process.env.GOAL_SNAPSHOTS
    if (captures) mkdirSync(captures, { recursive: true })
    function render(events, name) {
      writeFileSync(script, JSON.stringify(events))
      const snap = captures && name ? join(captures, `${name}-${theme}.png`) : join(directory, "temp.png")
      execFileSync(desktop, [
        "--plugin-dir", gui, "--scene", "session", "--theme", theme, "--size", size, "--scale", "1",
        "--tree", output, "--script", script, "--at", String((events.at(-1)?.t ?? 0) + 0.9), "--snap", snap,
      ], { timeout: 20000, stdio: "pipe" })
      return JSON.parse(readFileSync(output, "utf8")).elements.filter(item => item.opacity > 0 && !item.inert)
    }
    function expectText(elements, text) {
      assert.ok(elements.some(item => item.text?.includes(text)), `Missing ${text}: ${elements.map(item => item.text).filter(Boolean).slice(-18).join(", ")}`)
    }
    function expectSection(elements, title, content) {
      const heading = elements.find(item => item.text === title)
      const body = elements.find(item => item.text?.startsWith(content))
      assert.ok(heading && body, `Missing section: ${title}`)
      const gap = body.rect[1] - heading.rect[1] - heading.rect[3]
      assert.ok(gap >= 0 && gap <= 16, `${title}: ${gap} pt gap`)
    }
    const open = click(render([]), "Open Goal Lite", 0.45)
    const overview = render([open], "overview")
    expectText(overview, objective)
    expectText(overview, "2 of 3 criteria")
    expectText(overview, "Goal revision 12")
    const select = click(overview, `Inspect ${first}`, 1.3)
    const detail = render([open, select], "criterion")
    expectText(detail, "commit A")
    expectText(detail, "No verified result")
    click(detail, `Inspect ${path}`, 2.1)
    const enter = { type: "key", name: "Enter", t: 2.1 }
    const reference = render([open, select, enter], "reference")
    expectText(reference, "Criteria citing this file")
    expectText(reference, second)
    click(reference, "Open in workspace", 2.9)
    const escape = { type: "key", name: "Escape", t: 2.9 }
    const back = render([open, select, enter, escape])
    expectText(back, "commit A")
    const reenter = render([open, select, enter, escape, { ...escape, t: 3.7 }, { ...enter, t: 4.5 }])
    expectText(reenter, "Criterion · escape")
    const refresh = click(overview, "Refresh goal", 1.3)
    const refreshed = render([open, refresh])
    expectText(refreshed, "Goal revision 13")
    const history = click(refreshed, "History", 2.1)
    const past = render([open, refresh, history], "history")
    expectText(past, prior.reason)
    expectText(past, "Previous completion")
    expectText(past, "PR handoff pending")
    const empty = [open, refresh, click(refreshed, "Refresh goal", 2.1)]
    const blank = render(empty, "empty")
    expectText(blank, "No goal in this session")
    expectText(render([...empty, click(blank, "Refresh goal", 2.9)], "unreadable"), "Saved goal unreadable")
    const review = click(overview, "Review", 1.3)
    const feedback = render([open, review], "review")
    expectText(feedback, "Open finding F7")
    expectSection(feedback, "Constraints", "Preserve the tab order")
    expectSection(feedback, "Project guidance", "CONTRIBUTING.md")
    const tasks = click(overview, "Tasks", 1.3)
    const plan = render([open, tasks], "tasks")
    expectText(plan, "Waiting for the focus fix.")
    expectText(plan, "Covered by the focus test.")
    expectSection(plan, "Removed tasks", "old · Removed")
  })
}

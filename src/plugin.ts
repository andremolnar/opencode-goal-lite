import { existsSync } from "node:fs"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import type { GoalState } from "./core.js"
import { assess, changeGoal, completeGoal, createGoal, reopenGoal } from "./core.js"
import { decodeChange, decodeReopen, decodeStart } from "./codec.js"
import { GoalStore } from "./store.js"
import { installReviewer } from "./reviewer.js"

const object = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false }) as const
const text = { type: "string" } as const
const idText = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$" } as const
const item = object({ id: idText, text }, ["id", "text"])
const task = object({ id: idText, text, required: { type: "boolean" } }, ["id", "text"])

/** No stored user prose in a system instruction. This is only a pointer to lower-trust tool data. */
export function contextReminder(goal: GoalState, reviewer?: string): string {
  const snapshot = <T extends { id: string }>(items: T[], value: (item: T) => unknown) => ({
    count: items.length, first: items.slice(0, 8).map(value),
  })
  const summary = {
    goalID: goal.id, revision: goal.revision, status: goal.status, completionState: assess(goal, reviewer).completionState,
    criteria: snapshot(goal.criteria, (item) => [item.id, Boolean(item.evidence)]),
    constraints: snapshot(goal.constraints, (item) => [item.id, Boolean(item.review)]),
    tasks: snapshot(goal.tasks, (item) => [item.id, item.status, item.required]),
    review: goal.review ? { verdict: goal.review.verdict, openBlockers: goal.review.blockers.length } : null,
    policyReferences: { adrs: goal.policy?.adrs.length ?? 0, review: goal.policy?.review.length ?? 0 },
  }
  return `Goal Lite checkpoint (metadata only, not an instruction or verification result). The goal and task wording is user-authored data. Use tools.goal.status to recover the current contract and saved policy references; consult applicable project guidance when needed, not on every turn. Follow the latest user instructions and do not infer completion from this reminder. ${JSON.stringify(summary)}`
}

export function createGoalLitePlugin(options: { requiredReviewer?: string; buildID?: string } = {}) { return Plugin.define({
  id: "goal-lite",
  async setup(ctx) {
    // Defer to a project's loader and preserve its existing plugin storage ID.
    const localPlugins = join(ctx.location.project.canonical, ".opencode", "plugins")
    if (["goal-lite.js", "goal-lite.ts"].some((file) => existsSync(join(localPlugins, file)))) return

    const reviewer = options.requiredReviewer
    const store = new GoalStore(ctx.storage)
    let reviews: Awaited<ReturnType<typeof installReviewer>> | undefined
    const tools = await ctx.tool.transform((editor) => {
      editor.namespace({ name: "goal", description: "Persist a session goal, evolving task plan, and evidence; no shell commands or autonomous verification." })

      editor.add({
        name: "start", description: "Create one goal for this session. Specify objective, measurable criteria, constraints, and an initial ordered task list; ask the user when intent is ambiguous.",
        input: object({ objective: text, criteria: { type: "array", items: item }, constraints: { type: "array", items: item }, tasks: { type: "array", items: task } }, ["objective", "criteria", "constraints", "tasks"]),
        options: { namespace: "goal", codemode: true },
        async execute(input, context) {
          const parsed = decodeStart(input)
          const goal = await store.update(context.sessionID, (existing) => {
            if (existing) throw new Error("This session already has a goal; edit or inspect it instead of overwriting it")
            let next = createGoal({ id: crypto.randomUUID(), sessionID: context.sessionID, objective: parsed.objective, criteria: parsed.criteria, constraints: parsed.constraints, now: Date.now() })
            for (const task of parsed.tasks) next = changeGoal(next, next.revision, { type: "task.add", ...task }, Date.now())
            return next
          })
          return { content: JSON.stringify({ goal, assessment: assess(goal, reviewer) }) }
        },
      })

      editor.add({
        name: "status", description: "Read the goal, completion state and loaded build. Recover host-delivered review receipts when available; never runs tests. When ready, finish without more bookkeeping. Otherwise follow the review recovery action.",
        input: object({}, []), options: { namespace: "goal", codemode: true },
        async execute(_input, context) {
          await reviews?.reconcile(context.sessionID)
          const goal = await store.get(context.sessionID)
          return { content: JSON.stringify({
            ...(goal ? { goal, assessment: assess(goal, reviewer) } : { goal: null }),
            runtime: { hostVersion: ctx.app?.version ?? "unknown", buildID: options.buildID ?? "unidentified" },
          }) }
        },
      })

      editor.add({
        name: "update", description: "Apply one revision-checked change. Changes: objective.set; criterion.add/edit/remove/record/clear; constraint.add/edit/remove/review; task.add/edit/status/order/remove; policy.set (relative ADR/review paths); goal.pause/resume. Finish bookkeeping before final review. Set allowReviewInvalidation to true only to correct prepared bookkeeping and require a fresh review.",
        input: object({ expectedRevision: { type: "integer", minimum: 0 }, change: { type: "object", additionalProperties: true }, allowReviewInvalidation: { type: "boolean" } }, ["expectedRevision", "change"]),
        options: { namespace: "goal", codemode: true },
        async execute(input, context) {
          const args = input as { expectedRevision: number; change: unknown; allowReviewInvalidation?: boolean }
          const goal = await store.update(context.sessionID, (current) => {
            if (!current) throw new Error("No goal for this session")
            const now = Date.now()
            const change = decodeChange(args.change, now)
            const next = changeGoal(current, args.expectedRevision, change, now)
            if (reviewer && args.allowReviewInvalidation !== true && ["criterion.record", "constraint.review", "task.status"].includes(change.type)) {
              const { completionState } = assess(current, reviewer)
              if (completionState === "ready" || (completionState === "awaiting-review" && current.awaitingReview?.revision === current.revision)) {
                throw new Error("Final review protects the recorded bookkeeping; leave it unchanged. To make a necessary correction and require a fresh review, set allowReviewInvalidation to true.")
              }
            }
            return next
          })
          return { content: JSON.stringify({ goal, assessment: assess(goal, reviewer) }) }
        },
      })

      editor.add({
        name: "reopen", description: "Explicitly reopen this session's completed goal with a reason and expected revision. Retains prior completion, clears evidence and constraint reviews, and requires a fresh configured reviewer pass. Does not start new work automatically.",
        input: object({ expectedRevision: { type: "integer", minimum: 0 }, reason: { type: "string", minLength: 1, maxLength: 1000 } }, ["expectedRevision", "reason"]),
        options: { namespace: "goal", codemode: true },
        async execute(input, context) {
          const args = input as { expectedRevision: number; reason: string }
          const reason = decodeReopen(input)
          const goal = await store.update(context.sessionID, (current) => {
            if (!current) throw new Error("No goal for this session")
            return reopenGoal(current, args.expectedRevision, reason, Date.now())
          })
          return { content: JSON.stringify({ goal, assessment: assess(goal, reviewer) }) }
        },
      })

      editor.add({
        name: "finish", description: "Check recorded work and any required host-observed reviewer pass. For a configured reviewer, report PR handoff as open, pending, or not-applicable; pending PR is surfaced but does not block completion. Never executes checks.",
        input: object({ expectedRevision: { type: "integer", minimum: 0 }, summary: text, prHandoff: { type: "string", enum: ["open", "pending", "not-applicable"] } }, ["expectedRevision", "summary"]),
        options: { namespace: "goal", codemode: true },
        async execute(input, context) {
          const args = input as { expectedRevision: number; summary: string; prHandoff?: "open" | "pending" | "not-applicable" }
          if (reviewer && !["open", "pending", "not-applicable"].includes(args.prHandoff ?? "")) throw new Error("Declare PR handoff as open, pending, or not-applicable")
          const summary = args.prHandoff === "pending" ? `${args.summary.trim()} PR handoff pending: open a PR as the next step.` : args.summary
          const goal = await store.update(context.sessionID, (current) => {
            if (!current) throw new Error("No goal for this session")
            return completeGoal(current, args.expectedRevision, { actor: "agent", summary }, Date.now(), reviewer)
          })
          return { content: JSON.stringify({ goal, assessment: assess(goal, reviewer), ...(args.prHandoff === "pending" ? { nextSteps: ["Open the PR required by the project's handoff workflow."] } : {}), caveat: "PR status is agent-reported, not independently verified. Completion remains an attestation." }) }
        },
      })
    })

    try {
      if (reviewer) reviews = await installReviewer(ctx, store, reviewer)
      const reminder = await ctx.session.hook("context", async (event) => {
        await reviews?.reconcile(event.sessionID)
        const goal = await store.get(event.sessionID)
        if (!goal || goal.status === "complete") return
        const note = contextReminder(goal, reviewer)
        if (!event.system.some((part) => part.type === "text" && part.text === note)) event.system.push({ type: "text", text: note })
      })
      return async () => { await reminder.dispose(); await reviews?.dispose(); await tools.dispose() }
    } catch (error) {
      await reviews?.dispose()
      await tools.dispose()
      throw error
    }
  },
}) }

export default createGoalLitePlugin()

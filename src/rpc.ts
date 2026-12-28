import { Rpc } from "@opencode/plugin/rpc"
import type { Context } from "@opencode/plugin/promise/plugin"
import { z } from "zod"
import { assess } from "./core.js"
import { inspection, type Inspection } from "./schema.js"
import type { GoalStore } from "./store.js"

const session = z.strictObject({ sessionID: z.string().min(1).max(256) })

export const GoalLite = Rpc.define({
  id: "goal-lite",
  methods: { inspect: { input: session, output: inspection } },
  events: { changed: { schema: session } },
})

export function registerInspection(ctx: Context, store: Pick<GoalStore, "get">, reviewer?: string) {
  return ctx.rpc.register(GoalLite, {
    async inspect({ sessionID }, { signal }): Promise<Inspection> {
      try {
        const info = await ctx.session.get({ sessionID }, { signal })
        if (info.id !== sessionID || info.projectID !== ctx.location.project.id ||
          info.location.directory !== ctx.location.directory) {
          return { state: "unavailable", sessionID }
        }
      } catch {
        return { state: "unavailable", sessionID }
      }
      try {
        const goal = await store.get(sessionID)
        if (!goal) return { state: "empty", sessionID }
        return inspection.parse({ state: "goal", sessionID, goal, assessment: assess(goal, reviewer) })
      } catch {
        return { state: "unreadable", sessionID }
      }
    },
  })
}

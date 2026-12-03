import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

const manifest = new URL("./dist/build.json", import.meta.url)
const installed = new URL("./node_modules/@opencode/plugin/package.json", import.meta.url)

// Stable global entry. Only the build command publishes code; setup never installs or builds.
export default {
  id: "goal-lite",
  async setup(ctx) {
    const localPlugins = join(ctx.location.project.canonical, ".opencode", "plugins")
    if (["goal-lite.js", "goal-lite.ts"].some((file) => existsSync(join(localPlugins, file)))) return

    let buildID
    if (existsSync(manifest) && existsSync(installed)) {
      try {
        const saved = JSON.parse(readFileSync(manifest, "utf8"))
        if (saved.version === 1 && typeof saved.buildID === "string" && /^[0-9a-f]{64}$/.test(saved.buildID)) buildID = saved.buildID
      } catch { /* A partial build exposes a diagnostic, never an older implementation. */ }
    }
    const built = buildID && new URL(`./dist/builds/${buildID}/plugin.js`, import.meta.url)
    if (built && existsSync(built)) {
      const { createGoalLitePlugin } = await import(built.href)
      return createGoalLitePlugin({ requiredReviewer: ctx.options?.requiredReviewer, buildID }).setup(ctx)
    }
    const registration = await ctx.tool.transform((editor) => {
      editor.namespace({ name: "goal", description: "Goal Lite needs a local build before use." })
      editor.add({
        name: "status",
        description: "Report why Goal Lite is unavailable in this checkout.",
        input: { type: "object", properties: {}, required: [], additionalProperties: false },
        options: { namespace: "goal", codemode: true },
        async execute() {
          return { content: JSON.stringify({ goal: null, error: "Goal Lite needs installed dependencies and a complete versioned build.", setup: "npm ci --ignore-scripts && npm run build" }) }
        },
      })
    })
    return () => registration.dispose()
  },
}

import test from "node:test"
import assert from "node:assert/strict"
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import plugin from "../dist/plugin.js"
import loader from "../loader.js"

for (const entry of [plugin, loader]) test(`global ${entry === loader ? "loader" : "plugin"} defers to a project's local Goal Lite without registering tools or hooks`, async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-lite-local-priority-"))
  try {
    const plugins = join(root, ".opencode", "plugins")
    await mkdir(plugins, { recursive: true })
    await writeFile(join(plugins, "goal-lite.js"), "export default {}\n")

    const cleanup = await entry.setup({
      location: { project: { canonical: root } },
      storage: { get: async () => { throw new Error("Global storage was read") } },
      tool: { transform: async () => { throw new Error("Global tools were registered") } },
      session: { hook: async () => { throw new Error("Global context hook was registered") } },
    })
    assert.equal(cleanup, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("an unbuilt global loader reports setup without running installation or verification", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-lite-unbuilt-"))
  try {
    await writeFile(join(root, "loader.js"), await readFile(new URL("../loader.js", import.meta.url), "utf8"))
    const entry = (await import(pathToFileURL(join(root, "loader.js")).href)).default
    const tools = new Map()
    const cleanup = await entry.setup({
      location: { project: { canonical: root } },
      tool: { transform: async (register) => {
        register({ namespace() {}, add: (tool) => tools.set(tool.name, tool) })
        return { dispose: async () => tools.clear() }
      } },
    })
    assert.deepEqual([...tools.keys()], ["status"])
    const status = JSON.parse((await tools.get("status").execute()).content)
    assert.equal(status.goal, null)
    assert.match(status.error, /complete versioned build/)
    assert.equal(status.setup, "npm ci --ignore-scripts && npm run build")
    await cleanup()
    assert.equal(tools.size, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("reloading the global loader replaces cached transitive modules after a rebuild", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-lite-loader-rebuild-"))
  try {
    const path = join(root, "loader.js")
    const dist = join(root, "dist")
    await writeFile(path, await readFile(new URL("../loader.js", import.meta.url), "utf8"))
    await mkdir(join(root, "node_modules", "@opencode", "plugin"), { recursive: true })
    await writeFile(join(root, "node_modules", "@opencode", "plugin", "package.json"), "{}")
    await mkdir(dist, { recursive: true })
    await writeFile(join(dist, "plugin.js"), `
      import { version } from "./reviewer.js"
      export const createGoalLitePlugin = (options) => ({ setup(ctx) { ctx.loaded = version; ctx.optionsSeen = options } })
    `)
    for (const [index, version] of ["old", "new"].entries()) {
      await writeFile(join(dist, "reviewer.js"), `export const version = ${JSON.stringify(version)}\n`)
      const buildID = String(index + 1).repeat(64)
      await mkdir(join(dist, "builds", buildID), { recursive: true })
      for (const file of ["plugin.js", "reviewer.js"]) await cp(join(dist, file), join(dist, "builds", buildID, file))
      await writeFile(join(dist, "build.json"), JSON.stringify({ version: 1, buildID }))
      const entry = (await import(`${pathToFileURL(path).href}?reload=${index}`)).default
      const ctx = { location: { project: { canonical: root } } }
      await entry.setup(ctx)
      assert.equal(entry.id, "goal-lite")
      assert.equal(ctx.loaded, version)
      assert.equal(ctx.optionsSeen.buildID, buildID)
      assert.equal(ctx.optionsSeen.requiredReviewer, undefined, "The global default must not require CreativeXHub's reviewer")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { publishBuild } from "../build.mjs"

test("build identity covers transitive modules and publishes complete immutable generations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-lite-build-"))
  try {
    await assert.rejects(publishBuild(directory), /missing plugin.js/)
    await writeFile(join(directory, "plugin.js"), 'export { value } from "./core.js"\n')
    await writeFile(join(directory, "core.js"), "export const value = 1\n")
    const first = await publishBuild(directory)
    assert.equal(await publishBuild(directory), first)
    assert.deepEqual(JSON.parse(await readFile(join(directory, "build.json"), "utf8")), { version: 1, buildID: first })
    await writeFile(join(directory, "core.js"), "export const value = 2\n")
    const second = await publishBuild(directory)
    assert.notEqual(second, first)
    assert.equal(await readFile(join(directory, "builds", first, "core.js"), "utf8"), "export const value = 1\n")
    assert.equal(await readFile(join(directory, "builds", second, "core.js"), "utf8"), "export const value = 2\n")
    assert.deepEqual((await readdir(join(directory, "builds"))).sort(), [first, second].sort())
    assert.deepEqual((await readdir(join(directory, "builds", second))).sort(), ["core.js", "plugin.js"])
    await writeFile(join(directory, "builds", second, "core.js"), "modified")
    await assert.rejects(publishBuild(directory), /immutable build was modified/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

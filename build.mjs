import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

/** Publish a complete, immutable module graph before switching the loader's manifest. */
export async function publishBuild(directory) {
  const files = (await readdir(directory)).filter((file) => file.endsWith(".js")).sort()
  if (!files.includes("plugin.js")) throw new Error("Goal Lite compilation is missing plugin.js")
  const contents = await Promise.all(files.map(async (file) => [file, await readFile(join(directory, file), "utf8")]))
  const buildID = createHash("sha256").update(JSON.stringify(contents)).digest("hex")
  const builds = join(directory, "builds")
  await mkdir(builds, { recursive: true })
  const staging = await mkdtemp(join(builds, ".staging-"))
  try {
    for (const [file, content] of contents) await writeFile(join(staging, file), content)
    try {
      await rename(staging, join(builds, buildID))
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error
      // A repeated build must not replace code that a running host already imported.
      for (const [file, content] of contents) {
        if (await readFile(join(builds, buildID, file), "utf8") !== content) throw new Error("Goal Lite immutable build was modified")
      }
    }
    const manifest = join(directory, `.build-${crypto.randomUUID()}.json`)
    try {
      await writeFile(manifest, JSON.stringify({ version: 1, buildID }) + "\n")
      await rename(manifest, join(directory, "build.json"))
    } finally {
      await rm(manifest, { force: true })
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  return buildID
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(`Goal Lite build ${await publishBuild(fileURLToPath(new URL("./dist/", import.meta.url)))}`)
}

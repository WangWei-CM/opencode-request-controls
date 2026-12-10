import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"

const source = JSON.parse(await readFile("package.json", "utf8"))
const directory = path.resolve("artifacts", "opencode-request-controls")
await rm(directory, { recursive: true, force: true })
await mkdir(directory, { recursive: true })
await Promise.all(["dist", "docs", "README.md", "RELEASE_NOTES.md", "VALIDATION.md", "LICENSE", "THIRD_PARTY_NOTICES.md"].map((file) => cp(file, path.join(directory, file), { recursive: true })))
// The server bundle includes its non-host dependencies. A local plugin can be installed
// from this folder without npm, while published packages retain their SDK version contract.
await writeFile(path.join(directory, "package.json"), JSON.stringify({
  name: source.name, version: source.version, description: source.description,
  type: source.type, license: source.license, exports: source.exports,
}, null, 2) + "\n")
console.log(directory)

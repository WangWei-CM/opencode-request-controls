import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"

const pkg = JSON.parse(await readFile("package.json", "utf8"))
const filename = `${pkg.name}-${pkg.version}.zip`
const destination = path.resolve("artifacts", filename)
if (process.platform === "win32") {
  const quote = (value) => `'${value.replaceAll("'", "''")}'`
  execFileSync("pwsh", ["-NoProfile", "-Command", `Compress-Archive -LiteralPath ${quote(path.resolve("artifacts", pkg.name))} -DestinationPath ${quote(destination)} -Force`], { stdio: "inherit", windowsHide: true })
} else {
  execFileSync("zip", ["-q", "-r", filename, pkg.name], { cwd: "artifacts", stdio: "inherit" })
}
const hash = createHash("sha256").update(await readFile(destination)).digest("hex")
await writeFile(path.join("artifacts", "SHA256SUMS"), `${hash}  ${filename}\n`)
console.log(`${destination}\nSHA-256: ${hash}`)

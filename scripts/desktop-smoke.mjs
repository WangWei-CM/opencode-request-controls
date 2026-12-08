import assert from "node:assert/strict"
import { spawn, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

// Runs unchanged installed Desktop bundles, never a development build. All writes
// and the private service registration remain under the freshly created root.
const plugin = path.resolve(process.env.OPENCODE_TEST_PLUGIN || fileURLToPath(new URL("..", import.meta.url)))
const installed = process.env.OPENCODE_TEST_RESOURCES || "C:/Users/Administrator/AppData/Local/Programs/ai.opencode.desktop/resources"
const core = process.env.OPENCODE_TEST_TOOLING || "E:/Temp/opencode-request-controls-core"
const require = createRequire(path.join(core, "packages/desktop/package.json"))
const asar = createRequire(require.resolve("app-builder-lib"))("@electron/asar")
const { chromium } = createRequire(path.join(core, "packages/app/package.json"))("@playwright/test")
const electron = process.env.OPENCODE_TEST_ELECTRON || path.join(core, "packages/desktop/node_modules/electron/dist/electron.exe")
const root = await mkdtemp("C:/Users/Administrator/AppData/Local/Temp/opencode/request-controls-desktop-")
const dynamicPort = process.argv.includes("--dynamic-port")
if (process.platform === "win32" && process.env.OPENCODE_TEST_ISOLATED_DESKTOP !== "1")
  throw new Error("Desktop tests must be launched on a separate Windows desktop. Do not run on the user's active desktop. Set OPENCODE_TEST_ISOLATED_DESKTOP=1 only in that isolated launcher.")
const application = path.join(root, "stock-app")
const report = { root, plugin, application, stockArchive: path.join(installed, "app.asar"), checks: [] }
const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex")
report.pluginSha256 = Object.fromEntries(await Promise.all(["package.json", "dist/server.js", "dist/rpc.js", "dist/gui-experimental.cjs"].map(async (file) => [file, sha256(await readFile(path.join(plugin, file)))])))
const archiveHash = sha256(await readFile(report.stockArchive))
report.archiveSha256 = archiveHash
const packaged = JSON.parse(asar.extractFile(report.stockArchive, "package.json").toString())
assert.equal(packaged.version, "2.4.2")
report.desktopVersion = packaged.version
report.electronVersion = require("electron/package.json").version

// Read-only assertions against the actual installed bundle before launching it.
const files = asar.listPackage(report.stockArchive)
const mainFiles = files.filter((name) => /^[/\\]out[/\\]main[/\\].*\.js$/.test(name))
const main = mainFiles.map((name) => asar.extractFile(report.stockArchive, name.slice(1)).toString()).join("\n")
for (const term of ["OPENCODE_DESKTOP_TEST_ROOT", "OPENCODE_DESKTOP_ISOLATED_SERVER", "OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION", "opencode-cli-dev.exe"])
  assert.ok(main.includes(term), `Installed Desktop does not contain isolation support: ${term}`)
report.checks.push("installed stock archive has isolation support")

// Isolated mode uses a fixed listener. Refuse to launch if anything owns it.
if (!dynamicPort) await new Promise((resolve, reject) => {
  const server = net.createServer()
  server.once("error", reject)
  server.listen(0x0c0c, "0.0.0.0", () => server.close(resolve))
})
await mkdir(application)
asar.extractAll(report.stockArchive, application)
for (const name of mainFiles) {
  const relative = name.slice(1)
  assert.equal(sha256(await readFile(path.join(application, relative))), sha256(asar.extractFile(report.stockArchive, relative)))
}
await mkdir(path.join(application, "resources"), { recursive: true })
await copyFile(path.join(installed, "opencode-cli.exe"), path.join(application, "resources/opencode-cli-dev.exe"))
if (dynamicPort) await copyFile(path.join(installed, "opencode-cli.exe"), path.join(application, "resources/opencode-cli.exe"))
await copyFile(path.join(installed, "opencode-cli.version"), path.join(application, "resources/opencode-cli.version"))
report.cliSha256 = sha256(await readFile(path.join(installed, "opencode-cli.exe")))
assert.equal(sha256(await readFile(path.join(application, "resources/opencode-cli-dev.exe"))), report.cliSha256)
assert.equal((await readFile(path.join(installed, "opencode-cli.version"), "utf8")).trim(), "2.4.2")
report.checks.push("extracted stock main bundles and CLI are byte-identical")

await Promise.all(["home", "config/opencode", "data", "state", "cache", "desktop", "session", "roaming", "local", "workspace", "temp"].map((item) => mkdir(path.join(root, item), { recursive: true })))
await writeFile(path.join(root, "config/opencode/opencode.json"), JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [plugin] }, null, 2))
// Skip only the first-run project wizard in this new disposable profile. On
// Windows its Documents lookup cannot resolve a shell folder for a fake HOME.
await writeFile(path.join(root, "desktop/opencode.settings"), JSON.stringify({ firstLaunchOnboardingComplete: true }))
if (dynamicPort) {
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)) })
  })
  // This is a brand-new service config under our private XDG_CONFIG_HOME.
  // Never change a machine-wide or existing user's service configuration.
  await writeFile(path.join(root, "config/opencode/service.json"), JSON.stringify({ hostname: "127.0.0.1", port }))
  report.servicePort = port
}
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS"].includes(key.toUpperCase())))
Object.assign(env, {
  HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"),
  APPDATA: path.join(root, "roaming"), LOCALAPPDATA: path.join(root, "local"),
  TEMP: path.join(root, "temp"), TMP: path.join(root, "temp"),
  XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"),
  XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"),
  OPENCODE_CONFIG_DIR: path.join(root, "config/opencode"), OPENCODE_DB: path.join(root, "data/test.db"),
  OPENCODE_DESKTOP_TEST_ROOT: root, OPENCODE_DESKTOP_ISOLATED_SERVER: dynamicPort ? "0" : "1", OPENCODE_DESKTOP_REUSE_SERVER: "0",
  OPENCODE_DESKTOP_DISABLE_PROTOCOL_REGISTRATION: "1", OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT: "0",
  NO_PROXY: "127.0.0.1,localhost,::1",
})
report.isolation = { testRoot: root, userData: path.join(root, "desktop"), database: env.OPENCODE_DB, credentialsInherited: false, protocolRegistration: false, reuseServer: false }
if (dynamicPort) {
  // Stock Desktop clears XDG_STATE_HOME on Windows before ordinary startup.
  // Its default discovery then uses os.homedir()/.local/state. Prove that path
  // resolves inside our fresh root before allowing any OpenCode code to run.
  const home = execFileSync(electron, ["-p", "require('node:os').homedir()"], { env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, encoding: "utf8", windowsHide: true }).trim()
  assert.equal(path.resolve(home), path.resolve(env.HOME))
  report.isolation.mode = "private HOME with stock dynamic-port service startup; fixed port 3084 is unavailable"
  report.isolation.serviceFile = path.join(home, ".local/state/opencode/service.json")
  report.checks.push("Electron home and default service registration resolve only within fresh temporary root")
}
const child = spawn(electron, [application], { env, cwd: path.join(root, "workspace"), stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
let output = ""
let browser
const consoleMessages = []
let timeout
const endpoint = new Promise((resolve, reject) => {
  timeout = setTimeout(() => reject(new Error("Desktop did not expose its isolated CDP endpoint within 70 seconds")), 70000)
  child.once("error", reject)
  child.once("exit", (code) => reject(new Error(`Desktop exited before debugger was available: ${code}`)))
  const capture = (chunk) => {
    output += chunk.toString()
    const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/.exec(output)
    if (match) { clearTimeout(timeout); resolve(match[1]) }
  }
  child.stdout.on("data", capture)
  child.stderr.on("data", capture)
})

async function snapshot(page, name) {
  await writeFile(path.join(root, `${name}.txt`), await page.locator("body").innerText())
  await page.screenshot({ path: path.join(root, `${name}.png`), fullPage: true })
}

try {
  browser = await chromium.connectOverCDP(await endpoint, { noDefaults: true, timeout: 15000 })
  report.checks.push("stock renderer CDP attached with noDefaults and no media emulation")
  const context = browser.contexts()[0]
  context.on("page", (page) => page.on("console", (message) => consoleMessages.push({ type: message.type(), text: message.text() })))
  for (const page of context.pages()) {
    page.on("console", (message) => consoleMessages.push({ type: message.type(), text: message.text() }))
    page.on("pageerror", (error) => consoleMessages.push({ type: "pageerror", text: String(error) }))
  }
  const page = context.pages()[0] || await context.waitForEvent("page", { timeout: 20000 })
  page.setDefaultTimeout(15000)
  await page.waitForLoadState("domcontentloaded")
  await page.locator("body").waitFor({ state: "visible" })
  await page.waitForFunction(() => document.body.innerText.trim().length > 0, null, { timeout: 35000 })
  await delay(1500)
  report.pageUrl = page.url()
  await snapshot(page, "01-startup")
  await writeFile(path.join(root, "startup-controls.json"), JSON.stringify(await page.locator("button,a,input,[role=button]").evaluateAll((nodes) => nodes.map((node) => ({ tag: node.tagName, text: node.textContent, label: node.getAttribute("aria-label"), title: node.getAttribute("title"), role: node.getAttribute("role") }))), null, 2))

  // Open the actual host settings page, not a fixture route.
  await page.keyboard.press("Control+,")
  await page.getByText(/^(Request controls|请求控制)$/).waitFor({ state: "visible", timeout: 20000 })
  await snapshot(page, "02-host-settings")
  const requestControls = page.getByRole("tab", { name: /Request controls|请求控制/i })
  if (await requestControls.count()) await requestControls.click()
  else await page.getByText(/^(Request controls|请求控制)$/).click()
  const settings = page.locator("section.request-controls.rc-settings")
  await settings.waitFor({ state: "visible", timeout: 20000 })
  await settings.getByRole("button", { name: /^(Save settings|保存设置)$/i }).waitFor({ state: "visible", timeout: 20000 })
  assert.equal(await settings.getByRole("alert").count(), 0)
  report.checks.push("real host registered Request controls settings page")
  report.checks.push("settings RPC reached stock server and rendered saved defaults")
  await snapshot(page, "03-plugin-settings")

  // Make an isolated setting change and confirm a round-trip through stock RPC.
  const master = settings.getByRole("checkbox", { name: /Enable error recovery rules|启用错误恢复规则/i })
  assert.equal(await master.isChecked(), true)
  await master.uncheck()
  await settings.getByRole("button", { name: /^(Save settings|保存设置)$/i }).click()
  await settings.getByRole("status").filter({ hasText: /Settings saved to the server|设置已保存到服务端/i }).waitFor()
  // A contrary unsaved draft proves reload returns the server value rather than
  // merely preserving the checkbox already visible before the RPC completes.
  await master.check()
  await settings.getByRole("button", { name: /Reload saved settings|重新加载已保存设置/i }).click()
  await page.waitForFunction(() => document.querySelector("section.rc-settings input[type=checkbox]")?.checked === false)
  assert.equal(await settings.getByRole("checkbox", { name: /Enable error recovery rules|启用错误恢复规则/i }).isChecked(), false)
  report.checks.push("isolated settings save and reload persist via stock RPC")
  await snapshot(page, "04-settings-roundtrip")

  const extensions = page.getByRole("tab", { name: /Extensions|扩展/i })
  if (await extensions.count()) await extensions.click()
  else await page.getByText(/^(Extensions|扩展)$/).click()
  await page.getByText(/^(Plugins|插件)$/).click()
  await page.getByText(/request-controls|opencode-request-controls/, { exact: false }).first().waitFor()
  assert.equal(await page.getByRole("alert").count(), 0)
  await snapshot(page, "05-extensions")
  report.extensionText = await page.locator("body").innerText()
  report.checks.push("plugin is listed in stock Extensions UI")
  report.status = "passed"
} catch (error) {
  report.status = "failed"
  report.error = error instanceof Error ? error.stack : String(error)
  if (browser) for (const page of browser.contexts().flatMap((context) => context.pages())) {
    await snapshot(page, "failure").catch(() => {})
  }
} finally {
  clearTimeout(timeout)
  await browser?.close().catch(() => {})
  if (child.exitCode === null) {
    try { execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }) } catch {}
  }
  // The service is detached. Only terminate PIDs whose executable lives in this
  // unique root; never invoke shared service commands or inspect real profiles.
  let ownService
  for (const file of [path.join(root, "desktop/opencode/service.json"), path.join(root, "state/opencode/service.json"), path.join(root, "home/.local/state/opencode/service.json")]) {
    try {
      const registration = JSON.parse(await readFile(file, "utf8"))
      const details = JSON.parse(execFileSync("pwsh", ["-NoProfile", "-Command", `Get-CimInstance Win32_Process -Filter 'ProcessId = ${Number(registration.pid)}' | Select-Object ProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress`], { encoding: "utf8", windowsHide: true }))
      assert.ok(path.resolve(details.ExecutablePath).toLowerCase().startsWith(path.resolve(root).toLowerCase() + path.sep))
      ownService = { pid: registration.pid, url: registration.url, executable: details.ExecutablePath, version: registration.version }
      execFileSync("taskkill", ["/PID", String(registration.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    } catch (error) {
      if (error.code !== "ENOENT") (report.cleanupWarnings ??= []).push(String(error))
    }
  }
  report.privateService = ownService
  report.pluginUnchangedDuringTest = (await Promise.all(Object.entries(report.pluginSha256).map(async ([file, hash]) => sha256(await readFile(path.join(plugin, file))) === hash))).every(Boolean)
  report.installedArchiveUnchanged = sha256(await readFile(report.stockArchive)) === archiveHash
  report.installedCliUnchanged = sha256(await readFile(path.join(installed, "opencode-cli.exe"))) === report.cliSha256
  await writeFile(path.join(root, "desktop.log"), output)
  await writeFile(path.join(root, "console.json"), JSON.stringify(consoleMessages, null, 2))
  await writeFile(path.join(root, "result.json"), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
}

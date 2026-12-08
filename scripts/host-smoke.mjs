import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { OpenCode } from "@opencode/client"
import { Controls } from "../dist/rpc.js"
import { allMessages, rewindConversation } from "../src/gui/helpers.ts"

const plugin = path.resolve(process.env.OPENCODE_TEST_PLUGIN || fileURLToPath(new URL("..", import.meta.url)))
const root = await mkdtemp(path.join(process.env.OPENCODE_TEST_ROOT || process.env.TEMP || os.tmpdir(), "request-controls-stock-"))
const workspace = path.join(root, "workspace")
await Promise.all([workspace, "config", "data", "state", "cache", "home"].map((item) => mkdir(path.isAbsolute(item) ? item : path.join(root, item), { recursive: true })))
const requests = []
let nativeAttempts = 0
const fixture = http.createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  requests.push(body)
  const serialized = JSON.stringify(body)
  if (body.messages?.some((message) => message.role === "user" && message.content === "trigger-native-retry") && ++nativeAttempts <= 2) {
    response.writeHead(503, { "content-type": "application/json", "retry-after": "0" })
    response.end(JSON.stringify({ error: { message: "temporary native retry", type: "server_error" } }))
    return
  }
  if (serialized.includes("trigger-child-recovery") && !serialized.includes("fixture-recovery-prompt")) {
    response.writeHead(400, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: { message: "fixture-retry-error", type: "invalid_request_error" } }))
    return
  }
  const text = serialized.includes("## Work State") && serialized.includes("## Next Move")
    ? "## Objective\nContinue the fixture conversation.\n\n## Work State\nThe latest output was completed.\n\n## Next Move\nRespond to the next user input."
    : `fixture reply ${requests.length}`
  response.writeHead(200, { "content-type": "text/event-stream" })
  const base = { id: `fixture-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "fixture" }
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`)
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`)
  response.end("data: [DONE]\n\n")
})
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve))
const fixturePort = fixture.address().port
const reserve = net.createServer()
await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve))
const port = reserve.address().port
await new Promise((resolve) => reserve.close(resolve))
const config = {
  $schema: "https://opencode.ai/config.json",
  model: "fixture/fixture",
  plugins: [...(process.env.OPENCODE_TEST_METRICS ? [path.join(process.env.OPENCODE_TEST_METRICS, "runtime")] : []), plugin],
  providers: {
    fixture: {
      name: "Local fixture", package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${fixturePort}/v1`, apiKey: "local-fixture" },
      models: { fixture: { name: "Fixture", body: { temperature: 0.73 }, limit: { context: 100000, output: 1024 }, capabilities: { tools: true, input: ["text"], output: ["text"] } } },
    },
  },
}
await writeFile(path.join(workspace, "opencode.json"), JSON.stringify(config, null, 2))
await writeFile(path.join(workspace, "example.txt"), "original\r\n")
const executable = process.env.OPENCODE_TEST_BIN || "C:\\Users\\Administrator\\AppData\\Local\\Programs\\ai.opencode.desktop\\resources\\opencode-cli.exe"
const password = "isolated-request-controls-test"
const env = { ...process.env, OPENCODE_SERVER_PASSWORD: password, HOME: path.join(root, "home"), USERPROFILE: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"), XDG_STATE_HOME: path.join(root, "state"), XDG_CACHE_HOME: path.join(root, "cache"), OPENCODE_CONFIG_DIR: path.join(root, "config", "opencode"), OPENCODE_DB: path.join(root, "data", "test.db") }
delete env.OPENCODE_PASSWORD
delete env.OPENCODE_CONFIG
delete env.OPENCODE_CONFIG_CONTENT
const child = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
let output = ""
child.stdout.on("data", (chunk) => { output += chunk })
child.stderr.on("data", (chunk) => { output += chunk })
const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } })
const location = { directory: workspace }
const rpc = client.rpc(Controls)
const options = { location }
async function until(read, accept, label) {
  const deadline = Date.now() + 60000
  let last
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Stock host exited: ${output}`)
    try { last = await read(); if (accept(last)) return last } catch (error) { last = error }
    await delay(100)
  }
  throw new Error(`${label}: ${JSON.stringify(last)}\n${output}`)
}
try {
  const info = await until(() => client.server.info(), Boolean, "server startup")
  assert.equal(info.version, "2.4.2")
  await until(() => client.plugin.list({ location }), (value) => {
    const failed = value.data.find((entry) => entry.source.type === "local" && entry.state.status === "failed")
    if (failed) throw new Error(JSON.stringify(failed))
    return value.data.some((entry) => entry.id === "request-controls" && entry.state.status === "active")
  }, "plugin activation")
  assert.deepEqual(await rpc.settings({}, options), { enabled: true, rules: [] })
  const session = await client.session.create({ title: "Plugin smoke", location, model: { providerID: "fixture", id: "fixture" } })
  await client.session.prompt({ sessionID: session.id, text: "First fixture input" })
  const first = await until(() => rpc.list({ sessionID: session.id }, options), (value) => value.captures.length >= 1, "first capture")
  const capture = await rpc.get({ sessionID: session.id, captureID: first.captures[0].id }, options)
  assert.equal(capture.status, "completed")
  assert.ok(capture.wire.length >= 1)
  assert.equal(capture.document.options.temperature, 0.73)
  assert.ok(JSON.stringify(capture.document.messages).includes("fixture reply"))
  await client.session.prompt({ sessionID: session.id, text: "Discard this later input" })
  await until(() => rpc.list({ sessionID: session.id }, options), (value) => value.captures.length >= 2, "second capture")
  await rpc.pause({ sessionID: session.id }, options)
  await writeFile(path.join(workspace, "example.txt"), "later change\n")
  await rpc.restoreFiles({ sessionID: session.id, captureID: capture.id }, options)
  assert.equal(await readFile(path.join(workspace, "example.txt"), "utf8"), "original\r\n")
  const history = await allMessages((page) => client.message.list({ sessionID: session.id, ...page }))
  const index = history.findIndex((message) => message.id === capture.assistantMessageID)
  assert.ok(index >= 0)
  await client.session.revert.stage({ sessionID: session.id, messageID: history[index + 1].id, files: false })
  await client.session.revert.commit({ sessionID: session.id })
  const document = { ...capture.document, system: [], tools: {}, options: {}, messages: capture.document.messages.filter((message) => !JSON.stringify(message).includes("First fixture input")) }
  await rpc.save({ sessionID: session.id, captureID: capture.id, document }, options)
  assert.equal((await rpc.list({ sessionID: session.id }, options)).state.paused, true)
  const after = await client.session.context({ sessionID: session.id })
  assert.ok(!JSON.stringify(after).includes("Discard this later input"))
  const beforeResume = requests.length
  await rpc.resume({ sessionID: session.id }, options)
  await until(() => requests.length, (value) => value > beforeResume, "resume request")
  const request = requests.at(-1)
  assert.ok(!request.messages.some((message) => message.role === "system"))
  assert.ok(!JSON.stringify(request).includes("Discard this later input"))
  assert.ok(!JSON.stringify(request).includes("First fixture input"))
  assert.ok(!JSON.stringify(request).includes("request-controls:wake"))
  assert.ok(!request.tools || request.tools.length === 0)
  assert.equal(request.temperature, undefined)
  await until(() => rpc.list({ sessionID: session.id }, options), (value) => value.captures.length >= 2 && !value.state.paused, "resume capture")
  await rpc.pause({ sessionID: session.id }, options)
  const forked = await client.session.fork({ sessionID: session.id, before: (await client.session.context({ sessionID: session.id }))[index + 1]?.id })
  await rpc.fork({ sessionID: session.id, captureID: capture.id, targetSessionID: forked.id }, options)
  assert.equal((await rpc.list({ sessionID: forked.id }, options)).state.paused, true)
  assert.equal(forked.location.directory, workspace)
  assert.deepEqual((await rpc.list({ sessionID: forked.id }, options)).state.baseline.document, document)
  const beforeFork = requests.length
  await rpc.resume({ sessionID: forked.id }, options)
  await until(() => requests.length, (value) => value > beforeFork, "fork request")
  const forkRequest = requests.at(-1)
  assert.ok(!JSON.stringify(forkRequest).includes("Discard this later input"))
  assert.ok(!forkRequest.messages.some((message) => message.role === "system"))
  assert.equal(forkRequest.temperature, undefined)
  await until(() => rpc.list({ sessionID: forked.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "fork completion")
  await client.session.prompt({ sessionID: forked.id, text: "before-compaction" })
  await until(() => rpc.list({ sessionID: forked.id }, options), (value) => value.captures.length >= 2, "pre-compaction completion")
  const beforeCompaction = requests.length
  await client.session.compact({ sessionID: forked.id })
  await until(() => client.session.context({ sessionID: forked.id }), (value) => value.some((message) => message.type === "compaction" && message.status === "completed"), "manual compaction")
  const compactionRequests = requests.slice(beforeCompaction)
  assert.ok(compactionRequests.length > 0)
  assert.ok(compactionRequests.every((request) => !JSON.stringify(request).includes("First fixture input")))
  await client.session.prompt({ sessionID: forked.id, text: "fresh-after-compaction" })
  await until(() => requests.at(-1), (value) => JSON.stringify(value).includes("fresh-after-compaction"), "input after compaction")
  assert.ok(!JSON.stringify(requests.at(-1)).includes("First fixture input"))
  const native = await client.session.create({ title: "Native retry", location, model: { providerID: "fixture", id: "fixture" } })
  await client.session.prompt({ sessionID: native.id, text: "trigger-native-retry" })
  const nativeList = await until(() => rpc.list({ sessionID: native.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "native retry completion")
  assert.equal(nativeList.captures.length, 1)
  const nativeCapture = await rpc.get({ sessionID: native.id, captureID: nativeList.captures[0].id }, options)
  assert.equal(nativeCapture.wire.length, 3)
  assert.equal((await client.session.context({ sessionID: native.id })).filter((message) => message.type === "user").length, 1)
  const configured = { enabled: true, rules: [{ id: "fixture", enabled: true, keyword: "fixture-retry-error", replacement: "display-only", autoContinue: { enabled: true, prompts: ["fixture-recovery-prompt"], maxAttempts: 2, retryPrevious: false } }] }
  await rpc.configure(configured, options)
  assert.deepEqual(await rpc.settings({}, options), configured)
  const parent = await client.session.create({ title: "Recovery parent", location, model: { providerID: "fixture", id: "fixture" } })
  const recovering = await client.session.create({ title: "Recovery child", parentID: parent.id, location, model: { providerID: "fixture", id: "fixture" } })
  await client.session.prompt({ sessionID: recovering.id, text: "trigger-child-recovery" })
  await until(() => client.session.context({ sessionID: recovering.id }), (value) => value.some((message) => message.type === "user" && message.text === "fixture-recovery-prompt"), "original-error automatic continuation")
  await until(() => rpc.list({ sessionID: recovering.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "child recovery success")
  const startParent = requests.length
  await client.session.synthetic({ sessionID: parent.id, text: `<background-result kind="subagent" sessionID="${recovering.id}" state="error">fixture-retry-error</background-result>`, metadata: { source: "subagent", childID: recovering.id, state: "error" } })
  await until(() => requests.slice(startParent), (value) => value.some((request) => !JSON.stringify(request).includes("trigger-child-recovery")), "filtered parent request")
  const parentRequest = requests.slice(startParent).find((request) => !JSON.stringify(request).includes("trigger-child-recovery"))
  assert.ok(!JSON.stringify(parentRequest).includes("fixture-retry-error"))
  assert.ok(!JSON.stringify(parentRequest).includes('state=\\"error\\"'))
  const legacy = await client.session.fork({ sessionID: session.id })
  const transcript = await allMessages((page) => client.message.list({ sessionID: legacy.id, ...page }))
  const oldReply = transcript.find((message) => message.type === "assistant")
  assert.ok(oldReply)
  assert.equal((await rpc.list({ sessionID: legacy.id }, options)).captures.length, 0)
  const rebuilt = await rpc.reconstruct({ sessionID: legacy.id, assistantMessageID: oldReply.id, history: transcript }, options)
  assert.equal(rebuilt.provenance, "history")
  assert.equal(rebuilt.filesAvailable, false)
  assert.deepEqual(rebuilt.wire, [])
  assert.equal(JSON.stringify(rebuilt.document).includes(oldReply.content[0].text), true)
  const filesBeforeRewind = await readFile(path.join(workspace, "example.txt"), "utf8")
  await rewindConversation({
    pause: () => rpc.pause({ sessionID: legacy.id }, options),
    messages: () => allMessages((page) => client.message.list({ sessionID: legacy.id, ...page })),
    stage: (messageID) => client.session.revert.stage({ sessionID: legacy.id, messageID, files: false }),
    commit: () => client.session.revert.commit({ sessionID: legacy.id }),
    rewind: (assistantMessageID) => rpc.rewind({ sessionID: legacy.id, assistantMessageID }, options),
  }, oldReply.id)
  assert.equal((await client.session.context({ sessionID: legacy.id })).at(-1).id, oldReply.id)
  assert.equal((await rpc.list({ sessionID: legacy.id }, options)).state.paused, true)
  assert.equal(await readFile(path.join(workspace, "example.txt"), "utf8"), filesBeforeRewind)
  const legacyDocument = { ...rebuilt.document, messages: [{ role: "user", content: [{ type: "text", text: "historical-edit-sentinel" }] }] }
  await rpc.save({ sessionID: legacy.id, captureID: rebuilt.id, document: legacyDocument, inherit: ["system", "tools", "options"] }, options)
  await rpc.resume({ sessionID: legacy.id }, options)
  await until(() => rpc.list({ sessionID: legacy.id }, options), (value) => value.captures.some((capture) => capture.id !== rebuilt.id), "historical edit resume")
  const legacyBody = requests.find((body) => JSON.stringify(body).includes("historical-edit-sentinel"))
  assert.ok(legacyBody)
  assert.equal(legacyBody.temperature, 0.73)
  assert.ok(legacyBody.tools.length > 0)
  assert.equal(legacyBody.messages.some((message) => message.role === "system"), true)
  assert.equal(JSON.stringify(legacyBody).includes("First fixture input"), false)
  const result = { hostVersion: info.version, plugin, sessionID: session.id, captures: (await rpc.list({ sessionID: session.id }, options)).captures.length, requests: requests.length, checks: ["stock plugin activation", "wire capture", "post-output context", "file restore", "canonical truncation", "save pauses", "resume", "deleted system/messages/tools/default options stay deleted", "fork request preserves edited baseline and shares workspace", "compaction preserves edits and accepts new input", "native retries grouped into one step", "settings persistence", "original-error retry before replacement", "child failure report removed from parent request", "historical request reconstruction", "history-only rewind keeps files", "historical edits preserve current configuration"], root }
  await writeFile(path.join(root, "result.json"), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
} finally {
  child.kill()
  fixture.closeAllConnections()
  await new Promise((resolve) => fixture.close(resolve))
  await writeFile(path.join(root, "host.log"), output)
}

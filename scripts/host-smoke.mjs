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
const retryCases = new Map()
let nativeAttempts = 0
const fixture = http.createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString())
  requests.push(body)
  const serialized = JSON.stringify(body)
  const retryCase = [...retryCases.values()].find((item) => body.messages?.some((message) => message.role === "user" && message.content === item.input))
  if (retryCase) {
    retryCase.times.push(Date.now())
    retryCase.bodies.push(body)
    if (retryCase.times.length <= retryCase.failures) {
      response.writeHead(retryCase.status ?? 503, { "content-type": "application/json", "retry-after": retryCase.retryAfter ?? "0" })
      response.end(JSON.stringify({ error: { message: "retry policy fixture failure", type: "server_error" } }))
      return
    }
  }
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
      models: { fixture: { name: "Fixture", body: { temperature: 0.73 }, limit: { context: 100000, output: 1024 }, capabilities: { tools: true, input: ["text", "image"], output: ["text"] } } },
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
  const userTexts = (messages) => messages.filter((message) => message.role === "user").map((message) =>
    typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join(""))
  const imageURL = `data:image/png;base64,${(await readFile(new URL("../docs/stock-settings.png", import.meta.url))).toString("base64")}`
  const mediaSession = await client.session.create({ title: "Media context boundary", location, model: { providerID: "fixture", id: "fixture" } })
  await client.session.prompt({ sessionID: mediaSession.id, text: "original-media-prompt",
    files: [{ uri: imageURL, name: "fixture.png" }], metadata: { source: "desktop-fixture" } })
  const mediaFirst = await until(() => rpc.list({ sessionID: mediaSession.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "first media capture")
  const mediaCapture = await rpc.get({ sessionID: mediaSession.id, captureID: mediaFirst.captures[0].id }, options)
  assert.ok(mediaCapture.document.messages.some((message) => message.content.some((part) => part.type === "media")))
  const mediaDocument = { ...mediaCapture.document, messages: mediaCapture.document.messages.map((message) => ({
    ...message, content: message.content.map((part) => part.type === "text" && part.text === "original-media-prompt"
      ? { ...part, text: "edited-media-prompt" } : part),
  })) }
  const assertMedia = (body, text) => {
    assert.ok(body && userTexts(body.messages).includes(text), "media edit must reach the provider")
    assert.ok(body.messages.some((message) => Array.isArray(message.content) && message.content.some((part) =>
      part.type === "image_url" && part.image_url.url === imageURL)), "image bytes must reach the provider unchanged")
    assert.equal(JSON.stringify(body).includes("desktop-fixture"), false, "stored provenance must not leak to the provider")
  }
  await rpc.save({ sessionID: mediaSession.id, captureID: mediaCapture.id, document: mediaDocument }, options)
  const mediaStart = requests.length
  await client.session.prompt({ sessionID: mediaSession.id, text: "continue-media-edit", metadata: { source: "desktop-fixture" } })
  await until(() => rpc.list({ sessionID: mediaSession.id }, options), (value) => value.captures.some((capture) => capture.id !== mediaCapture.id && capture.status === "completed"), "media save and continue")
  assertMedia(requests[mediaStart], "edited-media-prompt")
  const mediaTranscript = await allMessages((page) => client.message.list({ sessionID: mediaSession.id, ...page }))
  const mediaBoundary = mediaTranscript.find((message) => message.type === "user" && message.text === "continue-media-edit").id
  const mediaFork = await client.session.fork({ sessionID: mediaSession.id, before: mediaBoundary })
  await rpc.fork({ sessionID: mediaSession.id, captureID: mediaCapture.id, targetSessionID: mediaFork.id }, options)
  const mediaForkStart = requests.length
  await rpc.resume({ sessionID: mediaFork.id }, options)
  await until(() => rpc.list({ sessionID: mediaFork.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "media fork and resume")
  assertMedia(requests[mediaForkStart], "edited-media-prompt")
  await client.session.compact({ sessionID: mediaFork.id })
  await until(() => client.session.context({ sessionID: mediaFork.id }), (value) => value.some((message) =>
    message.type === "compaction" && message.status === "completed"), "edited image compaction")
  const mediaCompactedStart = requests.length
  await client.session.prompt({ sessionID: mediaFork.id, text: "fresh-after-image-compaction", metadata: { source: "desktop-fixture" } })
  await until(() => requests.slice(mediaCompactedStart), (value) => value.some((body) => userTexts(body.messages).includes("fresh-after-image-compaction")), "new input after edited image compaction")
  assert.ok(JSON.stringify(requests.at(-1)).includes("The latest output was completed."), "image compaction must adopt the summary")
  assert.equal(JSON.stringify(requests.at(-1)).includes(imageURL), false, "image bytes from before compaction must not return")
  const mediaHistory = await client.session.fork({ sessionID: mediaSession.id, before: mediaBoundary })
  const mediaForkTranscript = await allMessages((page) => client.message.list({ sessionID: mediaHistory.id, ...page }))
  const mediaReply = mediaForkTranscript.find((message) => message.type === "assistant")
  const rebuiltMedia = await rpc.reconstruct({ sessionID: mediaHistory.id, assistantMessageID: mediaReply.id, history: mediaForkTranscript }, options)
  assert.equal(rebuiltMedia.provenance, "history")
  await rpc.save({ sessionID: mediaHistory.id, captureID: rebuiltMedia.id, document: rebuiltMedia.document,
    inherit: ["system", "tools", "options"] }, options)
  const mediaHistoryStart = requests.length
  await client.session.prompt({ sessionID: mediaHistory.id, text: "continue-reconstructed-media" })
  await until(() => rpc.list({ sessionID: mediaHistory.id }, options), (value) => value.captures.some((capture) => capture.id !== rebuiltMedia.id && capture.status === "completed"), "reconstructed media save and continue")
  assertMedia(requests[mediaHistoryStart], "original-media-prompt")
  const mediaChecks = ["image bytes preserved after context edit and new prompt", "image context survives fork and resume", "image compaction uses the summary and excludes prior attachments", "historical image context survives reconstruction and continue"]
  const greeting = await client.session.create({ title: "Greeting edit then new prompt", location, model: { providerID: "fixture", id: "fixture" } })
  await client.session.prompt({ sessionID: greeting.id, text: "你好" })
  const greetingFirst = await until(() => rpc.list({ sessionID: greeting.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "greeting completion")
  assert.equal(greetingFirst.captures.length, 1)
  const greetingCapture = await rpc.get({ sessionID: greeting.id, captureID: greetingFirst.captures[0].id, includeWire: true }, options)
  assert.deepEqual(userTexts(greetingCapture.document.messages), ["你好"])
  const greetingDocument = {
    ...greetingCapture.document,
    messages: greetingCapture.document.messages.map((message) => message.role !== "user" ? message : {
      ...message,
      content: message.content.map((part) => part.type === "text" && part.text === "你好" ? { ...part, text: "你好呀" } : part),
    }),
  }
  assert.deepEqual(userTexts(greetingDocument.messages), ["你好呀"])
  const beforeGreetingSave = requests.length
  await rpc.save({ sessionID: greeting.id, captureID: greetingCapture.id, document: greetingDocument }, options)
  assert.equal((await rpc.list({ sessionID: greeting.id }, options)).state.paused, true)
  await delay(500)
  assert.equal(requests.length, beforeGreetingSave, "saving the greeting must not dispatch a request")
  const greetingSaved = await rpc.list({ sessionID: greeting.id }, options)
  assert.equal(greetingSaved.state.paused, true)
  assert.deepEqual(greetingSaved.captures, greetingFirst.captures)
  const greetingQuestion = "我上一条消息是什么"
  // Submit through the stock prompt API while Save has left the session paused; do not resume first.
  await client.session.prompt({ sessionID: greeting.id, text: greetingQuestion })
  const greetingNext = await until(() => rpc.list({ sessionID: greeting.id }, options), (value) => !value.state.paused && value.captures.some((capture) => capture.id !== greetingCapture.id && capture.status === "completed"), "new prompt after greeting edit")
  assert.equal(greetingNext.captures.length, 2)
  assert.deepEqual(greetingNext.state.wakeIDs, [])
  const greetingNextCapture = await rpc.get({ sessionID: greeting.id, captureID: greetingNext.captures.find((capture) => capture.id !== greetingCapture.id).id, includeWire: true }, options)
  assert.equal(greetingNextCapture.status, "completed")
  assert.equal(greetingNextCapture.wire.length, 1)
  const greetingBody = JSON.parse(greetingNextCapture.wire[0].body)
  assert.deepEqual(userTexts(greetingBody.messages), ["你好呀", greetingQuestion], "wire must contain the edited greeting and new question exactly once, without the original greeting")
  assert.deepEqual(userTexts(greetingNextCapture.document.messages), ["你好呀", greetingQuestion])
  assert.deepEqual(requests.slice(beforeGreetingSave), [greetingBody], "one new user prompt must dispatch exactly one provider request")
  const greetingHistory = await allMessages((page) => client.message.list({ sessionID: greeting.id, ...page }))
  assert.deepEqual(greetingHistory.filter((message) => message.type === "user").map((message) => message.text), ["你好", greetingQuestion])
  assert.equal(greetingHistory.some((message) => message.id.startsWith("msg_request-controls-wake-") ||
    (message.metadata?.source === "request-controls" && (message.metadata.kind === "wake" || message.metadata.wake === true))), false, "normal prompt admission must not persist a synthetic wake")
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
  const beforeValidation = await rpc.list({ sessionID: session.id }, options)
  const historyBeforeValidation = await allMessages((page) => client.message.list({ sessionID: session.id, ...page }))
  const invalid = { ...capture.document, messages: [{ role: "assistant", content: [{ type: "tool-call", id: "invalid", input: {} }] }] }
  await assert.rejects(rpc.validate({ sessionID: session.id, captureID: capture.id, document: invalid }, options))
  assert.deepEqual(await rpc.validate({ sessionID: session.id, captureID: capture.id, document: capture.document }, options), { valid: true })
  assert.deepEqual(await rpc.list({ sessionID: session.id }, options), beforeValidation)
  assert.deepEqual(await allMessages((page) => client.message.list({ sessionID: session.id, ...page })), historyBeforeValidation)
  assert.equal(await readFile(path.join(workspace, "example.txt"), "utf8"), "original\r\n")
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
  await client.session.prompt({ sessionID: forked.id, text: "follow-up-after-fork" })
  await until(() => requests.length, (value) => value > beforeFork, "fork request")
  const forkRequest = requests.at(-1)
  const forkInputs = userTexts(forkRequest.messages)
  assert.equal(forkInputs.length, 2)
  assert.match(forkInputs[0], /^<fork-notice>\n[\s\S]*\n<\/fork-notice>$/)
  assert.deepEqual(forkInputs.slice(1), ["follow-up-after-fork"])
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
  assert.ok(JSON.stringify(requests.at(-1)).includes("The latest output was completed."), "post-compaction requests must use the host summary")
  const native = await client.session.create({ title: "Native retry", location, model: { providerID: "fixture", id: "fixture" } })
  await client.session.prompt({ sessionID: native.id, text: "trigger-native-retry" })
  const nativeList = await until(() => rpc.list({ sessionID: native.id }, options), (value) => value.captures.some((capture) => capture.status === "completed"), "native retry completion")
  assert.equal(nativeList.captures.length, 1)
  const nativeCapture = await rpc.get({ sessionID: native.id, captureID: nativeList.captures[0].id }, options)
  assert.equal(nativeCapture.wire.length, 3)
  assert.equal((await client.session.context({ sessionID: native.id })).filter((message) => message.type === "user").length, 1)
  async function retryScenario(name, policy, failures, extra = {}) {
    await rpc.configure({ enabled: true, rules: [], nativeRetry: policy }, options)
    const scenario = { input: `retry-policy:${name}`, failures, times: [], bodies: [], ...extra }
    retryCases.set(name, scenario)
    const session = await client.session.create({ title: `Retry policy ${name}`, location, model: { providerID: "fixture", id: "fixture" } })
    scenario.sessionID = session.id
    await client.session.prompt({ sessionID: session.id, text: scenario.input })
    return scenario
  }
  const completedRetry = (scenario) => until(() => rpc.list({ sessionID: scenario.sessionID }, options),
    (value) => value.captures.some((capture) => capture.status === "completed"), `retry policy ${scenario.input} completion`)
  async function failedRetry(scenario, count) {
    await until(() => client.session.active(), (value) => scenario.times.length === count && !value[scenario.sessionID], `retry policy ${scenario.input} stopped after ${count}`)
    await delay(350)
    assert.equal(scenario.times.length, count)
  }
  const immediate = await retryScenario("immediate", { mode: "immediate" }, 2, { retryAfter: "60" })
  await completedRetry(immediate)
  assert.equal(immediate.times.length, 3)
  assert.ok(immediate.times.at(-1) - immediate.times[0] < 5000, "immediate retry must override a 60-second Retry-After")
  const fixed = await retryScenario("fixed", { mode: "fixed", delayMs: 180, maxAttempts: 3 }, 2)
  await completedRetry(fixed)
  assert.equal(fixed.times.length, 3)
  assert.ok(fixed.times[1] - fixed.times[0] >= 150)
  assert.ok(fixed.times[2] - fixed.times[1] >= 150)
  const exponential = await retryScenario("exponential", { mode: "exponential", delayMs: 120, maxAttempts: 4 }, 3)
  await completedRetry(exponential)
  assert.equal(exponential.times.length, 4)
  for (const [index, minimum] of [90, 210, 440].entries()) assert.ok(exponential.times[index + 1] - exponential.times[index] >= minimum)
  const disabled = await retryScenario("disabled", { mode: "disabled" }, 100)
  await failedRetry(disabled, 1)
  const limited = await retryScenario("finite", { mode: "immediate", maxAttempts: 3 }, 100)
  await failedRetry(limited, 3)
  const bridge = await retryScenario("beyond-host-cap", { mode: "immediate" }, 11)
  const bridgeList = await until(() => rpc.list({ sessionID: bridge.sessionID }, options),
    (value) => value.captures.some((capture) => capture.status === "failed") && value.captures.some((capture) => capture.status === "completed"),
    `retry policy ${bridge.input} continuation completion`)
  assert.equal(bridge.times.length, 12)
  assert.ok(bridgeList.captures.length >= 2, "unlimited retry must continue through multiple executions beyond the host's 11-attempt per-execution cap")
  for (const body of bridge.bodies) assert.deepEqual(userTexts(body.messages), [bridge.input], "retry must replay the same input without synthetic text or failed output")
  const bridgeHistory = await allMessages((page) => client.message.list({ sessionID: bridge.sessionID, ...page }))
  assert.deepEqual(bridgeHistory.filter((message) => message.type === "user" && message.metadata?.source !== "request-controls").map((message) => message.text), [bridge.input])
  assert.equal(bridgeHistory.filter((message) => message.metadata?.source === "request-controls" && message.metadata?.nativeRetry === true).length, 1)
  const bridgeLimit = await retryScenario("finite-beyond-host-cap", { mode: "immediate", maxAttempts: 15 }, 100)
  await failedRetry(bridgeLimit, 15)
  const terminal = await retryScenario("terminal-400", { mode: "immediate" }, 100, { status: 400 })
  await failedRetry(terminal, 1)
  const stopped = await retryScenario("manual-stop", { mode: "immediate" }, Infinity)
  await until(() => stopped.times.length, (value) => value >= 6, "retry loop before Stop")
  await client.session.interrupt({ sessionID: stopped.sessionID, resume: false })
  const stoppedCount = stopped.times.length
  await delay(500)
  assert.equal(stopped.times.length, stoppedCount, "Stop must cancel unlimited retry")
  const paused = await retryScenario("manual-pause", { mode: "immediate" }, Infinity)
  await until(() => paused.times.length, (value) => value >= 6, "retry loop before Pause")
  await rpc.pause({ sessionID: paused.sessionID }, options)
  const pausedCount = paused.times.length
  await delay(500)
  assert.equal(paused.times.length, pausedCount, "Pause must cancel unlimited retry")
  assert.equal((await rpc.list({ sessionID: paused.sessionID }, options)).state.paused, true)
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
  await client.session.prompt({ sessionID: legacy.id, text: "follow-up-after-history-rewind" })
  await until(() => rpc.list({ sessionID: legacy.id }, options), (value) => !value.state.paused && value.captures.some((capture) => capture.id !== rebuilt.id && capture.status === "completed"), "new prompt after historical rewind and edit")
  const legacyBody = requests.find((body) => JSON.stringify(body).includes("historical-edit-sentinel"))
  assert.ok(legacyBody)
  assert.deepEqual(userTexts(legacyBody.messages), ["historical-edit-sentinel", "follow-up-after-history-rewind"])
  assert.equal(legacyBody.temperature, 0.73)
  assert.ok(legacyBody.tools.length > 0)
  assert.equal(legacyBody.messages.some((message) => message.role === "system"), true)
  assert.equal(JSON.stringify(legacyBody).includes("First fixture input"), false)
  const result = { hostVersion: info.version, plugin, sessionID: session.id, captures: (await rpc.list({ sessionID: session.id }, options)).captures.length, requests: requests.length, checks: ["stock plugin activation", "greeting edit save stays paused without dispatch", "normal prompt after save completes with edited greeting and new question exactly once", "normal prompt admission persists no synthetic wake", "wire capture", "post-output context", "read-only document validation before file/history changes", "file restore", "canonical truncation", "save pauses", "resume", "deleted system/messages/tools/default options stay deleted", "normal prompt after fork preserves edited baseline and shares workspace", "compaction preserves edits and accepts new input", "native retries grouped into one step", "immediate retry overrides Retry-After", "fixed retry interval", "exponential retry intervals", "disabled retry sends once", "finite retry counts initial request", "unlimited retry succeeds beyond native execution cap without changing user input", "finite retry limit spans native execution caps", "terminal provider error is not promoted to retryable", "Stop cancels unlimited retry", "Pause cancels unlimited retry", "settings persistence", "original-error retry before replacement", "child failure report removed from parent request", "historical request reconstruction", "history-only rewind keeps files", "normal prompt after historical rewind and edit preserves current configuration"], retryPolicies: [...retryCases].map(([name, scenario]) => ({ name, requests: scenario.times.length, intervalsMs: scenario.times.slice(1).map((at, index) => at - scenario.times[index]) })), root }
  result.checks.push(...mediaChecks)
  await writeFile(path.join(root, "result.json"), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
} finally {
  child.kill()
  fixture.closeAllConnections()
  await new Promise((resolve) => fixture.close(resolve))
  await writeFile(path.join(root, "host.log"), output)
}

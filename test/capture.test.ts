import { describe, expect, test } from "bun:test"
import { Media, Message, ToolResultPart } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionHttpRequest, SessionPrompt, SessionWebSocketSend } from "@opencode/plugin/promise/session"
import type { SessionMessageInfo } from "@opencode/client"
import { installCapture, type CaptureOptions, type StepEvent } from "../src/capture"
import { assistantMessages, documentFromContext } from "../src/context"
import { Json } from "../src/schema"
import { reconstructCapture } from "../src/history"
import { Controls, HISTORY_REQUIRED } from "../src/rpc"

const sessionID = "ses_test"
const model = { providerID: "test", id: "model" }
const user: SessionMessageInfo = { id: "msg_user", type: "user", text: "hello", time: { created: 1 } }
const assistant = (id = "msg_assistant", text = "answer"): Extract<SessionMessageInfo, { type: "assistant" }> => ({
  id, type: "assistant", agent: "build", model, content: [{ type: "text", text }],
  time: { created: 2, completed: 3 }, finish: "stop",
})
const event = (type: StepEvent["type"], id = "msg_assistant"): StepEvent => ({
  type, id: `evt_${type}`, created: 3, durable: { aggregateID: sessionID, seq: 1, version: 1 },
  data: { sessionID, assistantMessageID: id, agent: "build", model, started: 2,
    finish: "stop", cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    error: { type: "provider", message: "raw failure" } },
} as StepEvent)
const context = (messages: SessionContext["messages"] = [Message.make({ id: user.id, role: "user", content: "hello" })]): SessionContext => ({
  sessionID, agent: "build", model, system: [{ type: "text", text: "system" }], messages,
  tools: {}, options: { maxTokens: 100 },
} as SessionContext)

async function harness(options: CaptureOptions = {}) {
  let records = [user]
  const data = new Map<string, Json>()
  const reads: string[] = []
  const scans: string[] = []
  const mutations: string[] = []
  const sessionReads: string[] = []
  const contextReads: string[] = []
  const notifications: unknown[] = []
  const wakes: unknown[] = []
  const interrupts: unknown[] = []
  const failures: unknown[] = []
  const hooks: string[] = []
  let rpcHandlers: Record<string, (input: any) => Promise<any>>
  const storage: Plugin.Context["storage"] = {
    get: async (key) => { reads.push(key); return structuredClone(data.get(key)) },
    set: async (key, value) => { mutations.push(`set:${key}`); data.set(key, Json.parse(value)) },
    remove: async (key) => { mutations.push(`remove:${key}`); data.delete(key) },
    scan: async ({ prefix, after, limit = 100 }) => {
      scans.push(prefix)
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (!after || key > after)).sort()
      const selected = keys.slice(0, limit)
      return { entries: selected.map((key) => ({ key, value: structuredClone(data.get(key)!) })),
        ...(keys.length > limit ? { next: selected.at(-1) } : {}) }
    },
  }
  const dispose = async () => {}
  const ctx = {
    storage,
    session: {
      get: async ({ sessionID }: { sessionID: string }) => { sessionReads.push(sessionID); return { id: sessionID } },
      context: async ({ sessionID }: { sessionID: string }) => { contextReads.push(sessionID); return structuredClone(records) },
      hook: async (name: string) => { hooks.push(name); return { dispose } },
      interrupt: async (input: unknown) => { interrupts.push(input) },
      synthetic: async (input: unknown) => { wakes.push(input) },
    },
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener("abort", () => resolve(), { once: true })
      })
    })() },
    rpc: { register: async (_contract: unknown, handlers: Record<string, (input: any, context: any) => Promise<any>>) => {
      const failure = Symbol("rpcFailure")
      const context = {
        signal: new AbortController().signal,
        error: (type: string, message: string, data: unknown) => ({ [failure]: true, type, message, data }),
      }
      rpcHandlers = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name, async (input: any) => {
        const result = await handler(input, context)
        if (result?.[failure]) throw Object.assign(new Error(result.message), { type: result.type, data: result.data })
        return result
      }]))
      return { dispose, events: { emit: async (type: string, data: unknown) => { notifications.push({ type, data }) } } }
    } },
  } as unknown as Plugin.Context
  const control = await installCapture(ctx, { onError: (error) => failures.push(error), ...options })
  const http = (body: string, kind: SessionHttpRequest["kind"] = "primary"): SessionHttpRequest => ({
    sessionID, agent: "build", model, kind,
    request: new Request("https://provider.invalid/request", { method: "POST", body, headers: { Authorization: "secret" } }),
  } as SessionHttpRequest)
  return { control, rpc: rpcHandlers!, records: (next: SessionMessageInfo[]) => { records = next }, http, data, reads, scans, mutations, sessionReads, contextReads, notifications, wakes, interrupts, failures, hooks }
}

describe("historical request controls", () => {
  test("validate rejects malformed documents and accepts edits without mutating state or interrupting", async () => {
    const snapshots: string[] = []
    const h = await harness({ snapshots: {
      capture: async () => { snapshots.push("capture"); return "tree" },
      restore: async (tree) => { snapshots.push(`restore:${tree}`) },
    } })
    try {
      const capture = reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")])
      capture.wire = [{ transport: "http", at: 1, body: "original wire evidence" }]
      capture.beforeTree = "before"
      capture.afterTree = "after"
      capture.filesAvailable = true
      await h.control.store.put(capture, capture.document)
      await h.control.store.put(reconstructCapture(sessionID, "msg_later", [user, assistant("msg_old"), assistant("msg_later")]))
      await h.control.update(sessionID, (state) => {
        state.paused = false
        state.attempts = 3
        state.suppressReports = ["msg_suppressed"]
        state.wakeIDs = ["msg_wake"]
        state.baseline = {
          captureID: capture.id, document: capture.document, originalMessageIDs: capture.originalMessageIDs,
          inherit: ["system", "tools", "options"],
          cursor: { document: capture.document, originalMessageIDs: [...capture.originalMessageIDs, "msg_cursor"] },
        }
      })
      const before = structuredClone(h.data)
      h.reads.length = 0
      h.mutations.length = 0
      const document = { ...capture.document,
        system: [{ type: "text", text: "edited system" }],
        messages: [{ role: "user", content: [{ type: "text", text: "edited prompt" }] }],
        tools: { edited: { description: "edited tool", input: { type: "object" } } },
        options: { edited_native_option: true },
      }
      const invalid = [
        { ...document, messages: [{ role: "user", content: "not an array" }] },
        { ...document, system: ["not a SystemPart"] },
        { ...document, tools: { edited: { description: 4, input: {} } } },
      ]
      for (const malformed of invalid) {
        const input = Controls.methods.validate.input.parse({ sessionID, captureID: capture.id, document: malformed })
        await expect(h.rpc.validate(input)).rejects.toThrow()
        expect(h.data).toEqual(before)
        expect(h.mutations).toEqual([])
        expect(h.interrupts).toEqual([])
      }
      const input = Controls.methods.validate.input.parse({ sessionID, captureID: capture.id, document })
      const original = structuredClone(input)
      expect(await h.rpc.validate(input)).toEqual({ valid: true })
      expect(input).toEqual(original)
      expect(h.data).toEqual(before)
      expect(h.mutations).toEqual([])
      expect(h.sessionReads).toEqual(Array(invalid.length + 1).fill(sessionID))
      expect(h.reads).toEqual(Array(invalid.length + 1).fill("request-controls/captures/ses_test/msg_old"))
      expect(h.scans).toEqual([])
      expect(h.contextReads).toEqual([])
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])
      expect(h.notifications).toEqual([])
      expect(snapshots).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("validate requires an existing capture without creating state or a summary index", async () => {
    const h = await harness()
    try {
      const document = documentFromContext(context())
      await expect(h.rpc.validate({ sessionID, captureID: "msg_missing", document }))
        .rejects.toThrow("Request capture not found in this session")
      expect(h.sessionReads).toEqual([sessionID])
      expect(h.reads).toEqual(["request-controls/captures/ses_test/msg_missing"])
      expect(h.data.size).toBe(0)
      expect(h.mutations).toEqual([])
      expect(h.scans).toEqual([])
      expect(h.contextReads).toEqual([])
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])
      expect(h.notifications).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("list can omit both baseline documents while default and explicit full reads preserve them", async () => {
    const h = await harness()
    try {
      const capture = reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")])
      await h.control.store.put(capture)
      await h.control.update(sessionID, (state) => {
        state.paused = true
        state.attempts = 3
        state.baseline = {
          captureID: capture.id, document: capture.document, originalMessageIDs: capture.originalMessageIDs,
          cursor: { document: capture.document, originalMessageIDs: [...capture.originalMessageIDs, "msg_cursor"] },
        }
      })
      const full = await h.rpc.list({ sessionID })
      const before = structuredClone(h.data)
      const light = await h.rpc.list({ sessionID, includeBaseline: false })
      const { baseline, ...summary } = full.state
      expect(baseline.document).toEqual(capture.document)
      expect(baseline.cursor.document).toEqual(capture.document)
      expect(light).toEqual({ captures: full.captures, state: summary })
      expect(Object.hasOwn(light.state, "baseline")).toBe(false)
      expect(Controls.methods.list.output.parse(light)).toEqual(light)
      expect(h.data).toEqual(before)
      expect(await h.rpc.list({ sessionID })).toEqual(full)
      expect(await h.rpc.list({ sessionID, includeBaseline: true })).toEqual(full)
      expect((await h.control.state(sessionID)).baseline).toEqual(baseline)
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("reconstruct directly reuses a saved capture without scanning unrelated payloads or rebuilding history", async () => {
    const h = await harness()
    try {
      const capture = reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")])
      capture.wire = [{ transport: "http", at: 1, body: "original wire evidence" }]
      await h.control.store.put(capture)
      h.data.set("request-controls/captures/ses_test/msg_unrelated", { invalid: "must not be read" })
      h.reads.length = 0
      const existing = await h.rpc.reconstruct({ sessionID, assistantMessageID: capture.id })
      expect(existing).toEqual({ ...capture, wire: [] })
      expect(h.reads).toEqual(["request-controls/captures/ses_test/msg_old"])
      expect(h.scans).toEqual([])
      expect(h.contextReads).toEqual([])
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])
      expect(await h.control.store.get(sessionID, capture.id)).toEqual(capture)
    } finally { await h.control.dispose() }
  })

  test("reconstruct uses server context without a client transcript and persists only the selected prefix", async () => {
    const h = await harness()
    try {
      const records = [user, assistant("msg_old"), { ...user, id: "msg_future", text: "future input" }, assistant("msg_later")]
      h.records(records)
      const capture = await h.rpc.reconstruct({ sessionID, assistantMessageID: "msg_old" })
      expect(capture).toEqual(reconstructCapture(sessionID, "msg_old", records.slice(0, 2)))
      expect(await h.control.store.get(sessionID, capture.id)).toEqual(capture)
      expect(h.contextReads).toEqual([sessionID])
      expect(h.scans).toEqual([])
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("reconstruct requests historical pagination before compaction without writing, then accepts the supplied prefix", async () => {
    const h = await harness()
    try {
      const checkpoint: SessionMessageInfo = {
        id: "msg_checkpoint", type: "compaction", status: "completed", reason: "manual",
        summary: "later summary", time: { created: 4 },
      }
      h.records([checkpoint, { ...user, id: "msg_new_user" }, assistant("msg_new_assistant")])
      const input = { sessionID, assistantMessageID: "msg_old" }
      await expect(h.rpc.reconstruct(input)).rejects.toMatchObject({ type: HISTORY_REQUIRED, message: HISTORY_REQUIRED, data: {} })
      expect(h.data.size).toBe(0)
      expect(h.contextReads).toEqual([sessionID])
      expect(h.reads).toEqual(["request-controls/captures/ses_test/msg_old"])
      expect(h.scans).toEqual([])
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])

      const prefix = [user, assistant("msg_old")]
      const capture = await h.rpc.reconstruct({ ...input, history: prefix })
      expect(capture).toEqual(reconstructCapture(sessionID, "msg_old", prefix))
      expect(JSON.stringify(capture.document)).not.toContain("later summary")
      expect(h.contextReads).toEqual([sessionID])
      expect(await h.control.store.get(sessionID, capture.id)).toEqual(capture)
    } finally { await h.control.dispose() }
  })

  test("a same-ID non-assistant in server context still requires historical pagination", async () => {
    const h = await harness()
    try {
      h.records([{ ...user, id: "msg_old" }])
      await expect(h.rpc.reconstruct({ sessionID, assistantMessageID: "msg_old" })).rejects.toThrow(HISTORY_REQUIRED)
      expect(h.data.size).toBe(0)
      expect(h.scans).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("an explicitly supplied missing prefix is rejected without retrying server context or persisting a capture", async () => {
    const h = await harness()
    try {
      h.records([user, assistant("msg_old")])
      await expect(h.rpc.reconstruct({ sessionID, assistantMessageID: "msg_old", history: [] }))
        .rejects.toThrow("The selected assistant is no longer in the conversation")
      expect(h.contextReads).toEqual([])
      expect(h.data.size).toBe(0)
      expect(h.scans).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("get supports a wire-free editor view and preserves full evidence for default or explicit wire reads", async () => {
    const h = await harness()
    try {
      const capture = reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")])
      capture.wire = [{ transport: "http", at: 1, body: "exact request body" },
        { transport: "websocket", at: 2, body: "exact frame" }]
      await h.control.store.put(capture)
      const input = { sessionID, captureID: capture.id }
      const editor = await h.rpc.get({ ...input, includeWire: false })
      expect(editor).toEqual({ ...capture, wire: [] })
      expect(Controls.methods.get.output.parse(editor)).toEqual(editor)
      expect(await h.rpc.get(input)).toEqual(capture)
      expect(await h.rpc.get({ ...input, includeWire: true })).toEqual(capture)
      expect(h.interrupts).toEqual([])
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("rewind removes a later overlay and captures while keeping the selected reply paused", async () => {
    const h = await harness()
    try {
      await h.control.store.put(reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")]))
      await h.control.store.put(reconstructCapture(sessionID, "msg_later", [user, assistant("msg_old"), assistant("msg_later")]))
      h.records([user, assistant("msg_old"), assistant("msg_later")])
      await h.control.save(sessionID, "msg_later", { version: 1, system: [], messages: [], tools: {}, options: {} })
      h.records([user, assistant("msg_old")])
      await h.rpc.rewind({ sessionID, assistantMessageID: "msg_old" })
      expect((await h.control.state(sessionID)).paused).toBe(true)
      expect((await h.control.state(sessionID)).baseline).toBeUndefined()
      expect((await h.control.store.all(sessionID)).map((value) => value.id)).toEqual(["msg_old"])
    } finally { await h.control.dispose() }
  })

  test("rewind refuses to clear an overlay before the native cutoff is committed", async () => {
    const h = await harness()
    try {
      const capture = reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")])
      await h.control.store.put(capture)
      await h.control.save(sessionID, capture.id, capture.document)
      h.records([user, assistant("msg_old"), assistant("msg_later")])
      await expect(h.rpc.rewind({ sessionID, assistantMessageID: "msg_old" })).rejects.toThrow("cutoff")
      expect((await h.control.state(sessionID)).baseline).toBeDefined()
    } finally { await h.control.dispose() }
  })

  test("reconstruction persists a draft without sending or pausing, then explicit save retains inherited configuration", async () => {
    const h = await harness()
    try {
      const capture = await h.rpc.reconstruct({ sessionID, assistantMessageID: "msg_old", history: [user, assistant("msg_old")] })
      expect(capture.provenance).toBe("history")
      expect(h.interrupts).toHaveLength(0)
      expect(h.wakes).toHaveLength(0)
      const document = { ...capture.document, messages: [{ role: "user", content: [{ type: "text", text: "edited old text" }] }] }
      h.records([user, assistant("msg_old")])
      await h.rpc.save({ sessionID, captureID: capture.id, document, inherit: ["system", "tools", "options"] })
      await h.control.update(sessionID, (state) => { state.paused = false })
      const next = context()
      next.tools = { original: { description: "retained", input: { type: "object" } } }
      await h.control.onContext(next)
      expect(next.system).toEqual([{ type: "text", text: "system" }])
      expect(next.tools.original.description).toBe("retained")
      expect(next.options).toEqual({ maxTokens: 100 })
      expect(next.messages[0].content).toEqual([{ type: "text", text: "edited old text" }])
    } finally { await h.control.dispose() }
  })
})

test("validate RPC requires a document and returns only a literal true acknowledgement", () => {
  const input = { sessionID, captureID: "msg_old", document: documentFromContext(context()) }
  expect(Controls.methods.validate.input.parse(input)).toEqual(input)
  expect(() => Controls.methods.validate.input.parse({ sessionID, captureID: "msg_old" })).toThrow()
  expect(() => Controls.methods.validate.input.parse({ ...input, extra: true })).toThrow()
  expect(() => Controls.methods.validate.input.parse({ ...input, document: { ...input.document, extra: true } })).toThrow()
  expect(Controls.methods.validate.output.parse({ valid: true })).toEqual({ valid: true })
  expect(() => Controls.methods.validate.output.parse({ valid: false })).toThrow()
  expect(() => Controls.methods.validate.output.parse({ valid: true, document: input.document })).toThrow()
})

test("includeWire is optional and boolean only on the get RPC input", () => {
  const input = { sessionID, captureID: "msg_old" }
  expect(Controls.methods.get.input.parse(input)).toEqual(input)
  for (const includeWire of [true, false])
    expect(Controls.methods.get.input.parse({ ...input, includeWire })).toEqual({ ...input, includeWire })
  for (const includeWire of [null, "false", 0])
    expect(() => Controls.methods.get.input.parse({ ...input, includeWire })).toThrow()
  expect(() => Controls.methods.get.input.parse({ ...input, extra: true })).toThrow()
  expect(() => Controls.methods.restoreFiles.input.parse({ ...input, includeWire: false })).toThrow()
})

test("includeBaseline is optional and boolean only on the list RPC input", () => {
  const input = { sessionID }
  expect(Controls.methods.list.input.parse(input)).toEqual(input)
  for (const includeBaseline of [true, false])
    expect(Controls.methods.list.input.parse({ ...input, includeBaseline })).toEqual({ ...input, includeBaseline })
  for (const includeBaseline of [null, "false", 0])
    expect(() => Controls.methods.list.input.parse({ ...input, includeBaseline })).toThrow()
  expect(() => Controls.methods.list.input.parse({ ...input, extra: true })).toThrow()
  expect(() => Controls.methods.pause.input.parse({ ...input, includeBaseline: false })).toThrow()
})

test("reconstruct retains its optional transcript and declares the history-required RPC error", () => {
  const input = { sessionID, assistantMessageID: "msg_old" }
  expect(Controls.methods.reconstruct.input.parse(input)).toEqual(input)
  expect(Controls.methods.reconstruct.input.parse({ ...input, history: [] })).toEqual({ ...input, history: [] })
  expect(() => Controls.methods.reconstruct.input.parse({ ...input, history: null })).toThrow()
  expect(Controls.methods.reconstruct.errors[HISTORY_REQUIRED].parse({})).toEqual({})
})

describe("prospective capture lifecycle", () => {
  test("buffers exact bodies before Started, preserves retries, and excludes auxiliary calls", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      await h.control.onHttp(h.http('{ "attempt": 1 }'))
      await h.control.onHttp(h.http("title", "title"))
      await h.control.onHttp(h.http("compaction", "compaction"))
      await h.control.onHttp(h.http("generate", "generate"))
      h.records([user, { ...assistant(), time: { created: 2 }, content: [] }])
      await h.control.onContext(context()) // physical retry with an existing pending assistant
      await h.control.onHttp(h.http('{ "attempt": 2 }'))
      await h.control.handleEvent(event("session.step.started"))
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      const captures = await h.control.store.all(sessionID)
      expect(captures).toHaveLength(1)
      expect(captures[0].wire.map((wire) => wire.body)).toEqual(['{ "attempt": 1 }', '{ "attempt": 2 }'])
      expect(captures[0].originalMessageIDs).toEqual(["msg_user", "msg_assistant"])
      expect(JSON.stringify(captures)).not.toContain("Authorization")
      expect(JSON.stringify(captures)).not.toContain("secret")
      expect(JSON.stringify(captures[0].document)).toContain("answer")
    } finally { await h.control.dispose() }
  })

  test("correlates delayed prior events after the next context and does not steal its wire", async () => {
    const h = await harness({ httpRequest: (_event, document) => { document.options = { native_default: true } } })
    try {
      await h.control.onContext(context())
      await h.control.onHttp(h.http("first"))
      h.records([user, assistant()])
      const second = context([Message.make({ id: user.id, role: "user", content: "hello" }), Message.make({ id: "msg_assistant", role: "assistant", content: "normalized answer" })])
      await h.control.onContext(second)
      await h.control.onHttp(h.http("second"))
      await h.control.handleEvent(event("session.step.started"))
      await h.control.handleEvent(event("session.step.ended"))
      h.records([user, assistant(), assistant("msg_second", "second answer")])
      await h.control.handleEvent(event("session.step.started", "msg_second"))
      await h.control.handleEvent(event("session.step.ended", "msg_second"))
      expect((await h.control.store.get(sessionID, "msg_assistant")).wire.map((wire) => wire.body)).toEqual(["first"])
      expect((await h.control.store.get(sessionID, "msg_second")).wire.map((wire) => wire.body)).toEqual(["second"])
      expect(JSON.stringify((await h.control.store.get(sessionID, "msg_assistant")).document)).toContain("normalized answer")
      expect((await h.control.store.get(sessionID, "msg_assistant")).document.options).toEqual({ native_default: true })
    } finally { await h.control.dispose() }
  })

  test("waits for tool output and includes it only once", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      await h.control.handleEvent(event("session.step.started"))
      const output = assistant()
      if (output.type !== "assistant") throw new Error("fixture")
      output.content.push({ type: "tool", id: "call", name: "shell", time: { created: 2, ran: 2, completed: 3 },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "tool result" }] } })
      h.records([user, output])
      await h.control.handleEvent(event("session.step.ended"))
      const capture = await h.control.latest(sessionID)
      expect(capture?.document.messages).toHaveLength(3)
      expect(JSON.stringify(capture?.document).match(/tool result/g)).toHaveLength(1)
    } finally { await h.control.dispose() }
  })

  test("save replaces baseline; resume creates only a metadata-tagged wake", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      await h.control.save(sessionID, "msg_assistant", { version: 1, system: [], messages: [], tools: {}, options: {} })
      expect((await h.control.state(sessionID)).paused).toBe(true)
      await h.control.resume(sessionID)
      const next = context()
      await h.control.onContext(next)
      expect(documentFromContext(next)).toEqual({ version: 1, system: [], messages: [], tools: {}, options: {} })
      expect(h.wakes).toHaveLength(1)
      expect(h.wakes[0]).toMatchObject({ text: "", metadata: { source: "request-controls", kind: "wake" } })
    } finally { await h.control.dispose() }
  })

  test("recovery filter runs after edited baseline and before capture", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      await h.control.save(sessionID, "msg_assistant", { version: 1, system: [], messages: [
        { role: "user", id: "msg_suppressed", content: [{ type: "text", text: "suppress me" }] },
      ], tools: {}, options: {} })
      await h.control.resume(sessionID)
      h.control.setContextFilter(async (event) => { event.messages = event.messages.filter((message) => message.id !== "msg_suppressed") })
      const next = context()
      await h.control.onContext(next)
      expect(next.messages).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("captures rewritten WebSocket frames byte-for-byte as text", async () => {
    const h = await harness({ webSocketSend: (event) => { event.frame = '{ "rewritten": true }' } })
    try {
      await h.control.onContext(context())
      await h.control.onWebSocket({ sessionID, agent: "build", model, kind: "primary", frame: "original" } as SessionWebSocketSend)
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      expect((await h.control.latest(sessionID))?.wire).toMatchObject([{ transport: "websocket", body: '{ "rewritten": true }' }])
    } finally { await h.control.dispose() }
  })

  test("snapshot failures do not stop dispatch and raw failure text is preserved", async () => {
    const h = await harness({ snapshots: { capture: async () => { throw new Error("disk full") }, restore: async () => {} } })
    try {
      await h.control.onContext(context())
      await h.control.onHttp(h.http("still sent"))
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.failed"))
      const capture = await h.control.latest(sessionID)
      expect(capture?.status).toBe("failed")
      expect(capture?.error).toBe("raw failure")
      expect(capture?.snapshotError).toContain("disk full")
      expect(capture?.filesAvailable).toBe(false)
      expect(capture?.wire[0].body).toBe("still sent")
    } finally { await h.control.dispose() }
  })

  test("retryPrevious rewinds overlay without claiming native history deletion", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      await h.control.handleEvent(event("session.step.started"))
      h.records([user, assistant()])
      // Simulate recovery observing the terminal event before the capture subscriber.
      await h.control.retryPrevious(sessionID)
      const state = await h.control.state(sessionID)
      expect(state.baseline?.originalMessageIDs).toEqual(["msg_user", "msg_assistant"])
      expect(JSON.stringify(state.baseline?.document)).not.toContain("answer")
    } finally { await h.control.dispose() }
  })

  test("a paused context cannot dispatch and resume cancels its old gate before enqueueing", async () => {
    const h = await harness()
    try {
      await h.control.pause(sessionID)
      let escaped = false
      const waiting = h.control.onContext(context()).then(() => { escaped = true }, (error: Error) => error.name)
      await h.control.resume(sessionID)
      expect(await waiting).toBe("RequestControlsPaused")
      expect(escaped).toBe(false)
      expect(h.interrupts).toHaveLength(2)
      expect(h.wakes).toHaveLength(1)
    } finally { await h.control.dispose() }
  })

  test("manual pause and resume invalidate pending recovery work before interrupting", async () => {
    let cancelled = 0
    const h = await harness({ cancelRecovery: () => { cancelled++ } })
    try {
      await h.control.pause(sessionID)
      expect(cancelled).toBe(1)
      await h.control.resume(sessionID)
      expect(cancelled).toBe(2)
      expect(h.wakes).toHaveLength(1)
    } finally { await h.control.dispose() }
  })

  test("sending a user prompt after saving resumes the edited context without an extra wake", async () => {
    const h = await harness()
    try {
      const capture = reconstructCapture(sessionID, "msg_old", [user, assistant("msg_old")])
      await h.control.store.put(capture)
      h.records([user, assistant("msg_old")])
      const document = { ...capture.document, messages: [
        { role: "user", id: user.id, content: [{ type: "text", text: "你好呀" }] },
        { role: "assistant", id: "msg_old", content: [{ type: "text", text: "你好！" }] },
      ] }
      await h.control.save(sessionID, capture.id, document, ["system", "tools", "options"])
      expect((await h.control.state(sessionID)).paused).toBe(true)
      expect(h.wakes).toEqual([])
      const prompt = { sessionID, messageID: "msg_question", prompt: { text: "我上一条消息是什么" }, delivery: "steer" } as SessionPrompt
      const original = structuredClone(prompt)
      await h.control.onPrompt(prompt)
      expect(prompt).toEqual(original)
      expect(h.hooks).toContain("prompt")
      expect((await h.control.state(sessionID)).paused).toBe(false)
      expect((await h.control.state(sessionID)).baseline?.document).toEqual(document)
      const question = { ...user, id: prompt.messageID, text: prompt.prompt.text }
      h.records([user, assistant("msg_old"), question])
      const next = context([Message.make({ id: user.id, role: "user", content: "hello" }),
        Message.make({ id: "msg_old", role: "assistant", content: "answer" }),
        Message.make({ id: question.id, role: "user", content: question.text })])
      await h.control.onContext(next)
      expect(next.messages.map(message => message.content)).toEqual([
        [{ type: "text", text: "你好呀" }], [{ type: "text", text: "你好！" }], [{ type: "text", text: question.text }],
      ])
      await h.control.onHttp(h.http("edited greeting request"))
      h.records([user, assistant("msg_old"), question, assistant("msg_new", "你好呀")])
      await h.control.handleEvent(event("session.step.ended", "msg_new"))
      expect((await h.control.store.get(sessionID, "msg_new")).wire.map(wire => wire.body)).toEqual(["edited greeting request"])
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("user submission cancels an abandoned paused execution before admitting fresh context", async () => {
    const h = await harness()
    try {
      await h.control.pause(sessionID)
      const waiting = h.control.onContext(context()).then(() => "dispatched", (error: Error) => error.name)
      await h.control.onPrompt({ sessionID, messageID: "msg_new", prompt: { text: "continue" }, delivery: "steer" } as SessionPrompt)
      expect(await waiting).toBe("RequestControlsPaused")
      await h.control.onContext(context())
      expect((await h.control.state(sessionID)).paused).toBe(false)
      expect(h.interrupts).toHaveLength(2)
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("automatic recovery prompts keep the pause while ordinary prompts leave running sessions alone", async () => {
    const h = await harness()
    try {
      const prompt = { sessionID, messageID: "msg_new", prompt: { text: "continue" }, delivery: "steer" } as SessionPrompt
      await h.control.onPrompt(prompt)
      expect(h.interrupts).toEqual([])
      expect(h.notifications).toEqual([])
      await h.control.pause(sessionID)
      const before = structuredClone(h.data)
      await h.control.onPrompt({ ...prompt, metadata: { source: "request-controls", recovery: true } })
      expect(h.data).toEqual(before)
      expect((await h.control.state(sessionID)).paused).toBe(true)
      expect(h.interrupts).toHaveLength(1)
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("takes a start snapshot before dispatch and an end snapshot at completion", async () => {
    const calls: string[] = []
    const h = await harness({ snapshots: {
      capture: async () => { const tree = `tree_${calls.length}`; calls.push(tree); return tree },
      restore: async () => {},
    } })
    try {
      await h.control.onContext(context())
      expect(calls).toEqual(["tree_0"])
      await h.control.onHttp(h.http("request"))
      await h.control.handleEvent(event("session.step.started"))
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      expect(calls).toEqual(["tree_0", "tree_1"])
      expect(await h.control.latest(sessionID)).toMatchObject({ beforeTree: "tree_0", afterTree: "tree_1", filesAvailable: true })
    } finally { await h.control.dispose() }
  })

  test("edited native option deletion is present before the transport rewrite", async () => {
    const seen: Json[] = []
    const h = await harness({ httpRequest: (_event, document) => {
      seen.push(structuredClone(document.options))
      if (seen.length === 1) document.options = { max_tokens: 500, temperature: 0.8 }
    } })
    try {
      await h.control.onContext(context())
      await h.control.onHttp(h.http("first"))
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      const capture = await h.control.store.get(sessionID, "msg_assistant")
      expect(capture.document.options).toEqual({ max_tokens: 500, temperature: 0.8 })
      await h.control.save(sessionID, capture.id, { ...capture.document, options: {} })
      await h.control.resume(sessionID)
      await h.control.onContext(context())
      await h.control.onHttp(h.http("second"))
      expect(seen[1]).toEqual({})
    } finally { await h.control.dispose() }
  })

  test("retryCurrent replays the failed request while keeping the prior completed answer and files", async () => {
    const restores: string[] = []
    const h = await harness({ snapshots: { capture: async () => "tree", restore: async (tree) => { restores.push(tree) } } })
    try {
      await h.control.onContext(context())
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      const input = { ...user, id: "msg_followup", text: "follow up" }
      h.records([user, assistant(), input])
      const next = context([Message.make({ id: user.id, role: "user", content: "hello" }),
        Message.make({ id: "msg_assistant", role: "assistant", content: "answer" }),
        Message.make({ id: input.id, role: "user", content: input.text })])
      await h.control.onContext(next)
      await h.control.handleEvent(event("session.step.started", "msg_failed"))
      h.records([user, assistant(), input, { ...assistant("msg_failed"), content: [], error: { type: "provider", message: "failed" } }])
      // Exercise recovery before the terminal capture has been persisted.
      await h.control.retryCurrent(sessionID)
      const replay = context([...next.messages, Message.make({ id: "msg_failed", role: "assistant", content: "partial" })])
      await h.control.onContext(replay)
      expect(documentFromContext(replay).messages).toEqual(documentFromContext(next).messages)
      expect(JSON.stringify(replay.messages)).toContain("answer")
      expect(JSON.stringify(replay.messages)).not.toContain("partial")
      expect(restores).toEqual([])
      expect(h.wakes).toEqual([])
    } finally { await h.control.dispose() }
  })

  test("retryCurrent preserves the selected edit and inheritance, and refuses paused or superseded work", async () => {
    const h = await harness()
    try {
      const saved = { version: 1 as const, system: [], messages: [{ role: "user", content: [{ type: "text", text: "edited" }] }], tools: {}, options: {} }
      await h.control.update(sessionID, (state) => {
        state.baseline = { captureID: "selected", document: saved, originalMessageIDs: [user.id], inherit: ["system", "tools"] }
      })
      await h.control.onContext(context())
      await h.control.handleEvent(event("session.step.started", "msg_failed"))
      const failed = { ...assistant("msg_failed"), content: [], error: { type: "provider", message: "failed" } }
      h.records([user, failed])
      await expect(h.control.retryCurrent(sessionID, "msg_replaced")).rejects.toThrow("changed before it could be retried")
      await h.control.retryCurrent(sessionID)
      const baseline = (await h.control.state(sessionID)).baseline!
      expect(baseline.captureID).toBe("selected")
      expect(baseline.document).toEqual(saved)
      expect(baseline.inherit).toEqual(["system", "tools"])
      expect(baseline.cursor?.originalMessageIDs).toEqual([user.id, failed.id])
      expect(JSON.stringify(baseline.cursor?.document.messages)).toContain("edited")
      await h.control.update(sessionID, (state) => { state.paused = true })
      await expect(h.control.retryCurrent(sessionID)).rejects.toThrow("paused")
      h.records([user, failed, { ...user, id: "new_input" }])
      await expect(h.control.retryCurrent(sessionID)).rejects.toThrow("superseded")
    } finally { await h.control.dispose() }
  })

  test("retryCurrent refuses a failed request that already produced text or tool content", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      await h.control.handleEvent(event("session.step.started", "msg_failed"))
      for (const content of [assistant("msg_failed", "partial answer").content, [{ type: "tool", id: "call_already_ran" }]]) {
        h.records([user, { ...assistant("msg_failed"), content, error: { type: "provider", message: "failed" } } as SessionMessageInfo])
        const before = await h.control.state(sessionID)
        await expect(h.control.retryCurrent(sessionID)).rejects.toThrow("already produced output")
        expect(await h.control.state(sessionID)).toEqual(before)
      }
    } finally { await h.control.dispose() }
  })

  test("retryPrevious drops both prior response/tool output and the failed response", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      await h.control.onHttp(h.http("first"))
      await h.control.handleEvent(event("session.step.started"))
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      const next = context([Message.make({ id: user.id, role: "user", content: "hello" }), Message.make({ id: "msg_assistant", role: "assistant", content: "answer" })])
      await h.control.onContext(next)
      await h.control.handleEvent(event("session.step.started", "msg_failed"))
      const failed = { ...assistant("msg_failed", "partial"), error: { type: "provider", message: "failed" } }
      h.records([user, assistant(), failed])
      await h.control.handleEvent(event("session.step.failed", "msg_failed"))
      await h.control.retryPrevious(sessionID)
      const state = await h.control.state(sessionID)
      expect(state.baseline?.captureID).toBe("msg_assistant")
      expect(state.baseline?.originalMessageIDs).toEqual(["msg_user", "msg_assistant", "msg_failed"])
      expect(JSON.stringify(state.baseline?.document)).not.toContain("answer")
      expect(JSON.stringify(state.baseline?.document)).not.toContain("partial")
      const retry = context(next.messages)
      await h.control.onContext(retry)
      expect(retry.messages.map((message) => message.id)).toEqual(["msg_user"])
    } finally { await h.control.dispose() }
  })

  test("retryPrevious never restores deleted fields from before a saved baseline", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      await h.control.handleEvent(event("session.step.started"))
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      await h.control.save(sessionID, "msg_assistant", {
        version: 1, system: [], tools: {}, options: { edited_native_option: true },
        messages: [{ role: "user", id: user.id, content: [{ type: "text", text: "edited prompt" }] }],
      })
      await h.control.resume(sessionID)
      await h.control.onContext(context())
      await h.control.handleEvent(event("session.step.started", "msg_failed"))
      h.records([user, assistant(), { ...assistant("msg_failed"), error: { type: "provider", message: "failed" } }])
      await h.control.handleEvent(event("session.step.failed", "msg_failed"))
      await h.control.retryPrevious(sessionID)
      const document = (await h.control.state(sessionID)).baseline?.document
      expect(document?.system).toEqual([])
      expect(document?.tools).toEqual({})
      expect(document?.options).toEqual({ edited_native_option: true })
      expect(JSON.stringify(document?.messages)).toContain("edited prompt")
      expect(JSON.stringify(document?.messages)).not.toContain("answer")
    } finally { await h.control.dispose() }
  })

  test("edited primary and compaction contexts retain new input across replaced history", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      const saved = { version: 1 as const, system: [], tools: {}, options: {},
        messages: [{ role: "assistant", id: "msg_assistant", content: [{ type: "text", text: "retained answer" }] }] }
      await h.control.save(sessionID, "msg_assistant", saved)
      await h.control.resume(sessionID)
      const before: SessionMessageInfo = { id: "msg_before", type: "user", text: "before compaction", time: { created: 4 } }
      const running: SessionMessageInfo = { id: "msg_compacting", type: "compaction", status: "running", reason: "manual", summary: "", time: { created: 5 } }
      h.records([user, assistant(), before, running])
      const compact = context([Message.make({ id: user.id, role: "user", content: "hello" }),
        Message.make({ id: "msg_before", role: "user", content: before.text })]) as SessionCompaction
      await h.control.onCompaction(compact)
      expect(JSON.stringify(compact.messages)).not.toContain("hello")
      expect(JSON.stringify(compact.messages)).toContain("before compaction")
      expect((await h.control.state(sessionID)).baseline?.cursor).toBeUndefined()
      const completed: SessionMessageInfo = { ...running, status: "completed", summary: "retained answer summary" }
      const fresh: SessionMessageInfo = { id: "msg_after", type: "user", text: "after compaction", time: { created: 6 } }
      h.records([completed, fresh])
      const next = context([Message.make({ id: running.id, role: "user", content: completed.summary }),
        Message.make({ id: fresh.id, role: "user", content: fresh.text })])
      await h.control.onContext(next)
      expect(next.messages.map((message) => message.id)).toEqual([running.id, fresh.id])
      expect(JSON.stringify(next.messages)).not.toContain("hello")
      expect(JSON.stringify(next.messages)).toContain("retained answer summary")
      const baseline = (await h.control.state(sessionID)).baseline!
      expect(baseline.document).toEqual(saved)
      expect(JSON.stringify(baseline.cursor?.document.messages)).toContain("retained answer summary")
      expect(baseline.cursor?.originalMessageIDs).toEqual([completed.id, fresh.id])
    } finally { await h.control.dispose() }
  })

  test.each(["racing hook", "persisted stale cursor"])("image compaction adopts the live summary after a %s", async (mode) => {
    const h = await harness()
    try {
      const image = Message.make({ id: user.id, role: "user", content: [Message.text("edited-before-compaction"),
        Message.media(Media.base64("AQID", "image/png"))] })
      const saved = documentFromContext(context([image]))
      const completed: SessionMessageInfo = { id: "msg_compacted", type: "compaction", status: "completed",
        reason: "auto", summary: "small current summary", time: { created: 4 } }
      const fresh: SessionMessageInfo = { id: "msg_fresh", type: "synthetic", text: "latest report", time: { created: 5 } }
      await h.control.update(sessionID, (state) => {
        state.baseline = { captureID: "msg_saved", document: saved, originalMessageIDs: [user.id],
          cursor: { document: saved, originalMessageIDs: mode === "persisted stale cursor" ? [completed.id, fresh.id] : [user.id] } }
      })
      h.records([completed, fresh])
      if (mode === "racing hook") {
        // Background compaction commits while this older hook waits for the public context.
        await h.control.onContext(context([{ ...image, metadata: { source: "desktop" } }]))
        expect((await h.control.state(sessionID)).baseline?.cursor?.originalMessageIDs).toEqual([user.id])
      }
      const next = context([
        { ...Message.make({ id: completed.id, role: "user", content: completed.summary }), metadata: { recent: "stored provenance" } },
        { ...Message.make({ id: fresh.id, role: "user", content: fresh.text }), metadata: { source: "subagent" } },
      ])
      await h.control.onContext(next)
      expect(next.messages.map((message) => message.id)).toEqual([completed.id, fresh.id])
      expect(JSON.stringify(next.messages)).toContain("small current summary")
      expect(JSON.stringify(next.messages)).not.toContain("edited-before-compaction")
      expect(JSON.stringify(next.messages)).not.toContain("image/png")
      const baseline = (await h.control.state(sessionID)).baseline!
      expect(baseline.document).toEqual(saved)
      expect(baseline.cursor?.originalMessageIDs).toEqual([completed.id, fresh.id])
      expect(JSON.stringify(baseline.cursor?.document)).not.toContain("image/png")
      for (const message of next.messages) {
        const { metadata, ...input } = message
        expect(() => Message.make(input as Message.Input)).not.toThrow()
      }
    } finally { await h.control.dispose() }
  })

  test.each([
    { native: false, poisoned: false }, { native: false, poisoned: true },
    { native: true, poisoned: false }, { native: true, poisoned: true },
  ])("checkpoint coverage leaves later public input for the next hook (%j)", async ({ native, poisoned }) => {
    const h = await harness()
    try {
      const saved = documentFromContext(context([Message.make({ id: user.id, role: "user", content: [
        Message.text("edited original"), Message.media(Media.base64("AQID", "image/png")),
      ] })]))
      const window = [Message.make({ id: "msg_native_user", role: "user", content: "native retained input" }),
        Message.make({ id: "msg_native_assistant", role: "assistant", content: "native compact answer" })]
      const checkpoint: SessionMessageInfo = { id: "msg_checkpoint", type: "compaction", status: "completed",
        reason: "auto", summary: "display summary", time: { created: 4 },
        ...(native ? { native: { messages: JSON.parse(JSON.stringify(window)) } } : {}) }
      const first = { ...user, id: "msg_first", text: "first fresh input" }
      const later = { ...user, id: "msg_later", text: "later concurrent input" }
      await h.control.update(sessionID, (state) => {
        state.baseline = { captureID: "selected", document: saved, originalMessageIDs: [user.id],
          cursor: { document: saved, originalMessageIDs: poisoned ? [checkpoint.id, first.id, later.id] : [user.id] } }
      })
      h.records([checkpoint, first, later])
      const replacement = native ? window : [Message.make({ id: checkpoint.id, role: "user", content: checkpoint.summary })]
      if (native) {
        // Reused IDs or an incomplete replacement window do not prove this is a fresh hook.
        await h.control.onContext(context([Message.make({ id: window[0].id, role: "user", content: "old different content" }),
          window[1]]))
        expect((await h.control.state(sessionID)).baseline?.cursor?.document).toEqual(saved)
      }
      const raw = [...replacement.map((message) => ({ ...message, metadata: { source: "host checkpoint" } })),
        Message.make({ id: first.id, role: "user", content: first.text })]
      const partial = context(raw)
      await h.control.onContext(partial)
      const baseline = (await h.control.state(sessionID)).baseline!
      expect(baseline.document).toEqual(saved)
      expect(baseline.cursor?.originalMessageIDs).toEqual([checkpoint.id, first.id])
      expect(partial.messages.map((message) => message.id)).toEqual([...replacement.map((message) => message.id), first.id])
      expect(JSON.stringify(partial.messages)).not.toContain("image/png")
      const fresh = [...raw, Message.make({ id: later.id, role: "user", content: later.text })]
      for (let attempt = 0; attempt < 2; attempt++) {
        const next = context(fresh)
        await h.control.onContext(next)
        expect(next.messages.map((message) => message.id)).toEqual([...replacement.map((message) => message.id), first.id, later.id])
        expect(next.messages.filter((message) => message.id === later.id)).toHaveLength(1)
        expect((await h.control.state(sessionID)).baseline?.cursor?.originalMessageIDs).toEqual([checkpoint.id, first.id, later.id])
      }
    } finally { await h.control.dispose() }
  })

  test("completion cannot consume input absent from the raw request and filters consume only covered input", async () => {
    const h = await harness()
    try {
      const saved = documentFromContext(context())
      const first = { ...user, id: "msg_first", text: "first" }
      const later = { ...user, id: "msg_later", text: "later" }
      await h.control.update(sessionID, (state) => {
        state.baseline = { captureID: "selected", document: saved, originalMessageIDs: [user.id] }
      })
      h.records([user, first, later])
      h.control.setContextFilter((event) => { event.messages = event.messages.filter((message) => message.id !== first.id) })
      const raw = [Message.make({ id: user.id, role: "user", content: user.text }),
        Message.make({ id: first.id, role: "user", content: first.text })]
      await h.control.onContext(context(raw))
      expect((await h.control.state(sessionID)).baseline?.cursor?.originalMessageIDs).toEqual([user.id, first.id])
      h.records([user, first, later, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      expect((await h.control.state(sessionID)).baseline?.cursor?.originalMessageIDs).toEqual([user.id, first.id])
      h.control.setContextFilter(undefined)
      const fresh = [...raw, Message.make({ id: later.id, role: "user", content: later.text }),
        Message.make({ id: "msg_assistant", role: "assistant", content: "answer" })]
      for (let attempt = 0; attempt < 2; attempt++) {
        const next = context(fresh)
        await h.control.onContext(next)
        expect(next.messages.map((message) => message.id)).toEqual([user.id, later.id, "msg_assistant"])
      }
    } finally { await h.control.dispose() }
  })

  test.each([false, true])("bounded coverage preserves anonymous system/tool ownership and pending settlement (%s)", async (pending) => {
    const h = await harness()
    try {
      const saved = documentFromContext(context())
      const system: SessionMessageInfo = { id: "msg_system", type: "system", text: "chronological update", time: { created: 4 } }
      const output = assistant("msg_tool_answer")
      output.content = [{ type: "tool", id: "call", name: "shell", time: { created: 2, ran: 2, completed: 3 },
        state: { status: "completed", input: {}, content: [{ type: "text", text: "tool result" }] } }]
      const later = { ...user, id: "msg_later", text: "later input" }
      await h.control.update(sessionID, (state) => {
        state.baseline = { captureID: "selected", document: saved, originalMessageIDs: [user.id] }
      })
      h.records([user, system, pending ? { ...output, time: { created: 2 } } : output, later])
      const tool = Message.tool(ToolResultPart.make({ id: "call", name: "shell", result: "tool result" }))
      const raw = [Message.make({ id: user.id, role: "user", content: user.text }), Message.system(system.text), tool]
      await h.control.onContext(context(raw))
      const cursor = (await h.control.state(sessionID)).baseline!.cursor!
      expect(cursor.originalMessageIDs).toEqual([user.id, system.id, ...(pending ? [] : [output.id])])
      expect(JSON.stringify(cursor.document.messages)).toContain("chronological update")
      expect(JSON.stringify(cursor.document.messages).includes("tool result")).toBe(!pending)
      h.records([user, system, output, later])
      const lowered = assistantMessages(output)
      for (let attempt = 0; attempt < 2; attempt++) {
        const next = context([...raw.slice(0, 2), ...lowered, Message.make({ id: later.id, role: "user", content: later.text })])
        await h.control.onContext(next)
        expect(JSON.stringify(next.messages).match(/tool result/g)).toHaveLength(1)
        expect(next.messages.filter((message) => message.id === later.id)).toHaveLength(1)
        expect(next.messages.filter((message) => message.role === "system")).toHaveLength(1)
      }
    } finally { await h.control.dispose() }
  })

  test("manual save prunes truncated captures and requests; delayed events cannot resurrect them", async () => {
    const h = await harness()
    try {
      await h.control.onContext(context())
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      await h.control.onContext(context([Message.make({ id: user.id, role: "user", content: "hello" }),
        Message.make({ id: "msg_assistant", role: "assistant", content: "answer" })]))
      h.records([user, assistant(), assistant("msg_discarded")])
      await h.control.handleEvent(event("session.step.ended", "msg_discarded"))
      expect(await h.control.store.list(sessionID)).toHaveLength(2)
      h.records([user, assistant()]) // Public native revert committed before RPC save.
      const first = await h.control.store.get(sessionID, "msg_assistant")
      await h.control.save(sessionID, first.id, first.document)
      expect((await h.control.store.list(sessionID)).map((item) => item.id)).toEqual([first.id])
      expect(await h.control.store.request(sessionID, "msg_discarded")).toBeUndefined()
      expect((await h.control.state(sessionID)).baseline?.captureID).toBe(first.id)
      await h.control.resume(sessionID)
      await h.control.onContext(context()) // New unbound group must not consume the stale event.
      await h.control.handleEvent(event("session.step.started", "msg_discarded"))
      await h.control.handleEvent(event("session.step.ended", "msg_discarded"))
      h.records([user, assistant(), assistant("msg_new")])
      await h.control.handleEvent(event("session.step.ended", "msg_new"))
      expect((await h.control.store.list(sessionID)).map((item) => item.id).sort()).toEqual([first.id, "msg_new"].sort())
    } finally { await h.control.dispose() }
  })

  test("manual save invalidates a discarded step while its end snapshot is pending", async () => {
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const gate = new Promise<void>((resolve) => { release = resolve })
    let snapshots = 0
    const h = await harness({ snapshots: {
      capture: async () => {
        const number = ++snapshots
        if (number === 4) { entered(); await gate }
        return `tree_${number}`
      },
      restore: async () => {},
    } })
    try {
      await h.control.onContext(context())
      h.records([user, assistant()])
      await h.control.handleEvent(event("session.step.ended"))
      await h.control.onContext(context([Message.make({ id: "msg_assistant", role: "assistant", content: "answer" })]))
      h.records([user, assistant(), assistant("msg_discarded")])
      const pending = h.control.handleEvent(event("session.step.ended", "msg_discarded"))
      await started
      h.records([user, assistant()])
      const first = await h.control.store.get(sessionID, "msg_assistant")
      await h.control.save(sessionID, first.id, first.document)
      release()
      await pending
      expect((await h.control.store.list(sessionID)).map((item) => item.id)).toEqual([first.id])
      expect(await h.control.store.request(sessionID, "msg_discarded")).toBeUndefined()
    } finally { release(); await h.control.dispose() }
  })
})

import { describe, expect, test } from "bun:test"
import { Message } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionHttpRequest, SessionWebSocketSend } from "@opencode/plugin/promise/session"
import type { SessionMessageInfo } from "@opencode/client"
import { installCapture, type CaptureOptions, type StepEvent } from "../src/capture"
import { documentFromContext } from "../src/context"
import { Json } from "../src/schema"
import { reconstructCapture } from "../src/history"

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
  const wakes: unknown[] = []
  const interrupts: unknown[] = []
  const failures: unknown[] = []
  let rpcHandlers: Record<string, (input: any) => Promise<any>>
  const storage: Plugin.Context["storage"] = {
    get: async (key) => structuredClone(data.get(key)),
    set: async (key, value) => { data.set(key, Json.parse(value)) },
    remove: async (key) => { data.delete(key) },
    scan: async ({ prefix, after, limit = 100 }) => {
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
      get: async () => ({ id: sessionID }),
      context: async () => structuredClone(records),
      hook: async () => ({ dispose }),
      interrupt: async (input: unknown) => { interrupts.push(input) },
      synthetic: async (input: unknown) => { wakes.push(input) },
    },
    event: { subscribe: ({ signal }: { signal: AbortSignal }) => (async function* () {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener("abort", () => resolve(), { once: true })
      })
    })() },
    rpc: { register: async (_contract: unknown, handlers: typeof rpcHandlers) => { rpcHandlers = handlers; return { dispose, events: { emit: async () => {} } } } },
  } as unknown as Plugin.Context
  const control = await installCapture(ctx, { onError: (error) => failures.push(error), ...options })
  const http = (body: string, kind: SessionHttpRequest["kind"] = "primary"): SessionHttpRequest => ({
    sessionID, agent: "build", model, kind,
    request: new Request("https://provider.invalid/request", { method: "POST", body, headers: { Authorization: "secret" } }),
  } as SessionHttpRequest)
  return { control, rpc: rpcHandlers!, records: (next: SessionMessageInfo[]) => { records = next }, http, data, wakes, interrupts, failures }
}

describe("historical request controls", () => {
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
      expect((await h.control.state(sessionID)).baseline?.cursor?.originalMessageIDs).toContain(running.id)
      const completed: SessionMessageInfo = { ...running, status: "completed", summary: "hello leaked by unedited history" }
      const fresh: SessionMessageInfo = { id: "msg_after", type: "user", text: "after compaction", time: { created: 6 } }
      h.records([completed, fresh])
      const next = context([Message.make({ id: running.id, role: "user", content: completed.summary }),
        Message.make({ id: fresh.id, role: "user", content: fresh.text })])
      await h.control.onContext(next)
      expect(next.messages.map((message) => message.id)).toEqual(["msg_assistant", "msg_before", "msg_after"])
      expect(JSON.stringify(next.messages)).not.toContain("hello")
      expect((await h.control.state(sessionID)).baseline?.document).toEqual(saved)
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

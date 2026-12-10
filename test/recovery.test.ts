import { describe, expect, spyOn, test } from "bun:test"
import { Message } from "@opencode/ai/effect"
import type { OpenCodeEvent, SessionMessageInfo } from "@opencode/client"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext, SessionHooks, SessionHttpResponse, SessionPrompt } from "@opencode/plugin/promise/session"
import { Error as ToolError, type ToolHooks } from "@opencode/plugin/promise/tool"
import { applyBaseline, documentFromContext } from "../src/context"
import { installRecovery } from "../src/recovery"
import type { Failure } from "../src/policy"
import { Json, type NativeRetry, type Settings } from "../src/schema"
import { createStore } from "../src/store"

const child = "ses_child"
const parent = "ses_parent"
const model = { providerID: "test", id: "model" }
const original: Failure = { type: "provider", message: "busy: original provider failure" }
const replacement = "Friendly explanation without the matching keyword"
const settings: Settings = {
  enabled: true,
  rules: [{
    id: "original", enabled: true, keyword: "busy", replacement,
    autoContinue: { enabled: true, prompts: ["continue the original request"], maxAttempts: 2, retryPrevious: false },
  }, {
    id: "presentation-decoy", enabled: true, keyword: "Friendly",
    autoContinue: { enabled: true, prompts: ["WRONG: matched the replacement"], maxAttempts: 2, retryPrevious: false },
  }],
}
type RecoveryEvent = Extract<OpenCodeEvent, { type: "session.execution.failed" | "session.step.ended" | "session.execution.interrupted" }>
type PromptInput = Parameters<Plugin.Context["session"]["prompt"]>[0]
type SyntheticInput = Parameters<Plugin.Context["session"]["synthetic"]>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

// A dispatch resolves only when the subscriber asks for its next event, after all
// awaited recovery work. This tests the real subscriber without timers or polling.
function eventQueue() {
  type Entry = { event: RecoveryEvent, done: ReturnType<typeof deferred<void>> }
  type Listener = { types: string[], queue: Entry[], receive?: (entry: Entry | undefined) => void }
  const listeners = new Set<Listener>()
  return {
    async dispatch(event: RecoveryEvent) {
      const pending: Promise<void>[] = []
      for (const listener of listeners) {
        if (!listener.types.includes(event.type)) continue
        const entry = { event, done: deferred<void>() }
        if (listener.receive) { const waiting = listener.receive; listener.receive = undefined; waiting(entry) }
        else listener.queue.push(entry)
        pending.push(entry.done.promise)
      }
      await Promise.all(pending)
    },
    async *subscribe({ types, signal }: { types: string[], signal: AbortSignal }) {
      const listener: Listener = { types, queue: [] }
      listeners.add(listener)
      const abort = () => {
        listener.receive?.(undefined)
        listener.receive = undefined
        for (const entry of listener.queue) entry.done.resolve()
        listeners.delete(listener)
      }
      signal.addEventListener("abort", abort, { once: true })
      try {
        while (!signal.aborted) {
          const entry = listener.queue.shift() ?? await new Promise<Entry | undefined>((resolve) => { listener.receive = resolve })
          if (!entry) return
          yield entry.event
          entry.done.resolve()
        }
      } finally { signal.removeEventListener("abort", abort); listeners.delete(listener) }
    },
  }
}

function failedMessage(id: string, error: Failure = original): SessionMessageInfo {
  return {
    id, type: "assistant", agent: "build", model, content: [],
    time: { created: 1, completed: 2 }, error,
  } as SessionMessageInfo
}

function promptEvent(sessionID = child, metadata?: SessionPrompt["metadata"]): SessionPrompt {
  return { sessionID, messageID: "msg_manual", prompt: { text: "manual input" }, delivery: "queue", metadata } as SessionPrompt
}

function context(messages: SessionContext["messages"], sessionID = parent): SessionContext {
  return { sessionID, agent: "build", model, system: [], messages, tools: {}, options: {} } as unknown as SessionContext
}

function report(id: string, sessionID = child, state = "error") {
  return {
    ...Message.make({ id, role: "user", content: wrapper(id, sessionID, state) }),
    metadata: { source: "subagent", childID: sessionID, state },
  }
}

function wrapper(id: string, sessionID = child, state = "error") {
  return `<background-result kind="subagent" sessionID="${sessionID}" state="${state}">${id}</background-result>`
}

function checkpoint(...reports: string[]) {
  return Message.make({ id: "msg_checkpoint", role: "user", content: `<conversation-checkpoint>before\n${reports.join("\n")}\nafter</conversation-checkpoint>` })
}

function text(event: SessionContext) {
  return event.messages.flatMap((message) => message.content.filter((part) => part.type === "text").map((part) => part.text)).join("\n")
}

async function harness(options: {
  settings?: Settings,
  data?: Map<string, Json>,
  records?: Map<string, SessionMessageInfo[]>,
  admit?: (input: PromptInput) => Promise<void>,
  retryPrevious?: () => Promise<void>,
  retryCurrent?: (sessionID: string) => Promise<void>,
  withoutRetryCurrent?: boolean,
  synthetic?: (input: SyntheticInput) => Promise<void>,
} = {}) {
  const data = options.data ?? new Map<string, Json>()
  const records = options.records ?? new Map<string, SessionMessageInfo[]>()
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
  const store = createStore(storage)
  await store.configure(options.settings ?? settings)
  const queue = eventQueue()
  type Hook = (event: unknown) => unknown
  const hooks = new Map<string, Hook>()
  const toolHooks = new Map<string, Hook>()
  const prompts: PromptInput[] = []
  const synthetics: SyntheticInput[] = []
  const notices: string[] = []
  const trace: string[] = []
  const entered = deferred<PromptInput>()
  const notified = deferred<void>()
  const dispose = async () => {}
  const hook = async <K extends keyof SessionHooks>(name: K, event: SessionHooks[K]) => {
    const callback = hooks.get(name)
    if (!callback) throw new Error(`Missing session hook: ${name}`)
    await callback(event)
  }
  const ctx = {
    storage,
    session: {
      hook: async (name: string, callback: Hook) => { hooks.set(name, callback); return { dispose } },
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, ...(sessionID === child ? { parentID: parent } : {}) }),
      context: async ({ sessionID }: { sessionID: string }) => structuredClone(records.get(sessionID) ?? []),
      prompt: async (input: PromptInput) => {
        prompts.push(structuredClone(input))
        trace.push("prompt")
        await hook("prompt", promptEvent(input.sessionID, input.metadata))
        entered.resolve(input)
        await options.admit?.(input)
        const id = `input_${prompts.length}`
        trace.push("accepted")
        return { id }
      },
      synthetic: async (input: SyntheticInput) => {
        synthetics.push(structuredClone(input))
        trace.push("synthetic")
        await options.synthetic?.(input)
        return { id: input.id ?? `synthetic_${synthetics.length}` }
      },
    },
    tool: { hook: async (name: string, callback: Hook) => { toolHooks.set(name, callback); return { dispose } } },
    event: { subscribe: queue.subscribe },
  } as unknown as Plugin.Context
  const control = await installRecovery(ctx, {
    settings: store.settings,
    state: store.state,
    update: async (id, update) => { await store.update(id, update) },
    retryPrevious: async () => { trace.push("retryPrevious"); await options.retryPrevious?.() },
    ...(!options.withoutRetryCurrent ? { retryCurrent: async (id) => { trace.push(`retryCurrent:${id}`); await options.retryCurrent?.(id) } } : {}),
    notify: async (id) => { notices.push(id); trace.push("notify"); notified.resolve() },
  })
  let seq = 0
  const dispatch = async (type: RecoveryEvent["type"], sessionID: string, error?: Failure) => {
    await queue.dispatch({ type, id: `evt_${++seq}`, created: seq,
      durable: { aggregateID: sessionID, seq, version: 1 },
      data: { sessionID, error, assistantMessageID: `msg_${seq}`, agent: "build", model },
    } as RecoveryEvent)
  }
  return {
    control, data, records, store, prompts, synthetics, notices, trace, entered: entered.promise, notified: notified.promise, hook,
    tool: async (event: ToolHooks["execute.after"]) => { await toolHooks.get("execute.after")!(event) },
    fail: async (id: string, error = original, sessionID = child) => {
      records.set(sessionID, [...records.get(sessionID) ?? [], failedMessage(id, error)])
      await dispatch("session.execution.failed", sessionID, error)
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    repeatFailure: async (error = original, sessionID = child) => {
      await dispatch("session.execution.failed", sessionID, error)
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    succeed: (sessionID = child) => dispatch("session.step.ended", sessionID),
    interrupt: (sessionID = child) => dispatch("session.execution.interrupted", sessionID),
    retry: async (attempt: number, retry = true, error = original, sessionID = child) => {
      const event = { sessionID, agent: "build", model, error, attempt,
        decision: retry ? { retry: true, delay: 12_345 } : { retry: false } } as SessionHooks["retry"]
      await hook("retry", event)
      return event.decision
    },
    http: (body: string, init: ResponseInit = { status: 503 }, kind: SessionHttpResponse["kind"] = "primary"): SessionHttpResponse => ({
      sessionID: child, agent: "build", model, kind,
      request: new Request("https://provider.invalid/request"), response: new Response(body, init),
    } as SessionHttpResponse),
  }
}

const nativeSettings = (nativeRetry: NativeRetry): Settings => ({ enabled: true, rules: [], nativeRetry })
type Harness = Awaited<ReturnType<typeof harness>>

async function exhaustNativeCycle(h: Harness, error = original) {
  for (let attempt = 2; attempt <= 10; attempt++) expect(await h.retry(attempt, true, error)).toMatchObject({ retry: true })
  // At the host-approved request 11 proposal, the plugin closes its batch itself so
  // the terminal can be correlated to an explicitly eligible failure below the host cap.
  expect(await h.retry(11, true, error)).toEqual({ retry: false })
}

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2_000
  while (!predicate() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 1))
  expect(predicate()).toBe(true)
}

describe("native retry lifecycle", () => {
  test("legacy/default settings keep the host decision and never synthesize a continuation", async () => {
    for (const nativeRetry of [undefined, { mode: "default" } as const]) {
      const h = await harness({ settings: { enabled: true, rules: [], ...(nativeRetry ? { nativeRetry } : {}) } })
      try {
        expect(await h.retry(2)).toEqual({ retry: true, delay: 12_345 })
        await h.retry(3, false)
        await h.fail("msg_default_cap")
        expect(h.synthetics).toEqual([])
        expect(h.prompts).toEqual([])
      } finally { h.control.dispose() }
    }
  })

  test("disabled vetoes native retry while matching recovery rules still admit their prompt", async () => {
    const h = await harness({ settings: { ...settings, nativeRetry: { mode: "disabled" } } })
    try {
      expect(await h.retry(2)).toEqual({ retry: false })
      await h.fail("msg_disabled_native")
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0].text).toBe("continue the original request")
      expect(h.synthetics).toEqual([])
    } finally { h.control.dispose() }
  })

  test("custom delay modes change only eligible native decisions", async () => {
    for (const [nativeRetry, delay] of [
      [{ mode: "immediate" }, 0], [{ mode: "fixed", delayMs: 750 }, 750], [{ mode: "exponential", delayMs: 125 }, 125],
    ] as const) {
      const h = await harness({ settings: nativeSettings(nativeRetry) })
      try {
        expect(await h.retry(2)).toEqual({ retry: true, delay })
        const auth = { type: "provider.authentication", message: "bad key", status: 401 }
        expect(await h.retry(3, false, auth)).toEqual({ retry: false })
        await h.fail("msg_auth", auth)
        expect(h.synthetics).toEqual([])
      } finally { h.control.dispose() }
    }
  })

  test("unlimited immediate retry crosses multiple native caps without a persisted user prompt", async () => {
    const h = await harness({ settings: nativeSettings({ mode: "immediate" }) })
    try {
      for (let index = 1; index <= 3; index++) {
        await exhaustNativeCycle(h)
        await h.fail(`msg_cycle_${index}`)
        await until(() => h.synthetics.length === index)
        await h.repeatFailure()
        expect(h.synthetics).toHaveLength(index)
        expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "retrying", count: index * 10, parentID: parent })
      }
      expect(h.prompts).toEqual([])
      expect(h.trace.filter((entry) => entry === `retryCurrent:${child}`)).toHaveLength(3)
      expect(h.trace).not.toContain("retryPrevious")
      expect((await h.store.state(child)).attempts).toBe(0)
      for (const input of h.synthetics) {
        expect(input).toMatchObject({ sessionID: child, text: "", resume: true,
          metadata: { source: "request-controls", kind: "wake", wake: true, nativeRetry: true } })
        expect((await h.store.state(child)).wakeIDs).toContain(input.id!)
      }
    } finally { h.control.dispose() }
  })

  test("maxAttempts counts initial and retried requests across exhausted cycles", async () => {
    const h = await harness({ settings: nativeSettings({ mode: "immediate", maxAttempts: 15 }) })
    try {
      await exhaustNativeCycle(h)
      await h.fail("msg_first_cap") // Ten requests exhausted; wake admits request 11.
      await until(() => h.synthetics.length === 1)
      expect(await h.retry(2)).toEqual({ retry: true, delay: 0 }) // Request 12 is allowed.
      expect(await h.retry(5)).toEqual({ retry: true, delay: 0 }) // Request 15 is allowed.
      expect(await h.retry(6)).toEqual({ retry: false }) // Request 16 is outside the budget.
      await h.fail("msg_budget_exhausted")
      await h.repeatFailure()
      expect(h.synthetics).toHaveLength(1)
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted", trigger: "msg_budget_exhausted" })
    } finally { h.control.dispose() }
    const once = await harness({ settings: nativeSettings({ mode: "immediate", maxAttempts: 1 }) })
    try {
      expect(await once.retry(2)).toEqual({ retry: false })
      await once.fail("msg_no_retries")
      expect(once.synthetics).toEqual([])
    } finally { once.control.dispose() }
  })

  test("exponential delay continues its staircase across the bridge", async () => {
    const h = await harness({ settings: nativeSettings({ mode: "exponential", delayMs: 1 }) })
    try {
      for (let attempt = 2; attempt <= 10; attempt++)
        expect(await h.retry(attempt)).toEqual({ retry: true, delay: 2 ** (attempt - 2) })
      expect(await h.retry(11)).toEqual({ retry: false })
      await h.fail("msg_exponential_cap")
      await until(() => h.synthetics.length === 1)
      expect(await h.retry(2)).toEqual({ retry: true, delay: 2 ** 10 })
    } finally { h.control.dispose() }
  })

  test("connection failures without transport hooks still count physical attempts across cycles", async () => {
    const h = await harness({ settings: nativeSettings({ mode: "immediate", maxAttempts: 15 }) })
    try {
      for (let attempt = 2; attempt <= 10; attempt++) await h.retry(attempt)
      expect(await h.retry(11)).toEqual({ retry: false })
      await h.fail("msg_connection_cap")
      await until(() => h.synthetics.length === 1)
      expect(await h.retry(5)).toEqual({ retry: true, delay: 0 })
      expect(await h.retry(6)).toEqual({ retry: false })
      await h.fail("msg_connection_budget")
      expect(h.synthetics).toHaveLength(1)
    } finally { h.control.dispose() }
  })

  test("terminal 400, authentication, tool, and unclassified failures cannot inherit retry eligibility", async () => {
    for (const error of [
      { type: "provider.invalid-request", message: "invalid body", status: 400 },
      { type: "provider.authentication", message: "bad key", status: 401 },
      { type: "tool.error", message: "tool failed" },
      { type: "unknown", message: "unexpected execution failure" },
    ]) {
      const h = await harness({ settings: nativeSettings({ mode: "immediate" }) })
      try {
        await h.retry(2)
        expect(await h.retry(3, false, error)).toEqual({ retry: false })
        await h.fail("msg_ineligible", error)
        expect(h.trace).toEqual([])
        expect(h.synthetics).toEqual([])
      } finally { h.control.dispose() }
    }
    const h = await harness({ settings: nativeSettings({ mode: "immediate" }) })
    try {
      await h.retry(2, false)
      await h.fail("msg_never_eligible")
      expect(h.synthetics).toEqual([])
    } finally { h.control.dispose() }
  })

  test("matching autoContinue takes precedence over a native bridge and emits exactly one continuation", async () => {
    const h = await harness({ settings: { ...settings, nativeRetry: { mode: "immediate" } } })
    try {
      await exhaustNativeCycle(h)
      await h.fail("msg_explicit_rule")
      expect(h.prompts).toHaveLength(1)
      expect(h.synthetics).toEqual([])
      expect(h.trace).not.toContain("retryCurrent")
    } finally { h.control.dispose() }
  })

  test("native recovery suppresses parent reports before exact replay and synthetic admission finish", async () => {
    const replay = deferred<void>()
    const gate = deferred<void>()
    const h = await harness({ settings: nativeSettings({ mode: "immediate" }), retryCurrent: async () => { replay.resolve(); await gate.promise } })
    await exhaustNativeCycle(h)
    const running = h.fail("msg_native_pending")
    try {
      await replay.promise
      const event = context([report("native_child_failure"), checkpoint(wrapper("native_child_failure"))])
      await h.control.filterContext(event)
      expect(h.synthetics).toEqual([])
      expect(event.messages.map((message) => message.id)).toEqual(["msg_checkpoint"])
      expect(text(event)).not.toContain("native_child_failure")
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "retrying", count: 10 })
      gate.resolve()
      await until(() => h.synthetics.length === 1)
      await running
      expect(h.trace).toEqual([`retryCurrent:${child}`, "synthetic", "notify"])
    } finally { gate.resolve(); await running; h.control.dispose() }
  })

  test("pause vetoes eligible native retry and blocks terminal bridging", async () => {
    const h = await harness({ settings: nativeSettings({ mode: "immediate" }) })
    try {
      await h.store.update(child, (state) => ({ ...state, paused: true }))
      expect(await h.retry(2)).toEqual({ retry: false })
      await h.fail("msg_native_paused")
      expect(h.synthetics).toEqual([])
      expect(h.trace).toEqual([])
      expect((await h.store.state(child)).paused).toBe(true)
    } finally { h.control.dispose() }
  })

  test("pause, Stop, new input, success, and settings edits cancel a pending native replay", async () => {
    for (const action of ["pause", "stop", "prompt", "success", "settings"] as const) {
      const replay = deferred<void>()
      const gate = deferred<void>()
      const h = await harness({ settings: nativeSettings({ mode: "immediate" }), retryCurrent: async () => { replay.resolve(); await gate.promise } })
      await exhaustNativeCycle(h)
      const running = h.fail(`msg_cancel_${action}`)
      try {
        await replay.promise
        if (action === "pause") await h.store.update(child, (state) => ({ ...state, paused: true }))
        if (action === "stop") await h.interrupt()
        if (action === "prompt") await h.hook("prompt", promptEvent())
        if (action === "success") await h.succeed()
        if (action === "settings") await h.store.configure(nativeSettings({ mode: "default" }))
        gate.resolve()
        await running
        expect(h.synthetics).toEqual([])
        expect(h.notices).toEqual([])
        expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: action === "success" ? "succeeded" : "exhausted" })
        if (action === "pause") expect((await h.store.state(child)).paused).toBe(true)
      } finally { gate.resolve(); await running; h.control.dispose() }
    }
  })

  test("a long replay in one session does not block failure recovery in another", async () => {
    const gate = deferred<void>()
    const replay = deferred<void>()
    const other = "ses_other"
    const h = await harness({ settings: nativeSettings({ mode: "immediate" }), retryCurrent: async (id) => {
      if (id === child) { replay.resolve(); await gate.promise }
    } })
    const slow = (async () => {
      await exhaustNativeCycle(h)
      await h.fail("msg_slow_session")
    })()
    try {
      await replay.promise
      for (let attempt = 2; attempt <= 10; attempt++) await h.retry(attempt, true, original, other)
      expect(await h.retry(11, true, original, other)).toEqual({ retry: false })
      await h.fail("msg_fast_session", original, other)
      await until(() => h.synthetics.some((item) => item.sessionID === other))
      expect(h.synthetics.some((item) => item.sessionID === other)).toBe(true)
      expect(h.synthetics.some((item) => item.sessionID === child)).toBe(false)
    } finally { gate.resolve(); await slow; h.control.dispose() }
  })

  test("Stop during a long bridge backoff cancels promptly and cannot be resurrected by a delayed failure", async () => {
    const replayed = deferred<void>()
    const h = await harness({ settings: nativeSettings({ mode: "fixed", delayMs: 2_147_483_647 }), retryCurrent: async () => { replayed.resolve() } })
    await exhaustNativeCycle(h)
    const running = h.fail("msg_long_backoff")
    try {
      await replayed.promise
      await h.interrupt()
      await running
      await h.repeatFailure()
      expect(h.synthetics).toEqual([])
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted" })
      await h.hook("prompt", promptEvent())
      expect(await h.retry(2)).toEqual({ retry: true, delay: 2_147_483_647 })
    } finally { h.control.dispose(); await running }
  })

  test("a new manual input or successful step resets the native physical request budget", async () => {
    for (const action of ["prompt", "success"] as const) {
      const h = await harness({ settings: nativeSettings({ mode: "exponential", delayMs: 3, maxAttempts: 2 }) })
      try {
        expect(await h.retry(2)).toEqual({ retry: true, delay: 3 })
        expect(await h.retry(3)).toEqual({ retry: false })
        if (action === "prompt") await h.hook("prompt", promptEvent())
        else await h.succeed()
        expect(await h.retry(2)).toEqual({ retry: true, delay: 3 })
      } finally { h.control.dispose() }
    }
  })

  test("missing or failed exact replay is reported as a blocker instead of a fabricated unlimited retry", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      for (const withoutRetryCurrent of [true, false]) {
        const h = await harness({ settings: nativeSettings({ mode: "immediate" }), withoutRetryCurrent,
          retryCurrent: async () => { throw new Error("The exact failed request is unavailable") } })
        try {
          await exhaustNativeCycle(h)
          await h.fail("msg_no_exact_request")
          expect(h.synthetics).toEqual([])
          expect(h.prompts).toEqual([])
          expect(h.trace).not.toContain("retryPrevious")
          expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted" })
        } finally { h.control.dispose() }
      }
      expect(warn).toHaveBeenCalledWith("[request-controls] Recovery could not be admitted:", "Native retry continuation requires an exact failed-request capture (retryCurrent is unavailable)")
      expect(warn).toHaveBeenCalledWith("[request-controls] Recovery could not be admitted:", "The exact failed request is unavailable")
    } finally { warn.mockRestore() }
  })
})

describe("installed recovery lifecycle", () => {
  test("matches the original HTTP error before rewriting and recovers from a rewritten execution failure", async () => {
    const h = await harness()
    try {
      const body = '{"error":{"message":"busy: original provider failure"}}'
      const response = h.http(body, { status: 503, headers: { "content-length": "999", "content-encoding": "gzip", "x-provider": "keep" } })
      await h.hook("http.response", response)
      expect(await response.response.json()).toEqual({ error: { message: replacement } })
      expect(response.response.status).toBe(503)
      expect(response.response.headers.get("content-length")).toBeNull()
      expect(response.response.headers.get("content-encoding")).toBeNull()
      expect(response.response.headers.get("x-provider")).toBe("keep")
      expect(h.prompts).toEqual([])
      await h.fail("msg_http", { type: "provider", message: replacement })
      expect(h.prompts).toEqual([{ sessionID: child, text: "continue the original request", metadata: {
        source: "request-controls", recovery: true, trigger: "msg_http", originalError: body,
      } }])
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "retrying", count: 1,
        error: { type: "provider.http", message: body, status: 503, response: { body } } })
      expect(h.data.get("recovery-input/input_1")).toEqual({ sessionID: child, trigger: "msg_http" })
      expect(h.notices).toEqual([child])
    } finally { h.control.dispose() }
  })

  test("stream and WebSocket presentation rewrites preserve the raw error used for recovery", async () => {
    for (const transport of ["sse", "websocket"] as const) {
      const h = await harness()
      try {
        const frame = JSON.stringify({ type: "error", error: { message: original.message, code: "overloaded" } })
        if (transport === "sse") {
          const event = h.http(`data: ${frame}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
          await h.hook("http.response", event)
          const rewritten = await event.response.text()
          expect(rewritten).toContain(replacement)
          expect(rewritten).toContain("data: [DONE]")
          expect(rewritten).not.toContain(original.message)
        } else {
          const event: SessionHooks["experimental.ws.receive"] = { sessionID: child, agent: "build", model, kind: "primary", frame } as SessionHooks["experimental.ws.receive"]
          await h.hook("experimental.ws.receive", event)
          expect(JSON.parse(event.frame).error).toEqual({ message: replacement, code: "overloaded" })
        }
        await h.fail(`msg_${transport}`, { type: "provider", message: replacement })
        expect(h.prompts[0]).toMatchObject({ text: "continue the original request", metadata: { originalError: original.message } })
        expect(h.data.get(`recovery/${child}`)).toMatchObject({ error: { message: original.message, response: { body: frame } } })
      } finally { h.control.dispose() }
    }
  })

  test("auxiliary HTTP errors neither rewrite nor contaminate the next primary failure", async () => {
    const h = await harness()
    try {
      for (const kind of ["title", "compaction", "generate"] as const) {
        const event = h.http("busy: auxiliary", { status: 503 }, kind)
        await h.hook("http.response", event)
        expect(await event.response.text()).toBe("busy: auxiliary")
      }
      await h.fail("msg_unmatched", { type: "provider", message: "unrelated primary failure" })
      expect(h.prompts).toEqual([])
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted", error: { message: "unrelated primary failure" } })
    } finally { h.control.dispose() }
  })

  test("enforces maxAttempts across distinct failures and admits each duplicate trigger only once", async () => {
    const h = await harness()
    try {
      await h.fail("msg_first")
      await h.repeatFailure()
      expect(h.prompts).toHaveLength(1)
      expect((await h.store.state(child)).attempts).toBe(1)
      await h.fail("msg_second")
      await h.repeatFailure()
      expect(h.prompts).toHaveLength(2)
      expect((await h.store.state(child)).attempts).toBe(2)
      await h.fail("msg_exhausted")
      await h.repeatFailure()
      expect(h.prompts).toHaveLength(2)
      expect(h.notices).toEqual([child, child])
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ trigger: "msg_exhausted", phase: "exhausted", count: 2 })
    } finally { h.control.dispose() }
  })

  test("counts a recovery only after prompt acceptance, then increments exactly once", async () => {
    const gate = deferred<void>()
    const h = await harness({ admit: () => gate.promise })
    const running = h.fail("msg_pending")
    try {
      await h.entered
      const beforeAdmission = await h.store.state(child)
      expect(h.notices).toEqual([])
      gate.resolve()
      await h.notified
      await running
      await h.repeatFailure()
      expect(beforeAdmission.attempts).toBe(0)
      expect((await h.store.state(child)).attempts).toBe(1)
      expect(h.prompts).toHaveLength(1)
      expect(h.notices).toEqual([child])
    } finally { gate.resolve(); await running; h.control.dispose() }
  })

  test("a rejected prompt admission does not consume the last retry allowance", async () => {
    let admissions = 0
    const configured = structuredClone(settings)
    configured.rules[0].autoContinue.maxAttempts = 1
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const h = await harness({ settings: configured, admit: async () => { if (++admissions === 1) throw new Error("admission rejected") } })
    try {
      await h.fail("msg_rejected")
      const afterRejection = await h.store.state(child)
      const rejectedRecovery = structuredClone(h.data.get(`recovery/${child}`))
      expect(warn).toHaveBeenCalledWith("[request-controls] Recovery could not be admitted:", "admission rejected")
      expect(h.notices).toEqual([])
      expect(h.data.has("recovery-input/input_1")).toBe(false)
      await h.fail("msg_after_rejection")
      expect(afterRejection.attempts).toBe(0)
      expect(rejectedRecovery).toMatchObject({ phase: "exhausted", count: 0 })
      expect(h.prompts).toHaveLength(2)
      expect((await h.store.state(child)).attempts).toBe(1)
      expect(h.notices).toEqual([child])
    } finally { h.control.dispose(); warn.mockRestore() }
  })

  test("manual input resets the retry budget and clears an earlier raw transport error", async () => {
    const h = await harness()
    try {
      await h.hook("http.response", h.http("busy: stale transport error"))
      await h.fail("msg_before_manual", { type: "provider", message: replacement })
      expect((await h.store.state(child)).attempts).toBe(1)
      await h.hook("prompt", promptEvent())
      expect((await h.store.state(child)).attempts).toBe(0)
      await h.fail("msg_after_manual", { type: "provider", message: "not a matching error" })
      expect(h.prompts).toHaveLength(1)
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted", count: 0, error: { message: "not a matching error" } })
      await h.fail("msg_fresh")
      expect(h.prompts).toHaveLength(2)
      expect((await h.store.state(child)).attempts).toBe(1)
    } finally { h.control.dispose() }
  })

  test("successful completion clears raw transport errors and resets the retry budget", async () => {
    const h = await harness()
    try {
      await h.hook("http.response", h.http("busy: before success"))
      await h.fail("msg_before_success", { type: "provider", message: replacement })
      await h.succeed()
      expect((await h.store.state(child)).attempts).toBe(0)
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "succeeded" })
      await h.fail("msg_after_success", { type: "provider", message: "unrelated later failure" })
      expect(h.prompts).toHaveLength(1)
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted", error: { message: "unrelated later failure" } })
    } finally { h.control.dispose() }
  })

  test("retryPrevious completes before admitting a real recovery prompt in an unpaused session", async () => {
    const gate = deferred<void>()
    const rewinding = deferred<void>()
    const configured = structuredClone(settings)
    configured.rules[0].autoContinue.retryPrevious = true
    const h = await harness({ settings: configured, retryPrevious: async () => { rewinding.resolve(); await gate.promise } })
    const running = h.fail("msg_rewind")
    try {
      await rewinding.promise
      expect(h.prompts).toEqual([])
      expect(h.trace).toEqual(["retryPrevious"])
      gate.resolve()
      await h.notified
      await running
      expect(h.trace).toEqual(["retryPrevious", "prompt", "accepted", "notify"])
      expect(h.prompts[0]).toMatchObject({ text: "continue the original request", metadata: { recovery: true } })
      expect(await h.store.state(child)).toMatchObject({ paused: false, attempts: 1 })
    } finally { gate.resolve(); await running; h.control.dispose() }
  })

  test("a manually paused session blocks automatic continuation without spending attempts or rewinding", async () => {
    const configured = structuredClone(settings)
    configured.rules[0].autoContinue.retryPrevious = true
    const h = await harness({ settings: configured })
    try {
      await h.store.update(child, (state) => ({ ...state, paused: true, attempts: 1 }))
      await h.fail("msg_paused")
      await h.fail("msg_still_paused")
      expect(await h.store.state(child)).toMatchObject({ paused: true, attempts: 1 })
      expect(h.prompts).toEqual([])
      expect(h.notices).toEqual([])
      expect(h.trace).toEqual([])
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ trigger: "msg_still_paused", phase: "exhausted", count: 1 })
      const event = context([report("paused_failure")])
      await h.control.filterContext(event)
      expect(event.messages.map((message) => message.id)).toEqual(["paused_failure"])
    } finally { h.control.dispose() }
  })

  test("pausing during retryPrevious prevents admission and leaves the manual pause in place", async () => {
    const gate = deferred<void>()
    const rewinding = deferred<void>()
    const configured = structuredClone(settings)
    configured.rules[0].autoContinue.retryPrevious = true
    const h = await harness({ settings: configured, retryPrevious: async () => { rewinding.resolve(); await gate.promise } })
    const running = h.fail("msg_paused_during_rewind")
    try {
      await rewinding.promise
      expect(h.prompts).toEqual([])
      await h.store.update(child, (state) => ({ ...state, paused: true }))
      gate.resolve()
      await running
      expect(await h.store.state(child)).toMatchObject({ paused: true, attempts: 0 })
      expect(h.prompts).toEqual([])
      expect(h.notices).toEqual([])
      expect(h.trace).toEqual(["retryPrevious"])
      expect(h.data.get(`recovery/${child}`)).toMatchObject({ trigger: "msg_paused_during_rewind", phase: "exhausted", count: 0 })
    } finally { gate.resolve(); await running; h.control.dispose() }
  })

  test("suppresses child reports during admission and cleans checkpoints without hiding unrelated or successful reports", async () => {
    const gate = deferred<void>()
    const h = await harness({ admit: () => gate.promise })
    const running = h.fail("msg_child")
    try {
      await h.entered
      const wake = { ...Message.make({ id: "msg_wake", role: "user", content: "wake" }), metadata: { source: "request-controls", wake: true } }
      const event = context([wake, report("old_failure"), report("unrelated", "ses_other"), report("completed", child, "completed"),
        checkpoint(wrapper("old_failure"), wrapper("unrelated", "ses_other"), wrapper("completed", child, "completed"))])
      await h.control.filterContext(event)
      expect(event.messages.map((message) => message.id)).toEqual(["unrelated", "completed", "msg_checkpoint"])
      expect(text(event)).not.toContain("old_failure")
      expect(text(event)).toContain(wrapper("unrelated", "ses_other"))
      expect(text(event)).toContain(wrapper("completed", child, "completed"))
      expect(text(event)).toContain("<conversation-checkpoint>before")
      expect((await h.store.state(parent)).suppressReports).toEqual(["old_failure"])
      expect(h.data.get(`suppressed-child/${parent}/${child}`)).toBe(true)
    } finally { gate.resolve(); await running; h.control.dispose() }
  })

  test("successful suppression and checkpoint cleanup survive a storage reopen without re-admitting the failure", async () => {
    const h = await harness()
    try {
      await h.fail("msg_saved")
      await h.control.filterContext(context([report("old_failure")]))
      await h.succeed()
      const afterSuccess = context([report("old_failure"), checkpoint(wrapper("old_failure"))])
      await h.control.filterContext(afterSuccess)
      expect(afterSuccess.messages.map((message) => message.id)).toEqual(["msg_checkpoint"])
      expect(text(afterSuccess)).not.toContain("old_failure")
    } finally { h.control.dispose() }
    const reopened = await harness({ data: h.data, records: h.records })
    try {
      // Checkpoint-only context exercises durable child markers, not just IDs in this request.
      const onlyCheckpoint = context([checkpoint(wrapper("old_failure"), wrapper("other", "ses_other"))])
      await reopened.control.filterContext(onlyCheckpoint)
      expect(text(onlyCheckpoint)).not.toContain("old_failure")
      expect(text(onlyCheckpoint)).toContain(wrapper("other", "ses_other"))
      const delayed = context([report("old_failure"), report("delayed_failure")])
      await reopened.control.filterContext(delayed)
      expect(delayed.messages).toEqual([])
      expect((await reopened.store.state(parent)).suppressReports).toEqual(["old_failure", "delayed_failure"])
      expect(reopened.prompts).toEqual([])
      expect(reopened.notices).toEqual([])
    } finally { reopened.control.dispose() }
  })

  test("saved baselines preserve report provenance for recovery activated after restoration", async () => {
    const h = await harness()
    try {
      const captured = context([report("saved_failure"),
        checkpoint(wrapper("saved_failure"), wrapper("unrelated", "ses_other"))])
      await h.store.update(parent, (state) => ({ ...state, baseline: {
        captureID: "msg_saved_parent",
        originalMessageIDs: ["saved_failure", "msg_checkpoint"],
        document: documentFromContext(captured),
      } }))

      // Rebuild from persisted JSON, with no live report object/history to supply metadata.
      const restored = context([])
      applyBaseline(restored, await h.store.state(parent), [])
      expect(h.data.has(`recovery/${child}`)).toBe(false)
      expect(h.prompts).toEqual([])
      expect(restored.messages.map((message) => message.id)).toEqual(["saved_failure", "msg_checkpoint"])
      expect(restored.messages[0].metadata).toEqual({ source: "subagent", childID: child, state: "error" })
      expect(text(restored)).toContain(wrapper("saved_failure"))

      await h.fail("msg_recovery_after_restore")
      await h.control.filterContext(restored)
      expect(h.prompts).toHaveLength(1)
      expect(restored.messages.map((message) => message.id)).toEqual(["msg_checkpoint"])
      expect(text(restored)).not.toContain("saved_failure")
      expect(text(restored)).toContain(wrapper("unrelated", "ses_other"))
      expect(text(restored)).toContain("<conversation-checkpoint>before")
      expect((await h.store.state(parent)).suppressReports).toEqual(["saved_failure"])
    } finally { h.control.dispose() }
  })

  test("recovers a child discovered through a parent report when the execution-failed event was missed", async () => {
    const h = await harness()
    try {
      h.records.set(child, [failedMessage("msg_missed")])
      const event = context([report("missed_failure")])
      await h.control.filterContext(event)
      expect(event.messages).toEqual([])
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0].metadata).toMatchObject({ trigger: "msg_missed", recovery: true })
      await h.control.filterContext(context([report("missed_failure")]))
      expect(h.prompts).toHaveLength(1)
    } finally { h.control.dispose() }
  })

  test("later exhaustion stays visible while previously suppressed report IDs remain hidden after reopen", async () => {
    const h = await harness()
    try {
      await h.fail("msg_first")
      await h.control.filterContext(context([report("old_failure")]))
      await h.succeed()
    } finally { h.control.dispose() }
    const reopened = await harness({ data: h.data, records: h.records })
    try {
      await reopened.fail("msg_later_first")
      await reopened.fail("msg_later_second")
      await reopened.fail("msg_final")
      const event = context([report("old_failure"), report("final_failure")])
      await reopened.control.filterContext(event)
      expect(event.messages.map((message) => message.id)).toEqual(["final_failure"])
      expect((await reopened.store.state(parent)).suppressReports).toEqual(["old_failure"])
      expect(reopened.data.get(`recovery/${child}`)).toMatchObject({ phase: "exhausted", count: 2, trigger: "msg_final" })
      expect(reopened.prompts).toHaveLength(2)
    } finally { reopened.control.dispose() }
  })

  test("after reopen an exhausted child's final checkpoint report stays visible, but its old suppressed report does not", async () => {
    const h = await harness()
    try {
      await h.fail("msg_first")
      await h.control.filterContext(context([report("old_failure")]))
      await h.fail("msg_second")
      await h.fail("msg_final")
    } finally { h.control.dispose() }
    const reopened = await harness({ data: h.data, records: h.records })
    try {
      const event = context([report("old_failure"), report("final_failure"), checkpoint(wrapper("old_failure"), wrapper("final_failure"))])
      await reopened.control.filterContext(event)
      expect(event.messages.map((message) => message.id)).toEqual(["final_failure", "msg_checkpoint"])
      const checkpointText = text(context(event.messages.filter((message) => message.id === "msg_checkpoint")))
      expect(checkpointText).not.toContain("old_failure")
      expect(checkpointText).toContain(wrapper("final_failure"))
    } finally { reopened.control.dispose() }
  })

  test("tool errors are replaced for presentation without starting recovery; successful tool output is untouched", async () => {
    const h = await harness()
    try {
      const fields = { tool: "shell", codemode: false, sessionID: child, agent: "build", messageID: "msg_tool", id: "call_tool", input: {} } as Omit<ToolHooks["execute.after"], "status">
      const failed = { ...fields, status: "error", error: new ToolError({ message: original.message }) } as Extract<ToolHooks["execute.after"], { status: "error" }>
      await h.tool(failed)
      expect(failed.error).toBeInstanceOf(ToolError)
      expect(failed.error.message).toBe(replacement)
      const unmatched = { ...failed, error: new ToolError({ message: "unrelated tool failure" }) }
      const unchanged = unmatched.error
      await h.tool(unmatched)
      expect(unmatched.error).toBe(unchanged)
      const completed = { ...fields, status: "completed", result: { content: [{ type: "text", text: original.message }] } } as Extract<ToolHooks["execute.after"], { status: "completed" }>
      const output = structuredClone(completed.result)
      await h.tool(completed)
      expect(completed.result).toEqual(output)
      expect(h.prompts).toEqual([])
      expect(h.notices).toEqual([])
      expect((await h.store.state(child)).attempts).toBe(0)
      expect(h.data.has(`recovery/${child}`)).toBe(false)
      // A tool result must not become the raw error of an unrelated failed execution.
      await h.fail("msg_after_tool", { type: "provider", message: "unrelated execution failure" })
      expect(h.prompts).toEqual([])
    } finally { h.control.dispose() }
  })
})

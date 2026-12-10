import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import type { SessionContext, SessionCompaction, SessionGenerate } from "@opencode/plugin/promise/session"
import { z } from "zod"
import { decide, replaceFrame, stripReports, type Failure } from "./policy"
import { nativeRetryDecision } from "./retry"
import type { SessionState, Settings } from "./schema"

export interface RecoveryHost {
  settings(): Promise<Settings>
  state(sessionID: string): Promise<SessionState>
  update(sessionID: string, update: (state: SessionState) => SessionState): Promise<void>
  retryPrevious(sessionID: string): Promise<void>
  /** Prepare the exact failed pre-output request, without restoring files or rewinding a prior response. */
  retryCurrent?(sessionID: string, assistantMessageID?: string): Promise<void>
  notify(sessionID: string): Promise<void>
}

const Record = z.object({
  trigger: z.string(),
  phase: z.enum(["retrying", "succeeded", "exhausted"]),
  count: z.number().int().nonnegative(),
  error: z.object({ type: z.string(), message: z.string(), status: z.number().optional(), response: z.object({ body: z.string() }).optional() }),
  parentID: z.string().optional(),
})
type Record = z.infer<typeof Record>
const key = (id: string) => `recovery/${id}`

interface RetryCycle {
  offset: number
  physical: number
  lastAttempt: number
  eligible?: Failure
  forcedBoundary?: Failure
  blocked: boolean
}

// A later native retry decision can retain eligibility only for the same classified failure.
// Status-bearing errors can vary their message (e.g. a provider request ID) between attempts.
const sameFailure = (left: Failure, right: Failure) => left.type === right.type && left.status === right.status
  && (left.status !== undefined || left.message === right.message)
// Stay below 2.4.2's hard per-execution cap and own the terminal boundary while the host
// still explicitly approves the same failure. A fresh execution then carries the global budget.
const RETRY_BATCH_ATTEMPTS = 10

function wait(delay: number, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false)
    const finish = (ready: boolean) => { clearTimeout(timer); signal.removeEventListener("abort", cancel); resolve(ready) }
    const cancel = () => finish(false)
    const timer = setTimeout(() => finish(true), delay)
    signal.addEventListener("abort", cancel, { once: true })
  })
}

export async function installRecovery(ctx: Plugin.Context, host: RecoveryHost) {
  const controller = new AbortController()
  const raw = new Map<string, Failure>()
  const inFlight = new Map<string, { lifetime: AbortController, trigger: string, task: Promise<void> }>()
  const lifetimes = new Map<string, AbortController>()
  const cycles = new Map<string, RetryCycle>()
  const interrupted = new Set<string>()
  const lifetime = (id: string) => {
    let value = lifetimes.get(id)
    if (!value) { value = new AbortController(); lifetimes.set(id, value) }
    return value
  }
  const active = (id: string, value: AbortController) => !controller.signal.aborted && !value.signal.aborted && lifetimes.get(id) === value
  const cancel = (id: string) => {
    lifetimes.get(id)?.abort()
    lifetimes.delete(id)
    cycles.delete(id)
    raw.delete(id)
  }
  const cycle = (id: string) => {
    let value = cycles.get(id)
    if (!value) {
      value = { offset: 0, physical: 0, lastAttempt: 1, blocked: false }
      cycles.set(id, value)
    }
    return value
  }
  const read = async (id: string) => {
    const saved = Record.safeParse(await ctx.storage.get(key(id)))
    return saved.success ? saved.data : undefined
  }
  const save = (id: string, value: Record) => ctx.storage.set(key(id), value)

  async function recover(sessionID: string, error: Failure, terminalError: Failure, trigger: string, assistantMessageID: string | undefined, current: AbortController) {
    const previous = inFlight.get(sessionID)
    if (previous?.lifetime === current && previous.trigger === trigger) return previous.task
    const task = (async () => {
      const saved = await read(sessionID)
      if (!active(sessionID, current) || saved?.trigger === trigger) return
      const state = await host.state(sessionID)
      const decision = decide(await host.settings(), error, state.attempts)
      const session = await ctx.session.get({ sessionID })
      if (!active(sessionID, current)) return
      if (state.paused || !decision.retry || decision.prompt === undefined) {
        const pending = cycles.get(sessionID)
        const native = pending?.forcedBoundary && !pending.blocked && sameFailure(pending.forcedBoundary, terminalError)
          ? nativeRetryDecision(await host.settings(), pending.physical + 1, true) : undefined
        if (!state.paused && native?.retry && active(sessionID, current)) {
          // The same durable record also suppresses reports in the parent while the wake is being prepared.
          await save(sessionID, { trigger, phase: "retrying", count: pending!.physical, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
          if (!host.retryCurrent) throw new Error("Native retry continuation requires an exact failed-request capture (retryCurrent is unavailable)")
          await host.retryCurrent(sessionID, assistantMessageID)
          // Re-read controls after the asynchronous capture operation and after waiting: a manual
          // input, stop, pause, or settings edit must not admit a stale wake.
          const permitted = async () => {
            const settings = await host.settings()
            const state = await host.state(sessionID)
            return active(sessionID, current) && !state.paused
              && nativeRetryDecision(settings, pending!.physical + 1, true)?.retry === true
          }
          if (!await permitted() || !await wait(native.delay, current.signal) || !await permitted()) {
            if (active(sessionID, current)) await save(sessionID, { trigger, phase: "exhausted", count: pending!.physical, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
            return
          }
          const id = `msg_request-controls-native-retry-${crypto.randomUUID()}`
          const next: RetryCycle = { offset: pending!.physical, physical: pending!.physical, lastAttempt: 1, blocked: false }
          cycles.set(sessionID, next)
          // Mark before admission: context can run before synthetic() resolves. Synthetic
          // wakes bypass prompt admission and never create a persisted user prompt.
          await host.update(sessionID, (value) => active(sessionID, current) ? { ...value, wakeIDs: [...value.wakeIDs, id] } : value)
          if (!await permitted()) {
            if (active(sessionID, current)) await save(sessionID, { trigger, phase: "exhausted", count: pending!.physical, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
            return
          }
          await ctx.session.synthetic({ sessionID, id, text: "",
            metadata: { source: "request-controls", kind: "wake", wake: true, nativeRetry: true }, resume: true })
          await host.notify(sessionID)
          return
        }
        await save(sessionID, { trigger, phase: "exhausted", count: state.attempts, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
        return
      }
      // Persist the decision before wakeup. Parent filtering can now see recovery even before admission finishes.
      await save(sessionID, { trigger, phase: "retrying", count: state.attempts, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
      if (decision.rule?.autoContinue.retryPrevious) await host.retryPrevious(sessionID).catch(() => undefined)
      if (!active(sessionID, current)) return
      if ((await host.state(sessionID)).paused) {
        await save(sessionID, { trigger, phase: "exhausted", count: state.attempts, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
        return
      }
      // An explicit recovery rule owns a new logical request, independently of the native budget.
      cycles.delete(sessionID)
      const admitted = await ctx.session.prompt({
        sessionID, text: decision.prompt,
        metadata: { source: "request-controls", recovery: true, trigger, originalError: error.message },
      })
      if (!active(sessionID, current)) return
      await host.update(sessionID, (value) => ({ ...value, attempts: state.attempts + 1 }))
      await save(sessionID, { trigger, phase: "retrying", count: state.attempts + 1, error, ...(session.parentID ? { parentID: session.parentID } : {}) })
      await ctx.storage.set(`recovery-input/${admitted.id}`, { sessionID, trigger })
      await host.notify(sessionID)
    })().catch(async (error: unknown) => {
      if (active(sessionID, current)) {
        cycles.delete(sessionID)
        const saved = await read(sessionID)
        if (saved) await save(sessionID, { ...saved, phase: "exhausted" })
      }
      console.warn("[request-controls] Recovery could not be admitted:", error instanceof Error ? error.message : String(error))
    }).finally(() => { if (inFlight.get(sessionID)?.task === task) inFlight.delete(sessionID) })
    inFlight.set(sessionID, { lifetime: current, trigger, task })
    return task
  }

  async function terminal(sessionID: string, error: Failure) {
    if (interrupted.has(sessionID) || controller.signal.aborted) return
    const current = lifetime(sessionID)
    const history = await ctx.session.context({ sessionID })
    if (!active(sessionID, current)) return
    const message = history.findLast((item) => item.type === "assistant" && item.error !== undefined)
    await recover(sessionID, raw.get(sessionID) ?? error, error, message?.id ?? `failure:${error.type}:${error.message}`, message?.id, current)
  }

  await ctx.session.hook("prompt", async (event) => {
    if (event.metadata?.source === "request-controls") return
    cancel(event.sessionID)
    interrupted.delete(event.sessionID)
    const saved = await read(event.sessionID)
    if (saved?.phase === "retrying") await save(event.sessionID, { ...saved, phase: "exhausted" })
    await host.update(event.sessionID, (state) => ({ ...state, attempts: 0 }))
  })

  await ctx.session.hook("retry", async (event) => {
    const current = lifetime(event.sessionID)
    raw.set(event.sessionID, raw.get(event.sessionID) ?? event.error)
    const pending = cycle(event.sessionID)
    const proposed = event.decision.retry
    interrupted.delete(event.sessionID)
    // The public retry hook reports the physical request under consideration. It is the
    // authoritative count; transport hooks are not used because WebSocket providers may
    // send multiple frames for one physical request.
    pending.physical = Math.max(pending.physical, pending.offset + event.attempt - 1)
    const eligible = proposed
      || (!!pending.eligible && event.attempt > pending.lastAttempt && sameFailure(pending.eligible, event.error))
    pending.eligible = eligible ? event.error : undefined
    pending.lastAttempt = event.attempt
    const settings = await host.settings()
    const decision = nativeRetryDecision(settings, pending.physical + 1, eligible)
    if (!decision) return
    const state = await host.state(event.sessionID)
    if (!active(event.sessionID, current) || state.paused || !decision.retry) {
      pending.blocked = true
      event.decision = { retry: false }
      return
    }
    // Preserve a host terminal decision. If it is a hard cap after an eligible cycle,
    // only the terminal execution event may bridge it with an exact request replay.
    if (proposed && decision.retry && event.attempt >= RETRY_BATCH_ATTEMPTS + 1) {
      pending.forcedBoundary = event.error
      event.decision = { retry: false }
      return
    }
    if (proposed) event.decision = decision
  })

  await ctx.session.hook("http.response", async (event) => {
    if (event.kind !== "primary") return
    const settings = await host.settings()
    if (!settings.enabled || settings.rules.length === 0) return
    if (!event.response.ok) {
      const body = await event.response.clone().text()
      const error = { type: "provider.http", message: body, status: event.response.status, response: { body } }
      const decision = decide(settings, error, (await host.state(event.sessionID)).attempts)
      raw.set(event.sessionID, error)
      if (decision.replacement !== undefined) {
        const headers = new Headers(event.response.headers)
        headers.delete("content-length")
        headers.delete("content-encoding")
        headers.set("content-type", "application/json")
        event.response = new Response(JSON.stringify({ error: { message: decision.replacement } }), {
          status: event.response.status, statusText: event.response.statusText, headers,
        })
      }
      return
    }
    if (!event.response.body || !event.response.headers.get("content-type")?.includes("text/event-stream")) return
    const decoder = new TextDecoder()
    const encoder = new TextEncoder()
    let buffered = ""
    const line = (value: string) => value.startsWith("data:")
      ? `data: ${replaceFrame(value.slice(5).trim(), settings, (error) => raw.set(event.sessionID, error))}` : value
    const body = event.response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        buffered += decoder.decode(chunk, { stream: true })
        const lines = buffered.split("\n")
        buffered = lines.pop() ?? ""
        if (lines.length) output.enqueue(encoder.encode(lines.map(line).join("\n") + "\n"))
      },
      flush(output) {
        buffered += decoder.decode()
        if (buffered) output.enqueue(encoder.encode(line(buffered)))
      },
    }))
    event.response = new Response(body, { status: event.response.status, headers: event.response.headers })
  })

  await ctx.session.hook("experimental.ws.receive", async (event) => {
    if (event.kind !== "primary") return
    event.frame = replaceFrame(event.frame, await host.settings(), (error) => raw.set(event.sessionID, error))
  })

  await ctx.tool.hook("execute.after", async (event) => {
    if (event.status !== "error") return
    const decision = decide(await host.settings(), { type: "tool.error", message: event.error.message }, 0)
    // Ordinary tool failures are model-visible results, not failed executions: rewrite only.
    if (decision.replacement !== undefined) event.error = new ToolError({ message: decision.replacement })
  })

  const run = async () => {
    for await (const event of ctx.event.subscribe({
      types: ["session.execution.failed"], signal: controller.signal,
    })) {
      // Backoff and capture are session-local work. Keep draining the shared event stream so
      // one slow provider cannot block recoveries for every other session.
      void terminal(event.data.sessionID, event.data.error).catch((error: unknown) => {
        console.warn("[request-controls] Recovery could not be admitted:", error instanceof Error ? error.message : String(error))
      })
    }
  }
  // Keep cancellation independent of the failure consumer: it may be waiting for a
  // capture or a long backoff and must still observe Stop and successful completion.
  const lifecycle = async () => {
    for await (const event of ctx.event.subscribe({
      types: ["session.execution.interrupted", "session.step.ended"], signal: controller.signal,
    })) {
      if (event.type === "session.execution.interrupted") interrupted.add(event.data.sessionID)
      cancel(event.data.sessionID)
      const saved = await read(event.data.sessionID)
      if (saved?.phase === "retrying") await save(event.data.sessionID, { ...saved, phase: event.type === "session.step.ended" ? "succeeded" : "exhausted" })
      if (event.type === "session.step.ended") await host.update(event.data.sessionID, (state) => ({ ...state, attempts: 0 }))
    }
  }
  void run().catch((error: unknown) => {
    if (!controller.signal.aborted) console.warn("[request-controls] Recovery event stream stopped:", error)
  })
  void lifecycle().catch((error: unknown) => {
    if (!controller.signal.aborted) console.warn("[request-controls] Recovery lifecycle stream stopped:", error)
  })

  return {
    cancelPending: cancel,
    cancelAllPending() { for (const id of new Set([...lifetimes.keys(), ...cycles.keys()])) cancel(id) },
    async filterContext(event: SessionContext | SessionCompaction | SessionGenerate) {
      const state = await host.state(event.sessionID)
      const suppressed = new Set(state.suppressReports)
      const children = new Set<string>()
      const blocks = new Set<string>()
      const remember = (block: string) => { blocks.add(block) }
      const kept = []
      for (const message of event.messages) {
        if (message.metadata?.source === "request-controls" && message.metadata.wake === true) continue
        if (message.metadata?.source === "subagent" && message.metadata.state === "error"
          && typeof message.metadata.childID === "string") {
          const child = message.metadata.childID
          let recovery = await read(child)
          if (!recovery) {
            const history = await ctx.session.context({ sessionID: child })
            const failed = history.findLast((item) => item.type === "assistant" && item.error !== undefined)
            if (failed?.type === "assistant" && failed.error) await terminal(child, failed.error)
            recovery = await read(child)
          }
          if (recovery?.phase === "retrying" || recovery?.phase === "succeeded" || (message.id && suppressed.has(message.id))) {
            if (message.id) suppressed.add(message.id)
            if (recovery?.phase !== "exhausted") children.add(child)
            await ctx.storage.set(`suppressed-child/${event.sessionID}/${child}`, true)
            for (const part of message.content) if (part.type === "text") stripReports(part.text, new Set([child]), blocks, remember)
            continue
          }
        }
        if (message.id && suppressed.has(message.id)) continue
        kept.push(message)
      }
      // Active recoveries suppress newly arriving wrappers. Persist the exact removed blocks
      // so later exhaustion can expose its final report without resurrecting earlier failures.
      let cursor: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: "recovery/", after: cursor, limit: 100 })
        for (const entry of page.entries) {
          const parsed = Record.safeParse(entry.value)
          if (parsed.success && parsed.data.parentID === event.sessionID && parsed.data.phase !== "exhausted") {
            children.add(entry.key.slice("recovery/".length))
          }
        }
        cursor = page.next
      } while (cursor)
      cursor = undefined
      do {
        const prefix = `suppressed-block/${event.sessionID}/`
        const page = await ctx.storage.scan({ prefix, after: cursor, limit: 100 })
        for (const entry of page.entries) if (typeof entry.value === "string") blocks.add(entry.value)
        cursor = page.next
      } while (cursor)
      event.messages = kept.map((message) => {
        if (message.role !== "user") return message
        return { ...message, content: message.content.map((part) => part.type === "text" && part.text.includes("<conversation-checkpoint>")
          ? { ...part, text: stripReports(part.text, children, blocks, remember) } : part) }
      })
      for (const block of blocks) {
        const hash = createHash("sha256").update(block).digest("hex")
        await ctx.storage.set(`suppressed-block/${event.sessionID}/${hash}`, block)
      }
      if (suppressed.size !== state.suppressReports.length) {
        await host.update(event.sessionID, (current) => ({ ...current, suppressReports: [...suppressed] }))
      }
    },
    dispose() { controller.abort(); for (const id of lifetimes.keys()) cancel(id) },
  }
}

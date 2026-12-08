import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import type { SessionContext, SessionCompaction, SessionGenerate } from "@opencode/plugin/promise/session"
import { z } from "zod"
import { decide, replaceFrame, stripReports, type Failure } from "./policy"
import type { SessionState, Settings } from "./schema"

export interface RecoveryHost {
  settings(): Promise<Settings>
  state(sessionID: string): Promise<SessionState>
  update(sessionID: string, update: (state: SessionState) => SessionState): Promise<void>
  retryPrevious(sessionID: string): Promise<void>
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

export async function installRecovery(ctx: Plugin.Context, host: RecoveryHost) {
  const controller = new AbortController()
  const raw = new Map<string, Failure>()
  const inFlight = new Map<string, Promise<void>>()
  const read = async (id: string) => {
    const saved = Record.safeParse(await ctx.storage.get(key(id)))
    return saved.success ? saved.data : undefined
  }
  const save = (id: string, value: Record) => ctx.storage.set(key(id), value)

  async function recover(sessionID: string, error: Failure, trigger: string) {
    const previous = inFlight.get(sessionID)
    if (previous) return previous
    const task = (async () => {
      const saved = await read(sessionID)
      if (saved?.trigger === trigger) return
      const state = await host.state(sessionID)
      const decision = decide(await host.settings(), error, state.attempts)
      const session = await ctx.session.get({ sessionID })
      if (state.paused || !decision.retry || decision.prompt === undefined) {
        await save(sessionID, { trigger, phase: "exhausted", count: state.attempts, error, parentID: session.parentID })
        return
      }
      // Persist the decision before wakeup. Parent filtering can now see recovery even before admission finishes.
      await save(sessionID, { trigger, phase: "retrying", count: state.attempts, error, parentID: session.parentID })
      if (decision.rule?.autoContinue.retryPrevious) await host.retryPrevious(sessionID).catch(() => undefined)
      if ((await host.state(sessionID)).paused) {
        await save(sessionID, { trigger, phase: "exhausted", count: state.attempts, error, parentID: session.parentID })
        return
      }
      const admitted = await ctx.session.prompt({
        sessionID, text: decision.prompt,
        metadata: { source: "request-controls", recovery: true, trigger, originalError: error.message },
      })
      await host.update(sessionID, (current) => ({ ...current, attempts: state.attempts + 1 }))
      await save(sessionID, { trigger, phase: "retrying", count: state.attempts + 1, error, parentID: session.parentID })
      await ctx.storage.set(`recovery-input/${admitted.id}`, { sessionID, trigger })
      await host.notify(sessionID)
    })().catch(async (error: unknown) => {
      const saved = await read(sessionID)
      if (saved) await save(sessionID, { ...saved, phase: "exhausted" })
      console.warn("[request-controls] Recovery could not be admitted:", error instanceof Error ? error.message : String(error))
    }).finally(() => { if (inFlight.get(sessionID) === task) inFlight.delete(sessionID) })
    inFlight.set(sessionID, task)
    return task
  }

  async function terminal(sessionID: string, error: Failure) {
    const history = await ctx.session.context({ sessionID })
    const message = history.findLast((item) => item.type === "assistant" && item.error !== undefined)
    await recover(sessionID, raw.get(sessionID) ?? error, message?.id ?? `failure:${error.type}:${error.message}`)
  }

  await ctx.session.hook("prompt", async (event) => {
    if (event.metadata?.source === "request-controls") return
    raw.delete(event.sessionID)
    await host.update(event.sessionID, (state) => ({ ...state, attempts: 0 }))
  })

  await ctx.session.hook("retry", (event) => { raw.set(event.sessionID, raw.get(event.sessionID) ?? event.error) })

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
      types: ["session.execution.failed", "session.step.ended"], signal: controller.signal,
    })) {
      if (event.type === "session.execution.failed") {
        await terminal(event.data.sessionID, event.data.error)
        continue
      }
      raw.delete(event.data.sessionID)
      const saved = await read(event.data.sessionID)
      if (saved?.phase === "retrying") await save(event.data.sessionID, { ...saved, phase: "succeeded" })
      await host.update(event.data.sessionID, (state) => ({ ...state, attempts: 0 }))
    }
  }
  void run().catch((error: unknown) => {
    if (!controller.signal.aborted) console.warn("[request-controls] Recovery event stream stopped:", error)
  })

  return {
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
    dispose() { controller.abort() },
  }
}

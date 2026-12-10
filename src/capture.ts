import type { OpenCodeEvent, SessionMessageInfo } from "@opencode/client"
import { isDeepStrictEqual } from "node:util"
import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionHttpRequest, SessionPrompt, SessionWebSocketSend } from "@opencode/plugin/promise/session"
import { Controls, HISTORY_REQUIRED } from "./rpc"
import { Capture, type Document, type InheritedSection, type SessionState, type WireRequest } from "./schema"
import { reconstructCapture } from "./history"
import { appendAssistant, applyBaseline, contextCursor, documentFromContext, isWake, json, validateDocument } from "./context"
import { createStore } from "./store"

export interface Snapshots {
  capture(): Promise<string>
  restore(tree: string): Promise<void>
}

export interface CaptureOptions {
  snapshots?: Snapshots
  /** Runs before recording so wire capture includes the parent's option-removal rewrite. */
  httpRequest?(event: SessionHttpRequest, document: Document): Promise<void> | void
  webSocketSend?(event: SessionWebSocketSend, document: Document): Promise<void> | void
  filterContext?(event: SessionContext): Promise<void> | void
  /** Invalidate pending automatic recoveries before a manual pause or resume. */
  cancelRecovery?(sessionID: string): void
  /** Invalidate pending recovery work after a settings change. */
  cancelRecoveries?(): void
  /** Errors here are operational diagnostics, never replacement model prompts. */
  onError?(error: unknown): void
}

type Terminal = Extract<OpenCodeEvent, { type: "session.step.ended" | "session.step.failed" }>
type Started = Extract<OpenCodeEvent, { type: "session.step.started" }>
export type StepEvent = Started | Terminal

interface Step {
  discarded?: boolean
  sessionID: string
  assistantMessageID?: string
  created: number
  model: Capture["model"]
  request: Document
  originalMessageIDs: string[]
  historyIDs: string[]
  coveredHistoryIDs: string[]
  wire: WireRequest[]
  beforeTree?: string
  afterTree?: string
  after?: Promise<void>
  snapshotError?: string
  terminal?: Terminal
  nextDocument?: Document
  saved?: Capture
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

type Checkpoint = Extract<SessionMessageInfo, { type: "compaction", status: "completed" }>

function hasCheckpoint(messages: readonly unknown[], checkpoint: Checkpoint): boolean {
  const window = checkpoint.native?.messages
  const plain = (value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value
    const { metadata, ...message } = json(value) as Record<string, ReturnType<typeof json>>
    return message
  }
  if (Array.isArray(window)) {
    if (!window.length) return false
    const expected = window.map(plain)
    const actual = messages.map(plain)
    return actual.some((_, index) => expected.every((message, offset) => isDeepStrictEqual(message, actual[index + offset])))
  }
  return messages.some((message) => message !== null && typeof message === "object" &&
    !Array.isArray(message) && "id" in message && message.id === checkpoint.id)
}

/** Bound consumption by the raw hook, including anonymous chronological system/tool messages. */
function coveredHistory(messages: SessionContext["messages"], records: SessionMessageInfo[]) {
  const ids = new Set(messages.flatMap((message) => message.id ? [message.id] : []))
  const calls = new Set(messages.filter((message) => message.role === "tool").flatMap((message) => message.content.map((part) => part.id)))
  const cutoff = records.findLastIndex((record) => ids.has(record.id) ||
    (record.type === "system" && messages.some((message) => message.role === "system" && message.content.length === 1 &&
      message.content[0].type === "text" && message.content[0].text === record.text)) ||
    (record.type === "assistant" && record.content.some((part) => part.type === "tool" && calls.has(part.id))) ||
    (record.type === "compaction" && record.status === "completed" && hasCheckpoint(messages, record)))
  return records.slice(0, cutoff + 1)
}

/** Only raised if a cancelled hook's JS promise unwinds after the runtime abandoned it. */
export class PausedError extends Error {
  constructor() { super("Request controls paused this session"); this.name = "RequestControlsPaused" }
}

export async function installCapture(ctx: Plugin.Context, options: CaptureOptions = {}) {
  const store = createStore(ctx.storage)
  const sessions = new Map<string, Step[]>()
  const current = new Map<string, Step>()
  const discarded = new Map<string, Set<string>>()
  const abort = new AbortController()
  const registrations: Array<{ dispose(): Promise<void> }> = []
  const jobs = new Set<Promise<unknown>>()
  const gates = new Map<string, Set<() => void>>()
  let disposed = false
  const blocked = async (sessionID: string): Promise<never> => {
    let wake: (() => void) | undefined
    const refreshed = async () => {
      // A resume can overtake the asynchronous state read that led here. Do not strand a
      // stale waiter after resume/dispose has already released the previous generation.
      if (disposed || !(await store.state(sessionID)).paused) wake?.()
    }
    await new Promise<void>((resolve) => {
      wake = resolve
      const waiters = gates.get(sessionID) ?? new Set<() => void>()
      waiters.add(resolve)
      gates.set(sessionID, waiters)
      void refreshed().catch(resolve)
    })
    if (wake) gates.get(sessionID)?.delete(wake)
    throw new PausedError()
  }
  const release = (sessionID: string) => {
    for (const resolve of gates.get(sessionID) ?? []) resolve()
    gates.delete(sessionID)
  }
  let filterContext = options.filterContext
  const report = (error: unknown) => options.onError?.(error)
  const track = <T>(job: Promise<T>): Promise<T> => {
    jobs.add(job)
    void job.finally(() => jobs.delete(job)).catch(() => {})
    return job
  }
  const history = (sessionID: string) => ctx.session.context({ sessionID })
  let emit: ((sessionID: string) => Promise<void>) | undefined
  const notify = async (sessionID: string) => { await emit?.(sessionID) }
  const update = async (sessionID: string, transform: (state: SessionState) => SessionState | void): Promise<void> => {
    await store.update(sessionID, transform)
  }

  const snapshot = async (step: Step, side: "beforeTree" | "afterTree") => {
    if (!options.snapshots) return
    try { step[side] = await options.snapshots.capture() }
    catch (error) { step.snapshotError = [step.snapshotError, errorText(error)].filter(Boolean).join("; ") }
  }
  const afterSnapshot = (step: Step) => step.after ??= snapshot(step, "afterTree")

  const remember = async (document: Document, state: SessionState, records: SessionMessageInfo[], sessionID: string, covered = records) => {
    if (!state.baseline) return
    const checkpoint = records.findLast((record): record is Checkpoint => record.type === "compaction" && record.status === "completed")
    if (checkpoint && !state.baseline.originalMessageIDs.includes(checkpoint.id) &&
      !hasCheckpoint(document.messages, checkpoint)) return
    const cursor = contextCursor(document, records)
    const consumed = new Set(covered.map((record) => record.id))
    cursor.originalMessageIDs = cursor.originalMessageIDs.filter((id) => consumed.has(id))
    const expected = JSON.stringify(state.baseline)
    await update(sessionID, (current) => {
      // A concurrent Save or newer context owns the cursor; never overwrite its edit.
      if (current.baseline && JSON.stringify(current.baseline) === expected) current.baseline.cursor = cursor
    })
  }

  const onCompaction = async (event: SessionCompaction) => {
    const state = await store.state(event.sessionID)
    const records = await history(event.sessionID)
    applyBaseline(event, state, records)
    await filterContext?.(event)
    // Keep the old cursor until the core has written its completed summary. onContext
    // adopts that compacted transcript before applying the baseline again.
  }

  const persist = async (step: Step, records?: SessionMessageInfo[]) => {
    if (step.discarded || !step.terminal || !step.assistantMessageID) return
    const entries = records ?? await history(step.sessionID)
    const message = entries.find((entry) => entry.id === step.assistantMessageID)
    if (!message || message.type !== "assistant") throw new Error("Completed assistant is not present in public session context")
    await afterSnapshot(step)
    if (step.discarded) return
    const cutoff = entries.findIndex((entry) => entry.id === step.assistantMessageID)
    const capture = Capture.parse({
      id: step.assistantMessageID,
      sessionID: step.sessionID,
      assistantMessageID: step.assistantMessageID,
      created: step.created,
      model: step.model,
      status: step.terminal.type === "session.step.failed" ? "failed" : "completed",
      ...(step.terminal.type === "session.step.failed" ? { error: step.terminal.data.error.message } : {}),
      filesAvailable: step.beforeTree !== undefined && step.afterTree !== undefined,
      document: step.nextDocument ?? appendAssistant(step.request, message),
      wire: step.wire,
      originalMessageIDs: entries.slice(0, cutoff + 1).map((entry) => entry.id),
      ...(step.beforeTree === undefined ? {} : { beforeTree: step.beforeTree }),
      ...(step.afterTree === undefined ? {} : { afterTree: step.afterTree }),
      ...(step.snapshotError === undefined ? {} : { snapshotError: step.snapshotError }),
    })
    await store.put(capture, step.request)
    if (step.discarded) return
    step.saved = capture
    const state = await store.state(step.sessionID)
    if (state.baseline?.cursor && JSON.stringify(state.baseline.cursor.document) === JSON.stringify(step.request)) {
      // Completion covers this assistant, but cannot jump over input missing from its request.
      const covered = new Set(step.coveredHistoryIDs)
      const prefix = entries.slice(0, cutoff)
      if (prefix.every((entry) => covered.has(entry.id)))
        await remember(capture.document, state, entries.slice(0, cutoff + 1), step.sessionID)
    }
    await notify(step.sessionID)
  }

  const onContext = async (event: SessionContext) => {
    const incoming = event.messages.slice()
    let state = await store.state(event.sessionID)
    if (state.paused) return blocked(event.sessionID)
    const records = await history(event.sessionID)
    const baseline = state.baseline
    const covered = coveredHistory(incoming, records)
    if (baseline) {
      const source = baseline.cursor ?? baseline
      const original = new Set(source.originalMessageIDs)
      const checkpoint = records.findLast((record): record is Checkpoint => record.type === "compaction" && record.status === "completed")
      const completedCompaction = checkpoint !== undefined && !original.has(checkpoint.id)
      const originalWasReplaced = source.originalMessageIDs.some((id) => !records.some((record) => record.id === id))
      const liveCheckpoint = checkpoint && hasCheckpoint(incoming, checkpoint)
      // An older hook can finish after background compaction. Its transcript and the public
      // history then describe different windows: never label old content with the new IDs.
      // Also repair cursors written by that race in earlier versions (checkpoint consumed,
      // but its replay window is absent from the cursor and the selected saved edit).
      const staleCursor = checkpoint && baseline.cursor && original.has(checkpoint.id) &&
        !hasCheckpoint(source.document.messages, checkpoint) && !baseline.originalMessageIDs.includes(checkpoint.id)
      if (liveCheckpoint && ((completedCompaction && originalWasReplaced) || staleCursor)) {
        // Native compaction has replaced part of the edited conversation window. Keep the
        // selected document for Edit/Fork, but advance its effective cursor to the summary
        // so future requests do not restore the full pre-compaction transcript.
        const effective = documentFromContext(event)
        const cursor = contextCursor(validateDocument({ ...source.document,
          messages: effective.messages.filter((message) => !isWake(message, state.wakeIDs)) }), records)
        const coveredIDs = new Set(covered.map((record) => record.id))
        cursor.originalMessageIDs = cursor.originalMessageIDs.filter((id) => coveredIDs.has(id))
        const expected = JSON.stringify(baseline)
        await update(event.sessionID, (current) => {
          if (current.baseline && JSON.stringify(current.baseline) === expected) current.baseline.cursor = cursor
        })
        state = await store.state(event.sessionID)
      }
    }
    applyBaseline(event, state, records)
    await filterContext?.(event)
    const document = documentFromContext(event)
    if (state.baseline && !state.baseline.inherit?.includes("options")) document.options = structuredClone(state.baseline.document.options)
    const consumed = new Set([...((state.baseline?.cursor ?? state.baseline)?.originalMessageIDs ?? []),
      ...covered.map((record) => record.id)])
    const coverage = records.filter((record) => consumed.has(record.id))
    await remember(document, state, records, event.sessionID, coverage)
    const groups = sessions.get(event.sessionID) ?? []
    const ids = records.map((record) => record.id)

    // Event consumers run asynchronously. Read the projected history as well, so a new context
    // cannot accidentally donate its request or wire attempts to the preceding completed step.
    for (const step of groups) {
      if (!step.assistantMessageID) {
        const known = new Set(groups.flatMap((item) => item.assistantMessageID ? [item.assistantMessageID] : []))
        const assistant = records.find((entry) => entry.type === "assistant" &&
          !step.historyIDs.includes(entry.id) && !known.has(entry.id))
        if (assistant) step.assistantMessageID = assistant.id
      }
      const assistantID = step.assistantMessageID
      if (!assistantID) continue
      const record = records.find((entry) => entry.id === assistantID)
      if (record?.type !== "assistant" || record.time.completed === undefined) continue
      await afterSnapshot(step)
      const index = event.messages.findIndex((message) => message.id === assistantID)
      if (index >= 0) {
        let end = index + 1
        while (event.messages[end]?.role === "tool") end++
        step.nextDocument = validateDocument({ ...document, messages: document.messages.slice(0, end), options: step.request.options })
        if (step.terminal) await persist(step, records)
      }
    }

    const lastAssistant = records.findLast((record) => record.type === "assistant")
    const pendingID = lastAssistant?.type === "assistant" && lastAssistant.time.completed === undefined ? lastAssistant.id : undefined
    let step = pendingID ? groups.find((item) => item.assistantMessageID === pendingID) : undefined
    // Initial connection failures may not publish Started until the retry decision. Identical
    // history and an unbound preceding request identify that same logical step without timing guesses.
    step ??= groups.findLast((item) => !item.terminal && !item.assistantMessageID &&
      (item.historyIDs.join("\0") === ids.join("\0") || pendingID !== undefined))
    if (step) {
      if (pendingID) step.assistantMessageID = pendingID
      step.request = document
      step.coveredHistoryIDs = coverage.map((record) => record.id)
    } else {
      step = { sessionID: event.sessionID, created: Date.now(), model: Capture.shape.model.parse(json(event.model)),
        request: document, originalMessageIDs: ids, historyIDs: ids, coveredHistoryIDs: coverage.map((record) => record.id), wire: [] }
      groups.push(step)
      sessions.set(event.sessionID, groups)
      await snapshot(step, "beforeTree")
    }
    current.set(event.sessionID, step)
    // Pause/save can arrive during the public context read or snapshot operation.
    if ((await store.state(event.sessionID)).paused) return blocked(event.sessionID)
  }

  const eventStep = (event: StepEvent): Step | undefined => {
    if (discarded.get(event.data.sessionID)?.has(event.data.assistantMessageID)) return undefined
    const groups = sessions.get(event.data.sessionID) ?? []
    let step = groups.find((item) => item.assistantMessageID === event.data.assistantMessageID)
    step ??= groups.find((item) => !item.assistantMessageID && !item.originalMessageIDs.includes(event.data.assistantMessageID))
    if (!step) return undefined // Activation was mid-step: do not fabricate a prospective capture.
    step.assistantMessageID = event.data.assistantMessageID
    if (event.type === "session.step.started") {
      step.created = event.data.started
      step.model = { ...event.data.model }
    }
    return step
  }
  const handleEvent = async (event: StepEvent) => {
    const step = eventStep(event)
    if (!step || event.type === "session.step.started") return
    step.terminal = event
    await persist(step)
  }

  const onHttp = async (event: SessionHttpRequest) => {
    if (event.kind !== "primary") return
    const step = current.get(event.sessionID)
    if (!step) return
    if ((await store.state(event.sessionID)).paused) return blocked(event.sessionID)
    await options.httpRequest?.(event, step.request)
    const body = event.request.body === null ? "" : await event.request.clone().text()
    step.wire.push({ transport: "http", at: Date.now(), body })
  }
  const onWebSocket = async (event: SessionWebSocketSend) => {
    if (event.kind !== "primary") return
    const step = current.get(event.sessionID)
    if (!step) return
    if ((await store.state(event.sessionID)).paused) return blocked(event.sessionID)
    await options.webSocketSend?.(event, step.request)
    step.wire.push({ transport: "websocket", at: Date.now(), body: event.frame })
  }

  const pause = async (sessionID: string) => {
    options.cancelRecovery?.(sessionID)
    await update(sessionID, (state) => { state.paused = true })
    // Published promise hooks use interruptible Effect.promise. Do not await the gate here:
    // interrupt its owning runtime fiber first, then release the abandoned JS closure.
    await ctx.session.interrupt({ sessionID, resume: false })
    release(sessionID)
    await notify(sessionID)
    return { sessionID, paused: true }
  }
  const prune = async (sessionID: string, selectedID: string) => {
    const records = await history(sessionID)
    const keep = new Set([...records.map((record) => record.id), selectedID])
    const retired = discarded.get(sessionID) ?? new Set<string>()
    const groups = sessions.get(sessionID) ?? []
    for (const step of groups) {
      if (step.assistantMessageID && keep.has(step.assistantMessageID)) continue
      step.discarded = true
      if (step.assistantMessageID) retired.add(step.assistantMessageID)
    }
    sessions.set(sessionID, groups.filter((step) => !step.discarded))
    if (current.get(sessionID)?.discarded) current.delete(sessionID)
    for (const id of await store.prune(sessionID, [...keep], selectedID)) retired.add(id)
    discarded.set(sessionID, retired)
  }
  const save = async (sessionID: string, captureID: string, document: Document, inherit?: InheritedSection[]) => {
    const validated = validateDocument(document)
    const capture = await store.get(sessionID, captureID)
    await pause(sessionID)
    await update(sessionID, (state) => {
      state.baseline = { captureID, document: validated, originalMessageIDs: capture.originalMessageIDs,
        ...(capture.provenance === "history" ? { inherit: inherit ?? capture.inherit ?? [] } : {}) }
      state.attempts = 0
    })
    await prune(sessionID, captureID)
    await notify(sessionID)
    return { sessionID, paused: true }
  }
  const rewind = async (sessionID: string, assistantMessageID: string) => {
    await pause(sessionID)
    const records = await history(sessionID)
    const selected = records.find((record) => record.id === assistantMessageID && record.type === "assistant")
    if (!selected) throw new Error("The selected assistant is no longer in the conversation")
    // GUI has already committed the native history cutoff. A later edited
    // baseline would resurrect discarded messages, so drop it for native rewind.
    if (records.at(-1)?.id !== assistantMessageID) throw new Error("Commit the conversation cutoff before clearing its request baseline")
    await update(sessionID, (state) => {
      delete state.baseline
      state.attempts = 0
    })
    await prune(sessionID, assistantMessageID)
    await notify(sessionID)
    return { sessionID, paused: true }
  }
  const latest = async (sessionID: string) => (await store.all(sessionID))[0]
  const retryCurrent = async (sessionID: string, expectedAssistantMessageID?: string) => {
    const records = await history(sessionID)
    const failed = records.findLast((record) => record.type === "assistant")
    if (failed?.type !== "assistant" || !failed.error) throw new Error("No failed model request is available to retry")
    if (expectedAssistantMessageID !== undefined && failed.id !== expectedAssistantMessageID)
      throw new Error("The failed request changed before it could be retried")
    if (failed.content.some((part) => part.type !== "text" || part.text.length > 0))
      throw new Error("The failed request already produced output; automatic replay would repeat it")
    const cutoff = records.findIndex((record) => record.id === failed.id)
    if (records.slice(cutoff + 1).some((record) => record.type === "user"))
      throw new Error("New input superseded the failed request")
    // Execution-failed can be consumed before the capture subscriber persists the step.
    // Its in-memory pre-output request is already available at the context hook.
    const step = (sessions.get(sessionID) ?? []).findLast((item) => !item.discarded && item.assistantMessageID === failed.id)
      ?? current.get(sessionID)
    const request = step && !step.discarded && (!step.assistantMessageID || step.assistantMessageID === failed.id)
      ? step.request : await store.request(sessionID, failed.id)
    if (!request) throw new Error("The failed model request was not captured")
    const cursor = { document: request, originalMessageIDs: records.slice(0, cutoff + 1).map((record) => record.id) }
    await update(sessionID, (state) => {
      if (state.paused) throw new Error("The session is paused")
      // Keep the selected edit and inheritance intact; only advance the effective
      // context past this failed output. No tools or file snapshots are replayed.
      if (state.baseline) state.baseline.cursor = cursor
      else state.baseline = { captureID: failed.id, ...cursor, inherit: ["system", "tools", "options"] }
    })
  }
  const retryPrevious = async (sessionID: string) => {
    // Recovery's separate event subscriber can run before our terminal event is consumed.
    // Prefer the in-memory request with a durably completed assistant in that case.
    const records = await history(sessionID)
    const groups = sessions.get(sessionID) ?? []
    const latestStep = groups.findLast((item) => records.some((record) =>
      record.type === "assistant" && record.time.completed !== undefined && record.id === item.assistantMessageID))
    const latestRecord = latestStep && records.find((record) => record.id === latestStep.assistantMessageID)
    // Retry the previous response's pre-output request, without mutating native history.
    const previousStep = latestRecord?.type === "assistant" && latestRecord.error !== undefined
      ? groups.slice(0, groups.indexOf(latestStep!)).findLast((item) => records.some((record) =>
        record.id === item.assistantMessageID && record.type === "assistant" && record.time.completed !== undefined && !record.error))
      : undefined
    const step = previousStep ?? latestStep
    const saved = await store.all(sessionID)
    const failed = saved[0]?.status === "failed" ? saved[0] : undefined
    const prior = failed && saved.find((item) => item.status === "completed" && item.created < failed.created)
    const capture = step ? undefined : prior || saved[0]
    let request = step?.request ?? (capture && await store.request(sessionID, capture.id))
    const captureID = step?.assistantMessageID ?? capture?.id
    if (!request || !captureID) throw new Error("The original request is unavailable")
    // A newly saved/forked overlay is authoritative even when the preceding capture was
    // recorded before that edit. Rewind within the effective latest request; never restore
    // an older system/tools/options snapshot that would undo the user's deletions.
    if ((await store.state(sessionID)).baseline) {
      const effective = latestStep?.request ?? (saved[0] && await store.request(sessionID, saved[0].id))
      if (effective) {
        const previous = effective.messages.findLastIndex((message) => message !== null &&
          typeof message === "object" && !Array.isArray(message) && message.role === "assistant")
        request = previous < 0 ? effective : validateDocument({ ...effective, messages: effective.messages.slice(0, previous) })
      }
    }
    const index = records.findIndex((record) => record.id === captureID)
    // Cut off through the failed/latest response as well. Otherwise replies removed by
    // rewind would immediately be appended back as "newer" history on the next request.
    const cutoff = latestStep?.assistantMessageID
      ? records.findIndex((record) => record.id === latestStep.assistantMessageID)
      : failed ? records.findIndex((record) => record.id === failed.assistantMessageID) : index
    const originalMessageIDs = cutoff >= 0 ? records.slice(0, cutoff + 1).map((record) => record.id)
      : capture!.originalMessageIDs
    const beforeTree = step?.beforeTree ?? capture?.beforeTree
    if (beforeTree && options.snapshots) {
      try { await options.snapshots.restore(beforeTree) }
      catch (error) { report(error) } // Recovery explicitly promises best-effort file rewind.
    }
    await update(sessionID, (state) => {
      state.baseline = { captureID, document: request, originalMessageIDs }
    })
  }
  const resume = async (sessionID: string) => {
    options.cancelRecovery?.(sessionID)
    const id = `msg_request-controls-wake-${crypto.randomUUID()}`
    // A new user message might already be sitting in the paused gate. Cancel that execution,
    // then admit exactly one synthetic wake, rather than releasing two concurrent calls.
    await ctx.session.interrupt({ sessionID, resume: false })
    release(sessionID)
    // Mark before enqueueing, since the context hook may run before synthetic() returns.
    await update(sessionID, (state) => { state.paused = false; state.wakeIDs.push(id) })
    release(sessionID)
    try {
      await ctx.session.synthetic({ sessionID, id, text: "", description: "Resume request controls",
        metadata: { source: "request-controls", kind: "wake", wake: true }, resume: true })
    } catch (error) {
      await update(sessionID, (state) => { state.paused = true })
      throw error
    }
    await notify(sessionID)
    return { sessionID, paused: false }
  }

  const onPrompt = async (event: SessionPrompt) => {
    // Recovery prompts must respect the pause. A user submitting a new prompt
    // explicitly continues the edited conversation with that input as its wake.
    if (event.metadata?.source === "request-controls" || !(await store.state(event.sessionID)).paused) return
    await ctx.session.interrupt({ sessionID: event.sessionID, resume: false })
    release(event.sessionID)
    await update(event.sessionID, (state) => { state.paused = false })
    release(event.sessionID)
    await notify(event.sessionID)
  }

  registrations.push(await ctx.session.hook("prompt", onPrompt))
  registrations.push(await ctx.session.hook("context", onContext))
  registrations.push(await ctx.session.hook("http.request", onHttp))
  registrations.push(await ctx.session.hook("experimental.ws.send", onWebSocket))
  const rpc = await ctx.rpc.register(Controls, {
    list: async ({ sessionID, includeBaseline }) => ({ captures: await store.list(sessionID), state: await store.state(sessionID, includeBaseline) }),
    get: async ({ sessionID, captureID, includeWire }) => store.get(sessionID, captureID, includeWire),
    reconstruct: async ({ sessionID, assistantMessageID, history: transcript }, { error }) => {
      await ctx.session.get({ sessionID })
      const existing = await store.find(sessionID, assistantMessageID, false)
      if (existing) return existing
      // Most selections are in the active context. Ask the GUI for a paginated
      // prefix only when the selected assistant is absent (e.g. before compaction).
      let records: readonly unknown[]
      if (transcript === undefined) {
        const context = await history(sessionID)
        if (!context.some((record) => record.id === assistantMessageID && record.type === "assistant"))
          return error(HISTORY_REQUIRED, HISTORY_REQUIRED, {})
        records = context
      } else records = transcript
      const capture = reconstructCapture(sessionID, assistantMessageID, records)
      await store.put(capture)
      return capture
    },
    validate: async ({ sessionID, captureID, document }) => {
      await ctx.session.get({ sessionID })
      if (!await store.find(sessionID, captureID, false)) throw new Error("Request capture not found in this session")
      validateDocument(document)
      return { valid: true as const }
    },
    pause: async ({ sessionID }) => pause(sessionID),
    save: async ({ sessionID, captureID, document, inherit }) => save(sessionID, captureID, document, inherit),
    restoreFiles: async ({ sessionID, captureID }) => {
      const capture = await store.get(sessionID, captureID)
      if (!capture.afterTree || !options.snapshots) throw new Error("No file snapshot is available for this step")
      await pause(sessionID)
      await options.snapshots.restore(capture.afterTree)
      return { restored: true }
    },
    rewind: async ({ sessionID, assistantMessageID }) => rewind(sessionID, assistantMessageID),
    fork: async ({ sessionID, captureID, targetSessionID }) => {
      const capture = await store.get(sessionID, captureID)
      // GUI performs the public native fork. We only attach its edited baseline; source is untouched.
      if (targetSessionID === sessionID) throw new Error("Fork target must differ from the source session")
      await pause(targetSessionID)
      const records = await history(targetSessionID)
      const source = await store.state(sessionID)
      const document = source.baseline?.captureID === captureID ? source.baseline.document : capture.document
      const inherit = source.baseline?.captureID === captureID ? source.baseline.inherit : capture.inherit
      await update(targetSessionID, (state) => {
        state.baseline = { captureID, document, originalMessageIDs: records.map((entry) => entry.id), ...(inherit ? { inherit } : {}) }
        state.attempts = 0
      })
      await notify(targetSessionID)
      return { sessionID: targetSessionID, paused: true }
    },
    resume: async ({ sessionID }) => resume(sessionID),
    settings: async () => store.settings(),
    configure: async (input) => {
      const settings = await store.configure(input)
      options.cancelRecoveries?.()
      await rpc.events.emit("settingsUpdated", {})
      return settings
    },
  })
  emit = (sessionID) => rpc.events.emit("updated", { sessionID })
  registrations.push(rpc)
  const consume = track((async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: ["session.step.started", "session.step.ended", "session.step.failed"], signal: abort.signal,
      })) {
        if (abort.signal.aborted) break
        try { await handleEvent(event) } catch (error) { report(error) }
      }
    } catch (error) { if (!abort.signal.aborted) report(error) }
  })())

  return {
    store, settings: store.settings, state: store.state, update, retryCurrent, retryPrevious, notify, latest,
    setContextFilter(filter: CaptureOptions["filterContext"]) { filterContext = filter },
    pause, save, resume,
    /** Deterministic lifecycle entry points also make integration tests independent of global module mocks. */
    onPrompt, onContext, onCompaction, onHttp, onWebSocket, handleEvent,
    async dispose() {
      disposed = true
      abort.abort()
      for (const sessionID of gates.keys()) release(sessionID)
      await Promise.all(registrations.map((registration) => registration.dispose()))
      await consume
      await Promise.allSettled(jobs)
    },
  }
}

export type CaptureController = Awaited<ReturnType<typeof installCapture>>

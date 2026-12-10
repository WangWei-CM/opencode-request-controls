import { describe, expect, test } from "bun:test"
import { Media, Message } from "@opencode/ai/effect"
import type { SessionMessageInfo } from "@opencode/client"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { applyBaseline, documentFromContext, json, validateDocument } from "../src/context"
import { reconstructCapture } from "../src/history"
import { defaultSessionState, type Capture, type SessionState } from "../src/schema"

const sessionID = "ses_history"
const model = { providerID: "test", id: "model" }
type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
const user = (id = "msg_user", text = "original prompt"): Extract<SessionMessageInfo, { type: "user" }> => ({
  id, type: "user", text, time: { created: 1 },
})
const assistant = (id = "msg_selected", text = "selected answer"): Assistant => ({
  id, type: "assistant", agent: "build", model, content: [{ type: "text", text }],
  time: { created: 2, completed: 3 }, finish: "stop",
})
const toolAssistant = (id = "msg_selected"): Assistant => ({
  ...assistant(id), finish: "tool-calls",
  content: [
    { type: "reasoning", text: "inspect the file", native: { signature: "reasoning-proof" } },
    { type: "text", text: "Reading the selected file" },
    { type: "tool", id: "call_selected", name: "read", time: { created: 2, ran: 2, completed: 3 },
      state: { status: "completed", input: { path: "selected.txt" }, content: [{ type: "text", text: "selected file contents" }] } },
  ],
})
const checkpoint = (id: string, summary: string) => ({
  id, type: "compaction" as const, status: "completed" as const, reason: "auto" as const,
  summary, time: { created: 4 },
} satisfies SessionMessageInfo)
const context = (messages: SessionContext["messages"]): SessionContext => ({
  sessionID, agent: "build", model, messages,
  system: [{ type: "text", text: "current injected system" }],
  tools: { read: { description: "current executable tool", input: { type: "object", properties: { path: { type: "string" } } } } },
  options: { temperature: 0.9, maxTokens: 900 },
} as unknown as SessionContext)
const baseline = (capture: Capture): SessionState => structuredClone({
  ...defaultSessionState,
  baseline: {
    captureID: capture.id, originalMessageIDs: capture.originalMessageIDs,
    document: capture.document, inherit: capture.inherit,
  },
})

describe("history capture reconstruction", () => {
  test("keeps the selected assistant's reasoning, tool call and result, but nothing after its boundary", () => {
    const selected = { ...toolAssistant(), metadata: { source: "subagent", task: "inspect" } }
    const records = [user(), selected, user("msg_future_user", "future prompt"), assistant("msg_future_assistant", "future answer")]
    const before = structuredClone(records)
    const capture = reconstructCapture(sessionID, selected.id, records)

    expect(capture.originalMessageIDs).toEqual(["msg_user", "msg_selected"])
    expect(capture.document.messages).toMatchObject([
      { id: "msg_user", role: "user", content: [{ type: "text", text: "original prompt" }] },
      { id: selected.id, role: "assistant", metadata: selected.metadata, content: [
        { type: "reasoning", text: "inspect the file", providerMetadata: { test: { signature: "reasoning-proof" } } },
        { type: "text", text: "Reading the selected file" },
        { type: "tool-call", id: "call_selected", name: "read", input: { path: "selected.txt" } },
      ] },
      { role: "tool", metadata: selected.metadata, content: [
        { type: "tool-result", id: "call_selected", name: "read", result: { type: "text", value: "selected file contents" } },
      ] },
    ])
    expect(capture.document.messages).toHaveLength(3)
    expect(JSON.stringify(capture.document)).not.toContain("future")
    expect(records).toEqual(before)
  })

  test("does not decode or inspect records after the selected assistant", () => {
    const prefix = [user(), assistant()]
    const future = { id: "msg_future", type: "assistant", content: null }
    const unread = { get id(): string { throw new Error("Future record must not be inspected") } }
    expect(reconstructCapture(sessionID, "msg_selected", [...prefix, future, unread]))
      .toEqual(reconstructCapture(sessionID, "msg_selected", prefix))
  })

  test("still validates every record through the selected assistant", () => {
    const histories: unknown[][] = [
      [null, assistant()],
      [{ ...user(), text: 123 }, assistant()],
      [user(), { ...assistant(), content: null }],
    ]
    for (const records of histories)
      expect(() => reconstructCapture(sessionID, "msg_selected", records)).toThrow()
  })

  test("marks reconstructed data as history without claiming wire bodies or file snapshots", () => {
    const selected: Assistant = {
      ...assistant(), snapshot: { start: "tree_original_start", end: "tree_original_end", files: ["selected.txt"] },
    }
    const capture = reconstructCapture(sessionID, selected.id, [user(), selected])

    expect(capture).toMatchObject({
      id: selected.id, sessionID, assistantMessageID: selected.id, created: selected.time.created,
      model, status: "completed", provenance: "history", filesAvailable: false,
      inherit: ["system", "tools", "options"], wire: [],
    })
    expect(capture.document).toMatchObject({ version: 1, system: [], tools: {}, options: {} })
    expect(capture.beforeTree).toBeUndefined()
    expect(capture.afterTree).toBeUndefined()
    expect(capture.snapshotError).toBeUndefined()
    expect(capture.error).toBeUndefined()
  })

  test("preserves user skill text, text and directory attachments, media bytes and structured metadata", () => {
    const image = Buffer.from([1, 2, 255]).toString("base64")
    const prompt = {
      ...user(),
      skills: [
        { id: "review", name: "Review", text: "Review every attached file" },
        { id: "not-loaded", name: "Not loaded" },
      ],
      files: [
        { mime: "text/plain", source: { type: "inline" as const }, name: "notes.txt", description: "Review notes",
          data: Buffer.from("keep this text\n第二行", "utf8").toString("base64") },
        { mime: "application/x-directory", source: { type: "uri" as const, uri: "file:///workspace/src" },
          data: Buffer.from("index.ts\nhelper.ts").toString("base64") },
        { mime: "image/png", source: { type: "inline" as const }, name: "diagram.png", data: image },
      ],
      metadata: { source: "subagent", recovery: true, parent: { sessionID: "ses_parent", taskID: "task_review" } },
    } satisfies SessionMessageInfo
    const capture = reconstructCapture(sessionID, "msg_selected", [prompt, assistant()])

    expect(capture.document.messages[0]).toEqual(json({
      ...Message.make({ id: prompt.id, role: "user", content: [
        Message.text("Review every attached file"),
        Message.text("original prompt"),
        Message.text("Attached file: notes.txt\nReview notes\nkeep this text\n第二行"),
        Message.text("Attached directory: file:///workspace/src\n\nindex.ts\nhelper.ts"),
        { type: "media", media: Media.base64(image, "image/png"), filename: "diagram.png" },
      ] }),
      metadata: prompt.metadata,
    }))
    expect(capture.document.messages).toHaveLength(2)
  })

  test("omits control wakes while preserving recovery prompts and standalone skill metadata", () => {
    const recovery = { ...user("msg_recovery", "continue with the fix"), metadata: { source: "request-controls", recovery: true } }
    const skill: SessionMessageInfo = {
      id: "msg_skill", type: "skill", skill: "review", name: "Review", text: "standalone skill instructions",
      metadata: { source: "skill", name: "review" }, time: { created: 1 },
    }
    const records: SessionMessageInfo[] = [
      { ...user("msg_wake_kind", "hidden wake kind"), metadata: { source: "request-controls", kind: "wake" } },
      { ...user("msg_wake_legacy", "hidden legacy wake"), metadata: { source: "request-controls", wake: true } },
      recovery, skill, assistant(),
    ]
    const capture = reconstructCapture(sessionID, "msg_selected", records)

    expect(capture.document.messages).toMatchObject([
      { id: recovery.id, role: "user", metadata: recovery.metadata, content: [{ type: "text", text: recovery.text }] },
      { id: skill.id, role: "user", metadata: skill.metadata, content: [{ type: "text", text: skill.text }] },
      { id: "msg_selected", role: "assistant" },
    ])
    expect(capture.document.messages).toHaveLength(3)
    expect(JSON.stringify(capture.document)).not.toContain("hidden")
    // Filtered control records still belong to the consumed historical boundary.
    expect(capture.originalMessageIDs).toEqual(records.map((record) => record.id))
  })

  test("reconstructs an old step before compaction without importing a later summary", () => {
    const oldUser = user("msg_old_user", "uncompacted original prompt")
    const oldAssistant = toolAssistant("msg_old_assistant")
    const capture = reconstructCapture(sessionID, oldAssistant.id, [
      oldUser, oldAssistant,
      checkpoint("msg_later_checkpoint", "future summary of the selected step"),
      user("msg_later_user", "post-compaction input"), assistant("msg_later_assistant", "post-compaction answer"),
    ])

    expect(capture.originalMessageIDs).toEqual([oldUser.id, oldAssistant.id])
    expect(capture.document.messages).toMatchObject([
      { id: oldUser.id, role: "user", content: [{ type: "text", text: oldUser.text }] },
      { id: oldAssistant.id, role: "assistant" },
      { role: "tool", content: [{ type: "tool-result", id: "call_selected" }] },
    ])
    expect(capture.document.messages).toHaveLength(3)
    expect(JSON.stringify(capture.document)).not.toContain("future summary")
    expect(JSON.stringify(capture.document)).not.toContain("post-compaction")
  })

  test("starts at the latest completed summary before selection, not an older or future checkpoint", () => {
    const latest = checkpoint("msg_latest_checkpoint", "latest retained summary")
    const running: SessionMessageInfo = {
      id: "msg_running_checkpoint", type: "compaction", status: "running", reason: "manual",
      summary: "unfinished summary", time: { created: 5 },
    }
    const records: SessionMessageInfo[] = [
      user("msg_raw_user", "discarded raw history"), assistant("msg_raw_assistant", "discarded raw answer"),
      checkpoint("msg_old_checkpoint", "obsolete summary"), user("msg_middle_user", "superseded prompt"),
      latest, user("msg_current_user", "current prompt"), running, assistant(),
      checkpoint("msg_future_checkpoint", "future summary"),
    ]
    const capture = reconstructCapture(sessionID, "msg_selected", records)

    expect(capture.document.messages).toEqual([
      json(Message.make({ id: latest.id, role: "user", content: "<conversation-checkpoint>\n<summary>\nlatest retained summary\n</summary>\n</conversation-checkpoint>" })),
      json(Message.make({ id: "msg_current_user", role: "user", content: "current prompt" })),
      json(Message.make({ id: "msg_selected", role: "assistant", content: "selected answer" })),
    ])
    expect(capture.originalMessageIDs).toEqual(records.slice(0, -1).map((record) => record.id))
  })

  test("uses a completed checkpoint's native replacement window instead of its display summary", () => {
    const window = [
      json(Message.make({ id: "msg_retained_user", role: "user", content: "provider-retained context" })),
      json(Message.make({ id: "msg_retained_assistant", role: "assistant", content: "provider-retained response" })),
    ]
    const compacted = { ...checkpoint("msg_native_checkpoint", "display-only summary"), native: { messages: window } }
    const capture = reconstructCapture(sessionID, "msg_selected", [
      user("msg_discarded", "discarded original"), compacted, assistant(),
    ])

    expect(capture.document.messages).toEqual([
      ...window, json(Message.make({ id: "msg_selected", role: "assistant", content: "selected answer" })),
    ])
    expect(capture.originalMessageIDs).toEqual(["msg_discarded", compacted.id, "msg_selected"])
    expect(JSON.stringify(capture.document)).not.toContain("display-only summary")
    expect(JSON.stringify(capture.document)).not.toContain("discarded original")
  })

  test("preserves a failed step's error and completed tool result without replaying its unfinished tail", () => {
    const selected: Assistant = {
      ...toolAssistant(), error: { type: "provider", message: "raw provider failure" },
    }
    selected.content.push({ type: "text", text: "unfinished failure tail" })
    const capture = reconstructCapture(sessionID, selected.id, [user(), selected])

    expect(capture.status).toBe("failed")
    expect(capture.error).toBe("raw provider failure")
    expect(capture.document.messages).toMatchObject([
      { role: "user" }, { role: "assistant" },
      { role: "tool", content: [{ type: "tool-result", id: "call_selected", result: { type: "text", value: "selected file contents" } }] },
    ])
    expect(JSON.stringify(capture.document)).not.toContain("unfinished failure tail")
  })

  test("rejects a missing assistant boundary even when another record has that ID", () => {
    const histories: SessionMessageInfo[][] = [[], [user(), assistant("msg_other")], [user("msg_missing"), assistant("msg_other")]]
    for (const records of histories) {
      expect(() => reconstructCapture(sessionID, "msg_missing", records)).toThrow("The selected assistant is no longer in the conversation")
    }
  })
})

describe("history baseline inheritance", () => {
  test("inherits the current system, tools and options while replacing messages with the edited history", () => {
    const records = [user(), toolAssistant()]
    const state = baseline(reconstructCapture(sessionID, "msg_selected", records))
    const edited = json({
      ...Message.make({ id: "msg_user", role: "user", content: "edited historical prompt" }),
      metadata: { source: "subagent", recovery: true, parent: { sessionID: "ses_parent" } },
    })
    state.baseline!.document.messages = [edited]
    const before = structuredClone(state)
    const event = context([
      Message.make({ id: "msg_user", role: "user", content: "original prompt" }),
      Message.make({ id: "msg_selected", role: "assistant", content: "stale selected answer" }),
    ])
    const current = { system: event.system, tools: event.tools, options: event.options }

    applyBaseline(event, state, records)

    expect(event.system).toBe(current.system)
    expect(event.tools).toBe(current.tools)
    expect(event.options).toBe(current.options)
    expect(documentFromContext(event)).toEqual(validateDocument(json({ version: 1, ...current, messages: [edited] })))
    expect(state).toEqual(before)
  })

  test.each(["system", "tools", "options"] as const)("inherits only the explicitly selected %s section", (section) => {
    const records = [user(), assistant()]
    const state = baseline(reconstructCapture(sessionID, "msg_selected", records))
    state.baseline!.inherit = [section]
    const event = context([Message.make({ id: "msg_user", role: "user", content: "stale prompt" })])
    const current = documentFromContext(event)

    applyBaseline(event, state, records)

    expect(documentFromContext(event)).toEqual({
      ...state.baseline!.document,
      system: section === "system" ? current.system : [],
      tools: section === "tools" ? current.tools : {},
      options: section === "options" ? current.options : {},
    })
  })

  test.each(["empty", "omitted"] as const)("does not resurrect explicitly emptied sections after inheritance is %s", (mode) => {
    const records = [user(), assistant()]
    const state = baseline(reconstructCapture(sessionID, "msg_selected", records))
    const inherited = context([])
    applyBaseline(inherited, state, records)
    expect(inherited.system).not.toEqual([])
    expect(inherited.tools).not.toEqual({})
    expect(inherited.options).not.toEqual({})

    if (mode === "empty") state.baseline!.inherit = []
    else delete state.baseline!.inherit
    state.baseline!.document = {
      version: 1, system: [], tools: {}, options: {},
      messages: [json(Message.make({ id: "msg_user", role: "user", content: "only the saved edit" }))],
    }
    const saved = structuredClone(state)
    for (let attempt = 0; attempt < 2; attempt++) {
      const event = context([Message.make({ id: "msg_user", role: "user", content: "original prompt" })])
      applyBaseline(event, state, records)
      expect(documentFromContext(event)).toEqual(state.baseline!.document)
    }
    expect(state).toEqual(saved)
  })

  test("keeps inheritance when a cursor advances messages and appends only fresh input", () => {
    const records = [user(), assistant()]
    const state = baseline(reconstructCapture(sessionID, "msg_selected", records))
    const cursorUser = user("msg_cursor_user", "already consumed fresh input")
    const cursorMessage = json(Message.make({ id: cursorUser.id, role: "user", content: cursorUser.text }))
    state.baseline!.cursor = {
      originalMessageIDs: [...state.baseline!.originalMessageIDs, cursorUser.id],
      document: { ...state.baseline!.document, messages: [cursorMessage] },
    }
    const fresh = user("msg_fresh", "new input after the cursor")
    const freshMessage = Message.make({ id: fresh.id, role: "user", content: fresh.text })
    const event = context([
      Message.make({ id: "msg_user", role: "user", content: "original prompt" }),
      Message.make({ id: cursorUser.id, role: "user", content: cursorUser.text }), freshMessage,
    ])
    const current = { system: event.system, tools: event.tools, options: event.options }

    applyBaseline(event, state, [...records, cursorUser, fresh])

    expect(documentFromContext(event)).toEqual(validateDocument(json({ version: 1, ...current, messages: [cursorMessage, json(freshMessage)] })))
    expect(state.baseline!.document.messages).toHaveLength(2)
  })
})

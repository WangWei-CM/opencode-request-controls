import { describe, expect, test } from "bun:test"
import { Media, Message } from "@opencode/ai/effect"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { SessionMessageInfo } from "@opencode/client"
import { applyBaseline, appendAssistant, contextCursor, documentFromContext, json, validateDocument } from "../src/context"
import { defaultSessionState, type Document, type SessionState } from "../src/schema"

const user = (id: string, text = id): SessionMessageInfo => ({ id, type: "user", text, time: { created: 1 } })
const context = (messages: SessionContext["messages"]): SessionContext => ({
  sessionID: "ses_test", agent: "build", model: { providerID: "test", id: "model" },
  system: [{ type: "text", text: "injected system" }], messages,
  tools: { unwanted: { description: "unwanted", input: {} } }, options: { temperature: 0.9, maxTokens: 900 },
} as unknown as SessionContext)
const base: Document = { version: 1, system: [], messages: [], tools: {}, options: {} }
const baseline = (originalMessageIDs: string[], document = base) => ({
  ...structuredClone(defaultSessionState), baseline: { captureID: "msg_previous", originalMessageIDs, document },
})
const assistant = (): Extract<SessionMessageInfo, { type: "assistant" }> => ({
  id: "msg_answer", type: "assistant", agent: "build", model: { providerID: "test", id: "model" },
  content: [
    { type: "reasoning", text: "reasoning", native: { signature: "proof" } },
    { type: "text", text: "Run test" },
    { type: "tool", id: "call_1", name: "shell", time: { created: 1, ran: 2, completed: 3 },
      state: { status: "completed", input: { command: "test" }, content: [{ type: "text", text: "passed" }] } },
  ], time: { created: 1, completed: 4 }, finish: "tool-calls",
})

describe("normalized editable context", () => {
  test("replaces all four sections and never reintroduces deleted original history", () => {
    const event = context([
      Message.make({ id: "msg_old", role: "user", content: "deleted" }),
      Message.make({ id: "msg_new", role: "user", content: "new input" }),
    ])
    applyBaseline(event, baseline(["msg_old"]), [user("msg_old"), user("msg_new")])
    expect(documentFromContext(event)).toEqual({ ...base, messages: [json(Message.make({ id: "msg_new", role: "user", content: "new input" }))] })
    // A subsequent call still starts from the edited document, not the original injected system/options.
    const again = context([...event.messages])
    applyBaseline(again, baseline(["msg_old"]), [user("msg_old"), user("msg_new")])
    expect(documentFromContext(again)).toEqual(documentFromContext(event))
  })

  test("does not append unknown old IDs before the cutoff", () => {
    const event = context([Message.make({ id: "msg_earlier", role: "user", content: "not new" }), Message.make({ id: "msg_new", role: "user", content: "new" })])
    applyBaseline(event, baseline(["msg_cutoff"]), [user("msg_earlier"), user("msg_cutoff"), user("msg_new")])
    expect(event.messages.map((message) => message.id)).toEqual(["msg_new"])
  })

  test("fails closed if no baseline history anchors remain", () => {
    const event = context([Message.make({ id: "msg_remapped", role: "user", content: "old fork history" })])
    applyBaseline(event, baseline(["msg_original"]), [user("msg_remapped")])
    expect(event.messages).toEqual([])
  })

  test("cursor survives compaction replacement without admitting the raw summary or losing fresh input", () => {
    const state: SessionState = baseline(["msg_deleted"], { ...base,
      messages: [json(Message.make({ id: "msg_kept", role: "user", content: "edited retained text" }))] })
    const saved = structuredClone(state.baseline!.document)
    const running: SessionMessageInfo = { id: "msg_compaction", type: "compaction", status: "running", reason: "manual", summary: "", time: { created: 2 } }
    const before = context([Message.make({ id: "msg_deleted", role: "user", content: "deleted secret" }),
      Message.make({ id: "msg_new", role: "user", content: "before compaction" })])
    const history = [user("msg_deleted"), user("msg_new"), running]
    applyBaseline(before, state, history)
    expect(JSON.stringify(before.messages)).not.toContain("deleted secret")
    state.baseline!.cursor = contextCursor(documentFromContext(before), history)
    const completed: SessionMessageInfo = { ...running, status: "completed", summary: "deleted secret from native history" }
    const after = context([Message.make({ id: running.id, role: "user", content: completed.summary }),
      Message.make({ id: "msg_fresh", role: "user", content: "fresh after compaction" })])
    applyBaseline(after, state, [completed, user("msg_fresh")])
    expect(after.messages.map((message) => message.id)).toEqual(["msg_kept", "msg_new", "msg_fresh"])
    expect(JSON.stringify(after.messages)).not.toContain("deleted secret")
    expect(state.baseline!.document).toEqual(saved)
  })

  test("a precomputed compaction without a running hook appends only records after its checkpoint", () => {
    const state = baseline(["msg_old"], { ...base,
      messages: [json(Message.make({ id: "msg_kept", role: "user", content: "kept" }))] })
    const checkpoint: SessionMessageInfo = { id: "msg_compacted", type: "compaction", status: "completed", reason: "auto", summary: "deleted history", time: { created: 2 } }
    const event = context([Message.make({ id: checkpoint.id, role: "user", content: checkpoint.summary }),
      Message.make({ id: "msg_fresh", role: "user", content: "fresh" })])
    applyBaseline(event, state, [checkpoint, user("msg_fresh")])
    expect(event.messages.map((message) => message.id)).toEqual(["msg_kept", "msg_fresh"])
  })

  test("cursor leaves unfinished assistant and tool results unconsumed", () => {
    const pending = { ...assistant(), time: { created: 2 }, finish: undefined }
    const document = appendAssistant(base, assistant())
    const cursor = contextCursor(document, [user("msg_old"), pending])
    expect(cursor.originalMessageIDs).toEqual(["msg_old"])
    expect(cursor.document.messages).toEqual([])
    const state: SessionState = baseline(["msg_old"])
    state.baseline!.cursor = cursor
    const event = context(document.messages.map((message) => validateMessage(message)))
    applyBaseline(event, state, [user("msg_old"), assistant()])
    expect(documentFromContext(event).messages).toEqual(document.messages)
  })

  test("appends new assistant tool results, but never the deleted baseline tool output", () => {
    const output = appendAssistant(base, assistant())
    const event = context([Message.make({ id: "msg_old", role: "user", content: "deleted" }),
      ...output.messages.map((item) => validateMessage(item))])
    applyBaseline(event, baseline(["msg_old"]), [user("msg_old"), assistant()])
    expect(documentFromContext(event).messages).toEqual(output.messages)
    expect(event.messages.at(-1)?.role).toBe("tool")
    expect(JSON.stringify(event.messages)).toContain("passed")
  })

  test("removes control wakes by metadata or durable ID", () => {
    const event = context([
      { ...Message.make({ id: "msg_wake", role: "user", content: "wake" }), metadata: { source: "request-controls", wake: true } },
      Message.make({ id: "msg_known_wake", role: "user", content: "wake2" }),
      Message.make({ id: "msg_keep", role: "user", content: "keep" }),
    ])
    applyBaseline(event, { ...defaultSessionState, wakeIDs: ["msg_known_wake"] }, [])
    expect(event.messages.map((message) => message.id)).toEqual(["msg_keep"])
  })

  test("keeps actual recovery prompts while filtering control wakes", () => {
    const recovery = { ...Message.make({ id: "msg_recovery", role: "user", content: "continue" }),
      metadata: { source: "request-controls", recovery: true } }
    const event = context([recovery])
    applyBaseline(event, { ...defaultSessionState }, [])
    expect(event.messages).toEqual([recovery])
  })

  test("native options do not leak into semantic context overrides", () => {
    const event = context([])
    applyBaseline(event, baseline([], { ...base, options: { max_tokens: 7, custom: { retained: true } } }), [])
    expect(event.options).toEqual({})
  })

  test("appends newer anonymous chronological system updates, not deleted ones", () => {
    const event = context([Message.system("deleted"), Message.system("new update")])
    const old: SessionMessageInfo = { id: "msg_old_system", type: "system", text: "deleted", time: { created: 1 } }
    const recent: SessionMessageInfo = { id: "msg_new_system", type: "system", text: "new update", time: { created: 2 } }
    applyBaseline(event, baseline([old.id]), [old, recent])
    expect(event.messages).toEqual([Message.system("new update")])
  })

  test("rejects malformed normalized message/system/tool shapes at the boundary", () => {
    expect(() => validateDocument({ ...base, messages: [{ role: "user", content: "not an array" }] })).toThrow()
    expect(() => validateDocument({ ...base, system: ["not a SystemPart"] })).toThrow()
    expect(() => validateDocument({ ...base, tools: { tool: { description: 4, input: {} } } })).toThrow()
    expect(() => validateDocument({ ...base, messages: [{ role: "admin", content: [] }] })).toThrow()
  })

  test("round-trips media bytes through public AI JSON codecs", () => {
    const event = context([Message.user(Message.media(Media.bytes(new Uint8Array([1, 2, 255]), "image/png")))])
    const saved = documentFromContext(event)
    const restored = context([])
    applyBaseline(restored, baseline([], saved), [])
    expect(documentFromContext(restored)).toEqual({ ...saved, options: {} })
  })

  test("completed assistant lowering preserves reasoning signature and tool call/result order", () => {
    const result = appendAssistant(base, assistant())
    expect(result.messages.map((message) => (message as { role: string }).role)).toEqual(["assistant", "tool"])
    expect(JSON.stringify(result)).toContain('"test":{"signature":"proof"}')
    expect(JSON.stringify(result)).toContain('"type":"tool-call"')
    expect(JSON.stringify(result)).toContain('"type":"tool-result"')
  })
})

// Decode through the same public codec as a saved document, not a shape cast in production.
import { Schema } from "effect"
const validateMessage = Schema.decodeUnknownSync(Schema.toCodecJson(Message))

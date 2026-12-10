import { describe, expect, test } from "bun:test"
import { defaultSettings, type Document } from "../src/schema"
import {
  allMessages, changeRequest, ControlError, describeControlError, draftRule, formatDocument, moveItem,
  nextMessage, parseDocument, rewindConversation, settingsFromDraft, SettingsError, type ChangeServices,
} from "../src/gui/helpers"
import { en, text, zh } from "../src/gui/i18n"

const document: Document = {
  version: 1,
  system: [{ type: "text", text: "system" }],
  messages: [{ role: "assistant", content: [{ type: "tool-result", output: { nested: [true, null] } }] }],
  tools: { example: { description: "nested", schema: { type: "object" } } },
  options: { temperature: 0.4, max_tokens: 4096, stream: true },
}

describe("GUI request JSON", () => {
  test("round-trips all four editable fields without exposing the schema version", () => {
    const source = formatDocument(document)
    expect(Object.keys(JSON.parse(source))).toEqual(["system", "messages", "tools", "options"])
    expect(parseDocument(source)).toEqual(document)
  })
  test("rejects invalid JSON, extra fields, malformed fields and schema-version edits", () => {
    for (const source of ["{", "[]", "null", '{"version":1}', '{"system":[],"messages":[],"tools":{},"options":{},"headers":{}}', '{"system":"bad","messages":[],"tools":{},"options":{}}']) {
      expect(() => parseDocument(source)).toThrow()
    }
  })
})

describe("canonical conversation boundaries", () => {
  test("loads every chronological page, deduplicates overlap, never sorts by ID", async () => {
    const inputs: unknown[] = []
    const messages = await allMessages(async (input) => {
      inputs.push(input)
      return input.cursor
        ? { data: [{ id: "z-selected", type: "assistant" }, { id: "a-next", type: "synthetic" }], cursor: {} }
        : { data: [{ id: "m-start", type: "user" }, { id: "z-selected", type: "assistant" }], cursor: { next: "page-two" } }
    })
    expect(inputs).toEqual([{ order: "asc", limit: 100 }, { limit: 100, cursor: "page-two" }])
    expect(messages.map((item) => item.id)).toEqual(["m-start", "z-selected", "a-next"])
    expect(nextMessage(messages, "z-selected")).toBe("a-next")
    expect(nextMessage([{ id: "latest", type: "assistant" }], "latest")).toBeUndefined()
  })
  test("refuses stale or non-assistant captures", () => {
    expect(() => nextMessage([], "deleted")).toThrow(ControlError)
    expect(() => nextMessage([{ id: "user", type: "user" }], "user")).toThrow(ControlError)
  })
  test("fails safely on a repeated page cursor", async () => {
    await expect(allMessages(async () => ({ data: [], cursor: { next: "loop" } }))).rejects.toThrow("pagination")
  })
})

function services(events: string[], overrides: Partial<ChangeServices> = {}): ChangeServices {
  return {
    validate: async () => { events.push("validate") },
    pause: async () => { events.push("pause") },
    messages: async () => { events.push("messages"); return [{ id: "z-selected", type: "assistant" }, { id: "a-next", type: "user" }] },
    restore: async () => { events.push("restore"); return { restored: true } },
    stage: async (id) => { events.push(`stage:${id}`) },
    commit: async () => { events.push("commit") },
    save: async (value) => { expect(value).toEqual(document); events.push("save") },
    ...overrides,
  }
}

describe("save and manual-revert sequencing", () => {
  test("history-only rewind truncates natively and clears the plugin overlay without restoring files", async () => {
    const events: string[] = []
    await rewindConversation({ ...services(events), rewind: async (id) => { events.push(`rewind:${id}`) } }, "z-selected")
    expect(events).toEqual(["pause", "messages", "stage:a-next", "commit", "rewind:z-selected"])
  })
  test("history-only rewind never clears an overlay after native commit fails", async () => {
    const events: string[] = []
    await expect(rewindConversation({ ...services(events, { commit: async () => { throw new Error("commit failed") } }),
      rewind: async () => { events.push("rewind") } }, "z-selected")).rejects.toThrow("commit failed")
    expect(events).toEqual(["pause", "messages", "stage:a-next"])
  })
  test("pauses, restores, truncates only later messages, commits, then stores the document", async () => {
    const events: string[] = []
    await changeRequest(services(events), "z-selected", document, true)
    expect(events).toEqual(["validate", "pause", "messages", "restore", "stage:a-next", "commit", "save"])
  })
  test("a latest capture needs no native revert stage or commit", async () => {
    const events: string[] = []
    await changeRequest(services(events, { messages: async () => [{ id: "z-selected", type: "assistant" }] }), "z-selected", document, false)
    expect(events).toEqual(["validate", "pause", "save"])
  })
  test("file failure leaves the document and later messages untouched, then permits conversation-only retry", async () => {
    const events: string[] = []
    const api = services(events, { restore: async () => { events.push("restore"); throw new Error("snapshot unavailable") } })
    await expect(changeRequest(api, "z-selected", document, true)).rejects.toThrow("restoreFailed")
    expect(events).toEqual(["validate", "pause", "messages", "restore"])
    expect(document.options).toEqual({ temperature: 0.4, max_tokens: 4096, stream: true })
    events.length = 0
    await changeRequest(api, "z-selected", document, false)
    expect(events).toEqual(["validate", "pause", "messages", "stage:a-next", "commit", "save"])
  })
  test("a false restoration result also stops before truncation", async () => {
    const events: string[] = []
    await expect(changeRequest(services(events, { restore: async () => ({ restored: false }) }), "z-selected", document, true)).rejects.toThrow("restoreFailed")
    expect(events).toEqual(["validate", "pause", "messages"])
  })
  test("a stale capture never restores files or truncates the session", async () => {
    const events: string[] = []
    await expect(changeRequest(services(events), "missing", document, true)).rejects.toThrow("boundaryMissing")
    expect(events).toEqual(["validate", "pause", "messages"])
  })
  test("native commit failure never saves a new baseline", async () => {
    const events: string[] = []
    await expect(changeRequest(services(events, { commit: async () => { throw new Error("commit failed") } }), "z-selected", document, false)).rejects.toThrow("commit failed")
    expect(events).toEqual(["validate", "pause", "messages", "stage:a-next"])
  })
  test("invalid document stops before pausing, restoring files or changing history", async () => {
    const events: string[] = []
    await expect(changeRequest(services(events, { validate: async () => { events.push("validate"); throw new Error("Invalid tool name") } }), "z-selected", document, true)).rejects.toThrow("Invalid tool name")
    expect(events).toEqual(["validate"])
  })
})

describe("GUI control error descriptions", () => {
  const translate = (key: ControlError["code"]) => text("zh-CN", key)

  test("shows the actual restoration failure after the translated draft-preservation notice", async () => {
    const cause = new Error("git restore failed: index.lock exists")
    let failure: unknown
    try {
      await changeRequest(services([], { restore: async () => { throw cause } }), "z-selected", document, true)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(ControlError)
    expect((failure as ControlError).cause).toBe(cause)
    expect(describeControlError(failure, translate)).toBe(`${zh.restoreFailed}\n${cause.message}`)
  })

  test("supports RPC message objects and strings without losing failure details", () => {
    for (const cause of [{ message: "snapshot is missing" }, "snapshot is missing"]) {
      expect(describeControlError(new ControlError("restoreFailed", { cause }), translate)).toContain("snapshot is missing")
    }
  })

  test("does not add an invented cause, and leaves unrelated errors unchanged", () => {
    expect(describeControlError(new ControlError("restoreFailed"), translate)).toBe(zh.restoreFailed)
    expect(describeControlError(new ControlError("boundaryMissing"), translate)).toBe(zh.boundaryMissing)
    expect(describeControlError(new Error("connection unavailable"), translate)).toBe("connection unavailable")
  })
})

describe("settings editor", () => {
  test("starts with no rules and never invents a default retry rule", () => {
    expect(settingsFromDraft(defaultSettings.enabled, defaultSettings.rules.map(draftRule))).toEqual(defaultSettings)
  })
  test("round-trips independent continuation, empty whole-message replacement and ordered full prompts", () => {
    const settings = { enabled: false, rules: [{
      id: "first", enabled: false, keyword: "timeout", replacement: "",
      autoContinue: { enabled: true, prompts: ["one\nmultiline", "two"], maxAttempts: 3, retryPrevious: true },
    }] }
    expect(settingsFromDraft(settings.enabled, settings.rules.map(draftRule))).toEqual(settings)
  })
  test("omits blank attempt limit and disabled replacement, preserving continuation independently", () => {
    const rule = { ...draftRule(), keyword: "error", replacement: "not enabled", continueEnabled: true, prompts: ["", "  ", "continue"] }
    const saved = settingsFromDraft(true, [rule]).rules[0]!
    expect("replacement" in saved).toBe(false)
    expect("maxAttempts" in saved.autoContinue).toBe(false)
    expect(saved.autoContinue).toEqual({ enabled: true, prompts: ["continue"], retryPrevious: false })
  })
  test("rejects invalid attempt limits and blank keywords", () => {
    for (const maxAttempts of ["0", "-1", "1.5", "Infinity", "1e3", "9007199254740992", "wrong"]) {
      expect(() => settingsFromDraft(true, [{ ...draftRule(), keyword: "error", maxAttempts }])).toThrow(SettingsError)
    }
    expect(() => settingsFromDraft(true, [{ ...draftRule(), keyword: " " }])).toThrow("keywordRequired")
  })
  test("round-trips retry strategies, preserves rules, and removes the default override", () => {
    const rule = { ...draftRule(), keyword: "timeout", continueEnabled: true, prompts: ["continue"] }
    for (const mode of ["immediate", "fixed", "exponential", "disabled", "default"] as const) {
      const saved = settingsFromDraft(true, [rule], { mode, delayMs: "250", maxAttempts: "" })
      expect(saved.rules[0]?.autoContinue.prompts).toEqual(["continue"])
      expect(saved.nativeRetry).toEqual(mode === "default" ? undefined :
        mode === "fixed" || mode === "exponential" ? { mode, delayMs: 250 } : { mode })
    }
    expect(settingsFromDraft(false, [], { mode: "immediate", delayMs: "", maxAttempts: "3" }))
      .toEqual({ enabled: false, rules: [], nativeRetry: { mode: "immediate", maxAttempts: 3 } })
  })
  test("rejects invalid native retry limits and intervals before saving", () => {
    for (const limit of ["0", "-1", "1.5", "Infinity", "9007199254740992"]) {
      expect(() => settingsFromDraft(true, [], { mode: "immediate", delayMs: "0", maxAttempts: limit })).toThrow("attemptsInvalid")
    }
    for (const delay of ["", "-1", "0.5", "Infinity", "2147483648"]) {
      expect(() => settingsFromDraft(true, [], { mode: "fixed", delayMs: delay, maxAttempts: "" })).toThrow("retryDelayInvalid")
    }
    expect(settingsFromDraft(true, [], { mode: "fixed", delayMs: "0", maxAttempts: "1" }).nativeRetry)
      .toEqual({ mode: "fixed", delayMs: 0, maxAttempts: 1 })
  })
  test("reordering does not mutate the original list", () => {
    const values = ["a", "b", "c"]
    expect(moveItem(values, 0, 2)).toEqual(["b", "c", "a"])
    expect(values).toEqual(["a", "b", "c"])
    expect(moveItem(values, 0, -1)).toEqual(values)
  })
})

test("Chinese default and complete English fallback catalogs", () => {
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  expect(text(undefined, "title")).toBe("请求控制")
  expect(text("zh-CN", "title")).toBe("请求控制")
  expect(text("en-US", "title")).toBe("Request controls")
  expect(text("fr-FR", "title")).toBe(en.title)
})

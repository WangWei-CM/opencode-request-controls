import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { createStore } from "../src/store"
import { Capture, Json, SessionState, defaultSessionState } from "../src/schema"

const capture = (id: string, created = 1, sessionID = "ses_test"): Capture => ({
  id, sessionID, assistantMessageID: id, created,
  model: { providerID: "test", id: "model" }, status: "completed", filesAvailable: false,
  document: { version: 1, system: [], messages: [], tools: {}, options: {} }, wire: [], originalMessageIDs: [id],
})

function memory() {
  const data = new Map<string, Json>()
  const reads: string[] = []
  const scans: string[] = []
  const storage: Plugin.Context["storage"] = {
    get: async (key) => { reads.push(key); return structuredClone(data.get(key)) },
    set: async (key, value) => { data.set(key, Json.parse(value)) },
    remove: async (key) => { data.delete(key) },
    scan: async ({ prefix, after, limit = 100 }) => {
      scans.push(prefix)
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const selected = keys.slice(0, limit)
      return { entries: selected.map((key) => ({ key, value: structuredClone(data.get(key)!) })),
        ...(keys.length > limit ? { next: selected.at(-1) } : {}) }
    },
  }
  return { data, reads, scans, storage, store: createStore(storage) }
}

test("durable state and settings use feature keys, survive new controllers, and serialize updates", async () => {
  const data = new Map<string, Json>()
  const storage: Plugin.Context["storage"] = {
    get: async (key) => structuredClone(data.get(key)),
    set: async (key, value) => { data.set(key, Json.parse(value)) },
    remove: async (key) => { data.delete(key) },
    scan: async () => ({ entries: [] }),
  }
  const store = createStore(storage)
  await Promise.all(Array.from({ length: 20 }, () => store.update("ses/with/slashes", (state) => { state.attempts++ })))
  await store.configure({ enabled: false, rules: [] })
  const reopened = createStore(storage)
  expect((await reopened.state("ses/with/slashes")).attempts).toBe(20)
  expect(await reopened.settings()).toEqual({ enabled: false, rules: [] })
  expect([...data.keys()].every((key) => key.startsWith("request-controls/"))).toBe(true)
})

test("state summaries omit the baseline without changing default reads or later updates", async () => {
  const h = memory()
  const document = { ...capture("msg_selected").document, messages: [{ text: "large baseline".repeat(16384) }] }
  const baseline = {
    captureID: "msg_selected", document, originalMessageIDs: ["msg_selected"],
    cursor: { document: { ...document, messages: [{ text: "large cursor".repeat(16384) }] }, originalMessageIDs: ["msg_selected", "msg_next"] },
  }
  await h.store.update("ses_test", (state) => {
    state.paused = true
    state.attempts = 2
    state.baseline = baseline
  })
  const full = await h.store.state("ses_test")
  const before = structuredClone(h.data)
  const summary = await h.store.state("ses_test", false)
  expect(summary).toEqual({ ...defaultSessionState, paused: true, attempts: 2 })
  expect(Object.hasOwn(summary, "baseline")).toBe(false)
  expect(SessionState.parse(summary)).toEqual(summary)
  expect(h.data).toEqual(before)
  expect(await h.store.state("ses_test")).toEqual(full)
  expect(await h.store.state("ses_test", true)).toEqual(full)
  await h.store.update("ses_test", (state) => { state.attempts++ })
  expect((await h.store.state("ses_test")).baseline).toEqual(baseline)
})

test("state summaries strip the baseline before reading or validating its payload", async () => {
  let baselineReads = 0
  const value = {
    ...defaultSessionState,
    get baseline(): never { baselineReads++; throw new Error("Baseline must not be read for summaries") },
  }
  const h = memory()
  const store = createStore({ ...h.storage, get: async () => value })
  expect(await store.state("ses_test", false)).toEqual(defaultSessionState)
  expect(baselineReads).toBe(0)
  expect(Object.hasOwn(value, "baseline")).toBe(true)
})

test("state summaries still validate every retained field and defaults", async () => {
  const h = memory()
  expect(await h.store.state("ses_missing", false)).toEqual(defaultSessionState)
  for (const invalid of [
    { ...defaultSessionState, paused: "yes" },
    { ...defaultSessionState, attempts: -1 },
    { ...defaultSessionState, unexpected: true },
  ]) {
    h.data.set("request-controls/sessions/ses_test", Json.parse(invalid))
    await expect(h.store.state("ses_test", false)).rejects.toThrow()
  }
})

test("list projects a full stored capture to the strict summary contract", async () => {
  const values = new Map<string, Json>()
  const store = createStore({
    get: async (key) => values.get(key),
    set: async (key, value) => { values.set(key, Json.parse(value)) },
    remove: async (key) => { values.delete(key) },
    scan: async ({ prefix }) => ({ entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
  })
  await store.put({ id: "msg_captured", sessionID: "ses_test", assistantMessageID: "msg_captured", created: 1,
    model: { providerID: "test", id: "model" }, status: "completed", filesAvailable: false,
    document: { version: 1, system: [], messages: [], tools: {}, options: {} }, wire: [], originalMessageIDs: [] })
  expect(await store.list("ses_test")).toEqual([{ id: "msg_captured", sessionID: "ses_test", assistantMessageID: "msg_captured", created: 1,
    model: { providerID: "test", id: "model" }, status: "completed", filesAvailable: false }])
})

test("list lazily migrates every legacy page and reuses only summaries after reopening", async () => {
  const h = memory()
  const sessionID = "ses/legacy"
  const prefix = "request-controls/captures/ses%2Flegacy/"
  for (let index = 0; index < 103; index++) {
    const value = capture(`msg/${index}`, index, sessionID)
    h.data.set(`${prefix}${encodeURIComponent(value.id)}`, Json.parse(value))
  }
  h.data.set("request-controls/captures/other/msg_other", Json.parse(capture("msg_other", 999, "other")))
  const migrated = await h.store.list(sessionID)
  expect(migrated).toHaveLength(103)
  expect(migrated[0].id).toBe("msg/102")
  expect(migrated.at(-1)?.id).toBe("msg/0")
  expect(migrated.every((item) => !("document" in item) && !("wire" in item) && !("originalMessageIDs" in item))).toBe(true)
  expect(h.scans).toEqual([prefix, prefix])

  h.reads.length = 0
  h.scans.length = 0
  expect(await createStore(h.storage).list(sessionID)).toEqual(migrated)
  expect(h.scans).toEqual([])
  expect(h.reads).toEqual(["request-controls/capture-summaries/ses%2Flegacy"])
})

test("summary index follows concurrent puts, replacements and pruning without rereading captures", async () => {
  const h = memory()
  expect(await h.store.list("ses_test")).toEqual([])
  h.scans.length = 0
  const first = capture("msg_first", 1)
  const second = capture("msg_second", 2)
  const third = capture("msg_third", 2)
  await Promise.all([h.store.put(first, first.document), h.store.put(second, second.document), h.store.put(third, third.document)])
  expect((await h.store.list("ses_test")).map((item) => item.id)).toEqual([third.id, second.id, first.id])
  await h.store.put({ ...second, created: 3, status: "failed", error: "failed after retry" })
  expect((await h.store.list("ses_test"))[0]).toMatchObject({ id: second.id, status: "failed", error: "failed after retry" })
  h.data.set("request-controls/requests/ses_test/msg_orphan", Json.parse(first.document))
  expect((await h.store.prune("ses_test", [third.id], first.id)).sort()).toEqual(["msg_orphan", second.id].sort())
  expect((await createStore(h.storage).list("ses_test")).map((item) => item.id)).toEqual([third.id, first.id])
  expect(h.data.has("request-controls/captures/ses_test/msg_second")).toBe(false)
  expect(await h.store.request("ses_test", second.id)).toBeUndefined()
  expect(h.scans.every((prefix) => !prefix.startsWith("request-controls/captures/"))).toBe(true)
  expect(h.reads.every((key) => !key.startsWith("request-controls/captures/"))).toBe(true)
})

test("migration validates full captures before publishing a summary index", async () => {
  const h = memory()
  const key = "request-controls/captures/ses_test/msg_invalid"
  const value = capture("msg_invalid")
  h.data.set(key, Json.parse({ ...value, document: { ...value.document, messages: "invalid" } }))
  await expect(h.store.list("ses_test")).rejects.toThrow()
  expect(h.data.has("request-controls/capture-summaries/ses_test")).toBe(false)
  h.data.set(key, Json.parse(value))
  expect((await h.store.list("ses_test")).map((item) => item.id)).toEqual([value.id])
})

test("direct lookup is session scoped, handles missing captures and never scans", async () => {
  const h = memory()
  const value = capture("msg/selected", 1, "ses/selected")
  await h.store.put(value)
  h.reads.length = 0
  expect(await h.store.get(value.sessionID, value.id)).toEqual(value)
  expect(await h.store.find("ses_other", value.id)).toBeUndefined()
  await expect(h.store.get(value.sessionID, "missing")).rejects.toThrow("Request capture not found in this session")
  expect(h.scans).toEqual([])
  expect(h.reads).toEqual([
    "request-controls/captures/ses%2Fselected/msg%2Fselected",
    "request-controls/captures/ses_other/msg%2Fselected",
    "request-controls/captures/ses%2Fselected/missing",
  ])
})

test("editor lookup skips wire validation without losing document fields or stored evidence", async () => {
  const value = capture("msg_large")
  const body = "raw wire\n".repeat(256 * 1024)
  let wireReads = 0
  value.document = { version: 1, system: [{ nested: ["system"] }], tools: { tool: { schema: {} } },
    messages: [{ role: "assistant", content: [{ type: "text", text: "answer" }] }], options: { temperature: 0.5 } }
  value.wire = [{ transport: "http", at: 1, get body() { wireReads++; return body } }]
  value.beforeTree = "before"
  value.afterTree = "after"
  value.filesAvailable = true
  const h = memory()
  const store = createStore({ ...h.storage, get: async () => value })
  const editor = await store.get(value.sessionID, value.id, false)
  expect(wireReads).toBe(0)
  expect(editor).toEqual({ ...value, wire: [] })
  expect(Capture.parse(editor)).toEqual(editor)
  expect((await store.get(value.sessionID, value.id)).wire[0].body).toBe(body)
  expect(wireReads).toBeGreaterThan(0)
  expect((await store.get(value.sessionID, value.id, true)).wire[0].body).toBe(body)
  expect(value.wire).toHaveLength(1)
})

test("editor lookup still rejects missing capture fields and malformed document data", async () => {
  const h = memory()
  const value = capture("msg_invalid")
  const { wire, ...missingWire } = value
  const { document, ...missingDocument } = value
  for (const invalid of [missingWire, missingDocument, { ...value, document: { ...document, messages: "invalid" } },
    { ...value, wire: null }, { ...value, unexpected: true }]) {
    h.data.set("request-controls/captures/ses_test/msg_invalid", Json.parse(invalid))
    await expect(h.store.get(value.sessionID, value.id, false)).rejects.toThrow()
  }
})

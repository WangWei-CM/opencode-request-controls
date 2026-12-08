import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { createStore } from "../src/store"
import { Json } from "../src/schema"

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

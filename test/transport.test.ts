import { expect, test } from "bun:test"
import { Agent, Model, Provider } from "@opencode/plugin"
import { Session } from "@opencode/schema/session"
import { rewriteHttp, rewriteOptions } from "../src/transport"
import type { Document } from "../src/schema"

const document = (): Document => ({ version: 1, system: [], messages: [], tools: {}, options: {} })

test("captures actual defaults then removes deleted provider options", () => {
  const capture = document()
  const source = JSON.stringify({ model: "example", messages: [{ role: "user", content: "test" }], stream: true, temperature: 0.9, max_tokens: 1000, reasoning: { effort: "high" } })
  expect(rewriteOptions(source, capture, false)).toBe(source)
  expect(capture.options).toEqual({ temperature: 0.9, max_tokens: 1000, reasoning: { effort: "high" } })
  delete capture.options.temperature
  capture.options.reasoning = { effort: "low" }
  const sent = JSON.parse(rewriteOptions(source, capture, true))
  expect(sent).not.toHaveProperty("temperature")
  expect(sent.reasoning).toEqual({ effort: "low" })
  expect(sent.messages).toEqual([{ role: "user", content: "test" }])
  expect(sent.stream).toBe(true)
})

test("HTTP rewrite preserves auth and does not expose headers in document", async () => {
  const capture = document()
  const event = {
    sessionID: Session.ID.make("ses_transport_test"), agent: Agent.ID.make("build"), model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }, kind: "primary" as const,
    request: new Request("https://example.test/v1/chat/completions", { method: "POST", headers: { authorization: "Bearer fixture-only", "content-type": "application/json" }, body: '{"messages":[],"temperature":1}' }),
  }
  await rewriteHttp(event, capture, true)
  expect(await event.request.json()).toEqual({ messages: [] })
  expect(event.request.headers.get("authorization")).toBe("Bearer fixture-only")
  expect(JSON.stringify(capture)).not.toContain("fixture-only")
})

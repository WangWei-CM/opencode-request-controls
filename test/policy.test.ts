import { describe, expect, test } from "bun:test"
import { decide, replaceFrame, stripReports } from "../src/policy"
import type { Settings } from "../src/schema"

const settings: Settings = {
  enabled: true,
  rules: [{
    id: "first", enabled: true, keyword: "busy", replacement: "请稍后继续",
    autoContinue: { enabled: true, prompts: ["one", "two"], retryPrevious: true, maxAttempts: 2 },
  }],
}

describe("original error policy", () => {
  test("decides retry on original text before replacement erases the keyword", () => {
    const decision = decide(settings, { type: "provider.http", message: "busy" }, 0, 0)
    expect(decision.retry).toBe(true)
    expect(decision.prompt).toBe("one")
    expect(decision.replacement).toBe("请稍后继续")
    expect(decide(settings, { type: "provider.http", message: decision.replacement! }, 0).retry).toBe(false)
  })

  test("uses literal case-sensitive first enabled match and random prompt", () => {
    expect(decide(settings, { type: "provider.http", message: "BUSY" }, 0).retry).toBe(false)
    expect(decide(settings, { type: "provider.http", message: "busy" }, 0, 0.9).prompt).toBe("two")
    expect(decide({ ...settings, rules: [...settings.rules, { ...settings.rules[0], id: "second", replacement: "later" }] },
      { type: "provider.http", message: "busy" }, 0).replacement).toBe("请稍后继续")
  })

  test("stops exactly at limit; omitted limit remains unlimited", () => {
    expect(decide(settings, { type: "provider.http", message: "busy" }, 2).retry).toBe(false)
    const unlimited = { ...settings, rules: [{ ...settings.rules[0], autoContinue: { ...settings.rules[0].autoContinue, maxAttempts: undefined } }] }
    expect(decide(unlimited, { type: "provider.http", message: "busy" }, 1_000_000).retry).toBe(true)
  })

  test("never resumes interruption or a rule with no continuation prompt", () => {
    expect(decide(settings, { type: "aborted", message: "busy" }, 0).retry).toBe(false)
    expect(decide({ ...settings, rules: [{ ...settings.rules[0], autoContinue: { ...settings.rules[0].autoContinue, prompts: [] } }] },
      { type: "provider.http", message: "busy" }, 0).retry).toBe(false)
  })

  test("captures raw provider errors before rewriting and leaves successful content alone", () => {
    const original = '{"type":"error","error":{"message":"busy","code":"rate_limit"}}'
    const errors: string[] = []
    const rewritten = replaceFrame(original, settings, (error) => errors.push(error.message))
    expect(errors).toEqual(["busy"])
    expect(JSON.parse(rewritten)).toEqual({ type: "error", error: { message: "请稍后继续", code: "rate_limit" } })
    const success = '{"type":"response.output_text.delta","delta":"busy"}'
    expect(replaceFrame(success, settings, () => { throw new Error("not an error") })).toBe(success)
  })

  test("removes only suppressed child failure wrappers from checkpoints", () => {
    const a = '<background-result kind="subagent" sessionID="child-a" state="error">busy</background-result>'
    const b = '<background-result kind="subagent" sessionID="child-b" state="error">other</background-result>'
    const success = '<background-result kind="subagent" sessionID="child-a" state="completed">done</background-result>'
    expect(stripReports(`before\n${a}\n${b}\n${success}\nafter`, new Set(["child-a"])))
      .toBe(`before\n\n${b}\n${success}\nafter`)
  })
})

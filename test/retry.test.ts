import { describe, expect, test } from "bun:test"
import { DEFAULT_RETRY_DELAY, MAX_RETRY_DELAY, nativeRetryDecision } from "../src/retry"
import { NativeRetry, Settings, defaultSettings } from "../src/schema"

const configured = (nativeRetry?: NativeRetry): Settings => ({ enabled: true, rules: [], ...(nativeRetry ? { nativeRetry } : {}) })

describe("native retry policy", () => {
  test("old stored settings retain their exact shape and omitted/default policies leave the host unchanged", () => {
    expect(Settings.parse({ enabled: true, rules: [] })).toEqual(defaultSettings)
    expect(Object.hasOwn(Settings.parse(defaultSettings), "nativeRetry")).toBe(false)
    expect(nativeRetryDecision(configured(), 2, true)).toBeUndefined()
    expect(nativeRetryDecision(configured({ mode: "default", delayMs: 0, maxAttempts: 1 }), 2, true)).toBeUndefined()
    expect(nativeRetryDecision({ ...configured({ mode: "disabled" }), enabled: false }, 2, true)).toBeUndefined()
  })

  test("disabled vetoes native retry; other custom modes never promote host-ineligible errors", () => {
    expect(nativeRetryDecision(configured({ mode: "disabled" }), 2, true)).toEqual({ retry: false })
    for (const mode of ["immediate", "fixed", "exponential"] as const)
      expect(nativeRetryDecision(configured({ mode, delayMs: 0 }), 2, false)).toBeUndefined()
  })

  test("immediate returns an explicit zero delay, and an omitted maximum stays unlimited", () => {
    const settings = configured({ mode: "immediate", delayMs: 99 })
    expect(nativeRetryDecision(settings, 2, true)).toEqual({ retry: true, delay: 0 })
    expect(nativeRetryDecision(settings, Number.MAX_SAFE_INTEGER, true)).toEqual({ retry: true, delay: 0 })
  })

  test("maximum counts all physical requests, including the initial request", () => {
    expect(nativeRetryDecision(configured({ mode: "immediate", maxAttempts: 1 }), 2, true)).toEqual({ retry: false })
    const settings = configured({ mode: "fixed", delayMs: 25, maxAttempts: 3 })
    expect(nativeRetryDecision(settings, 2, true)).toEqual({ retry: true, delay: 25 })
    expect(nativeRetryDecision(settings, 3, true)).toEqual({ retry: true, delay: 25 })
    expect(nativeRetryDecision(settings, 4, true)).toEqual({ retry: false })
  })

  test("fixed uses the configured delay, including zero, and clamps to the safe timer duration", () => {
    for (const attempt of [2, 3, 100])
      expect(nativeRetryDecision(configured({ mode: "fixed", delayMs: 250 }), attempt, true)).toEqual({ retry: true, delay: 250 })
    expect(nativeRetryDecision(configured({ mode: "fixed", delayMs: 0 }), 2, true)).toEqual({ retry: true, delay: 0 })
    expect(nativeRetryDecision(configured({ mode: "fixed" }), 2, true)).toEqual({ retry: true, delay: DEFAULT_RETRY_DELAY })
    expect(nativeRetryDecision(configured({ mode: "fixed", delayMs: Number.MAX_SAFE_INTEGER }), 2, true)).toEqual({ retry: true, delay: MAX_RETRY_DELAY })
  })

  test("exponential starts at the base for request 2, doubles, and clamps without producing Infinity or NaN", () => {
    const settings = configured({ mode: "exponential", delayMs: 300 })
    expect([2, 3, 4, 5].map((attempt) => nativeRetryDecision(settings, attempt, true))).toEqual([
      { retry: true, delay: 300 }, { retry: true, delay: 600 }, { retry: true, delay: 1200 }, { retry: true, delay: 2400 },
    ])
    expect(nativeRetryDecision(settings, 10_000, true)).toEqual({ retry: true, delay: MAX_RETRY_DELAY })
    expect(nativeRetryDecision(configured({ mode: "exponential", delayMs: 0 }), 10_000, true)).toEqual({ retry: true, delay: 0 })
  })

  test("settings validate safe integers and retain blank maximum as unlimited", () => {
    expect(NativeRetry.parse({ mode: "immediate" })).toEqual({ mode: "immediate" })
    for (const delayMs of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
      expect(NativeRetry.safeParse({ mode: "fixed", delayMs }).success).toBe(false)
    for (const maxAttempts of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
      expect(NativeRetry.safeParse({ mode: "immediate", maxAttempts }).success).toBe(false)
    expect(NativeRetry.parse({ mode: "exponential", delayMs: 0, maxAttempts: Number.MAX_SAFE_INTEGER })).toEqual({
      mode: "exponential", delayMs: 0, maxAttempts: Number.MAX_SAFE_INTEGER,
    })
    expect(NativeRetry.safeParse({ mode: "unknown" }).success).toBe(false)
    expect(Settings.safeParse({ ...defaultSettings, nativeRetry: { mode: "immediate", extra: true } }).success).toBe(false)
  })
})

import { describe, expect, test } from "bun:test"
import type { Json } from "../src/schema"
import { findEntries, preview } from "../src/gui/document-search"

describe("document entry search", () => {
  test("returns original array indices, once each, for recursive key and value matches", async () => {
    const value: Json[] = [
      { role: "user", content: [{ text: "ordinary content" }] },
      { role: "assistant", content: [{ text: "Find the NEEDLE" }], metadata: { needle: "also matches" } },
      { metadata: { provider: { NeEdLe: [false] } } },
      { metadata: [{ trace: { result: "needle again" } }] },
      "unrelated",
    ]
    expect(await findEntries(value, "  nEeDlE  ")).toEqual([1, 2, 3])
    expect(await findEntries(value, "not present")).toEqual([])
    expect(await findEntries(value, "0")).toEqual([])
  })

  test("searches original top-level keys and preserves native object order", async () => {
    const value: Record<string, Json> = {
      "10": "hit", "2": { metadata: ["HIT"] }, Zebra: "hit", alpha: "hit", OriginalKey: false,
    }
    expect(await findEntries(value, "hit")).toEqual(["2", "10", "Zebra", "alpha"])
    expect(await findEntries(value, "originalkey")).toEqual(["OriginalKey"])
    expect(await findEntries(value, "10")).toEqual(["10"])
  })

  test("matches the spelling of all scalar types, including falsy values", async () => {
    const value: Json[] = [0, false, null, true, 123.45, { nested: [false, null, -42] }]
    expect(await findEntries(value, "0")).toEqual([0])
    expect(await findEntries(value, "FALSE")).toEqual([1, 5])
    expect(await findEntries(value, "NULL")).toEqual([2, 5])
    expect(await findEntries(value, "true")).toEqual([3])
    expect(await findEntries(value, "23.4")).toEqual([4])
    expect(await findEntries(value, "-42")).toEqual([5])
  })

  test("blank queries collect every key without inspecting values", async () => {
    const value: Record<string, Json> = { "10": null, "2": false, z: [], a: {} }
    Object.defineProperty(value, "unread", { enumerable: true, get() { throw new Error("read a blank result") } })
    expect(await findEntries(value, " \n\t ")).toEqual(["2", "10", "z", "a", "unread"])
    expect(await findEntries([false, null, {}, []], "")).toEqual([0, 1, 2, 3])
    expect(await findEntries([], "")).toEqual([])
    expect(await findEntries({}, "anything")).toEqual([])
  })

  test("uses own keys, including special names, and treats queries literally", async () => {
    const value: Record<string, Json> = { ["__proto__"]: { constructor: "[a.*]" }, normal: "aaaa" }
    expect(await findEntries(value, "__PROTO__")).toEqual(["__proto__"])
    expect(await findEntries(value, "CONSTRUCTOR")).toEqual(["__proto__"])
    expect(await findEntries(value, "[a.*]")).toEqual(["__proto__"])
    expect(await findEntries(value, "toString")).toEqual([])
    const inherited = Object.assign(Object.create({ hiddenNeedle: "needle" }), { visible: "ordinary" })
    expect(await findEntries(inherited, "needle")).toEqual([])
  })

  test("searches megabyte strings across chunk boundaries and near the end", async () => {
    const value: Json[] = [
      { content: "x".repeat(4093) + "CrOsS-BoUnDaRy" + "x".repeat(1024 * 1024) },
      "x".repeat(1024 * 1024 - 3) + "EndMarker",
      "x".repeat(1024 * 1024),
    ]
    expect(await findEntries(value, "cross-boundary")).toEqual([0])
    expect(await findEntries(value, "endmarker")).toEqual([1])
    expect(await findEntries(value, "missing")).toEqual([])
  })

  test("retains overlap for needles longer than a chunk and for long keys", async () => {
    const needle = "AbCd".repeat(2200) + "FINISH"
    const longKey = "x".repeat(4094) + "KeyBoundary"
    expect(await findEntries(["x".repeat(4090) + needle + "tail", "abcd"], needle.toLowerCase())).toEqual([0])
    expect(await findEntries({ [longKey]: false }, "keyboundary")).toEqual([longKey])
    expect(await findEntries([{ [longKey]: false }], "keyboundary")).toEqual([0])
  })

  test("uses plain Unicode lowercase and keeps surrogate pairs intact at chunk edges", async () => {
    expect(await findEntries(["ÉCOLE", "İstanbul", "你好世界", "Straße"], "école")).toEqual([0])
    expect(await findEntries(["İstanbul"], "i\u0307stan")).toEqual([0])
    expect(await findEntries(["你好世界"], "好世")).toEqual([0])
    expect(await findEntries(["Straße"], "STRASSE")).toEqual([])
    const value = "x".repeat(4095) + "\u{10400}" + "TAIL"
    expect(await findEntries([value], "\u{10428}tail")).toEqual([0])
    expect(await findEntries(["x".repeat(4095) + "İTAIL"], "i\u0307tail")).toEqual([0])
  })

  test("traverses deeply nested metadata without a recursive call-stack limit", async () => {
    let value: Json = "deep match"
    for (let depth = 0; depth < 12000; depth++) value = { child: [value] }
    expect(await findEntries([value], "deep match")).toEqual([0])
  })

  test("does not mutate frozen input or retain stale results after edits", async () => {
    const nested = Object.freeze({ text: "Needle" })
    const metadata: Json[] = [nested]
    Object.freeze(metadata)
    const first = Object.freeze({ metadata })
    const value: Json[] = [first, "ordinary"]
    Object.freeze(value)
    const result = await findEntries(value, "needle")
    expect(result).toEqual([0])
    result.push(99)
    expect(await findEntries(value, "needle")).toEqual([0])
    expect(value).toEqual([{ metadata: [{ text: "Needle" }] }, "ordinary"])
    const editable: Json[] = ["old"]
    expect(await findEntries(editable, "old")).toEqual([0])
    editable[0] = "new"
    expect(await findEntries(editable, "old")).toEqual([])
    expect(await findEntries(editable, "new")).toEqual([0])
  })

  test("already-aborted searches reject with DOMException AbortError, including blank or empty input", async () => {
    const controller = new AbortController()
    controller.abort(new Error("custom reason"))
    const cases: [Json[] | Record<string, Json>, string][] = [[[], "needle"], [["needle"], "needle"], [{ a: null }, " "]]
    for (const [value, query] of cases) {
      const error = await findEntries(value, query, controller.signal).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(DOMException)
      expect((error as DOMException).name).toBe("AbortError")
    }
  })
})

describe("collapsed document preview", () => {
  test("keeps strings and scalar spellings readable and bounded", () => {
    expect(preview("hello\n  world")).toBe("hello world")
    expect(preview(false)).toBe("false")
    expect(preview(null)).toBe("null")
    expect(preview(123)).toBe("123")
    expect(preview("x".repeat(1024 * 1024))).toBe("x".repeat(89) + "…")
    expect(preview("abcdef", 4)).toBe("abc…")
    expect(preview("abcdef", 1)).toBe("…")
    expect(preview("abcdef", 0)).toBe("")
  })

  test("shows shallow summaries without visiting or serializing nested payloads", () => {
    const nested = { get expensive(): Json { throw new Error("visited nested data") } }
    const value: Json = { role: "assistant", content: [nested], metadata: nested, extra: "ignored" }
    expect(preview(value)).toBe("{ role: assistant, content: [1 item], metadata: {…}, … }")
    expect(preview([nested, nested])).toBe("[2 items]")
    expect(preview(value, 18).length).toBe(18)
    expect(preview({})).toBe("{}")
  })
})

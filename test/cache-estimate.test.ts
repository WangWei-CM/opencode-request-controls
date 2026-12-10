import { describe, expect, test } from "bun:test"
import type { Document } from "../src/schema"
import { createCacheEstimator, estimateCachePrefix } from "../src/gui/cache-estimate"

const document = (fields: Partial<Document> = {}): Document => ({
  version: 1, system: [], messages: [], tools: {}, options: {}, ...fields,
})
const prefix = (percent: number) => ({ percent, kind: "prefix" as const })

describe("display-only cache prefix estimate", () => {
  test("puts tools before system before messages, regardless of document property order", () => {
    const value = document({ system: ["ssss"], messages: ["mmmm"], tools: { read: { description: "tttt" } } })
    expect(estimateCachePrefix(value, ["tools", "read", "description"])).toEqual(prefix(0))
    expect(estimateCachePrefix(value, ["system", 0])).toEqual(prefix(33))
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(66))
  })

  test("starts the first system field at zero unless tools precede it", () => {
    const value = document({ system: [{ text: "ssss" }], messages: ["mmmm"] })
    expect(estimateCachePrefix(value, ["system", 0, "text"])).toEqual(prefix(0))
    value.tools.read = { description: "tttt" }
    expect(estimateCachePrefix(value, ["system", 0, "text"])).toEqual(prefix(33))
  })

  test("preserves object entry order, including nested schemas, instead of sorting names", () => {
    const value = document({ tools: {
      zebra: { description: "aaaa", input: { last: "bbbb", first: "cccc" } },
      alpha: { description: "dddd" },
    } })
    expect(estimateCachePrefix(value, ["tools", "zebra", "description"])).toEqual(prefix(0))
    expect(estimateCachePrefix(value, ["tools", "zebra", "input", "last"])).toEqual(prefix(25))
    expect(estimateCachePrefix(value, ["tools", "zebra", "input", "first"])).toEqual(prefix(50))
    expect(estimateCachePrefix(value, ["tools", "alpha", "description"])).toEqual(prefix(75))
  })

  test("uses native JavaScript enumeration for integer-like object keys", () => {
    const value = document({ tools: { "10": "aaaa", "2": "bbbb", first: "cccc" } })
    expect(estimateCachePrefix(value, ["tools", "2"])).toEqual(prefix(0))
    expect(estimateCachePrefix(value, ["tools", "10"])).toEqual(prefix(33))
    expect(estimateCachePrefix(value, ["tools", "first"])).toEqual(prefix(66))
  })

  test("later message content has a longer prefix even when text values repeat", () => {
    const value = document({ messages: [
      { content: [{ text: "same" }, { text: "same" }] },
      { content: [{ text: "same" }] },
      { content: [{ text: "same" }] },
    ] })
    const paths = [
      ["messages", 0, "content", 0, "text"], ["messages", 0, "content", 1, "text"],
      ["messages", 1, "content", 0, "text"], ["messages", 2, "content", 0, "text"],
    ] as const
    expect(paths.map((path) => estimateCachePrefix(value, path))).toEqual([0, 25, 50, 75].map(prefix))
  })

  test("object and array paths use the parent's start, not its end", () => {
    const value = document({ tools: { read: "tttt" }, system: [{ before: "aaaa", nested: [{ text: "bbbb" }] }], messages: ["mmmm"] })
    for (const path of [["system"], ["system", 0], ["system", 0, "before"]] as const) {
      expect(estimateCachePrefix(value, path)).toEqual(prefix(25))
    }
    for (const path of [["system", 0, "nested"], ["system", 0, "nested", 0], ["system", 0, "nested", 0, "text"]] as const) {
      expect(estimateCachePrefix(value, path)).toEqual(prefix(50))
    }
    expect(estimateCachePrefix(value, ["tools"])).toEqual(prefix(0))
    expect(estimateCachePrefix(value, ["messages"])).toEqual(prefix(75))
  })

  test("weights ASCII at one quarter and non-ASCII code points at one, not UTF-16 units", () => {
    const value = document({ system: ["abcd", "汉字", "😀"] })
    expect(estimateCachePrefix(value, ["system", 1])).toEqual(prefix(25))
    expect(estimateCachePrefix(value, ["system", 2])).toEqual(prefix(75))
    expect(estimateCachePrefix(document({ system: ["A\né😀", "zz"] }), ["system", 1])).toEqual(prefix(83))
  })

  test("counts ASCII boundaries, lone surrogates, combining marks and emoji joiners exactly", () => {
    const estimate = createCacheEstimator(document({
      system: ["\u0000\u007f", "\u0080", "\ud800", "\udc00", "\ud800\udc00", "e\u0301", "👩‍💻", "x"],
    }))
    expect(Array.from({ length: 8 }, (_, index) => estimate(["system", index])))
      .toEqual([0, 5, 16, 27, 38, 50, 63, 97].map(prefix))
  })

  test("uses raw characters, not JSON escaping, and excludes keys and punctuation", () => {
    const value = document({ system: [{ aVeryLongKeyThatIsNotPromptText: "\"\\\n\t", anotherLongKey: "abcd" }] })
    expect(estimateCachePrefix(value, ["system", 0, "anotherLongKey"])).toEqual(prefix(50))
  })

  test("counts numeric, boolean and null leaf spellings, including falsy values", () => {
    const value = document({ messages: [1000, true, null, false] })
    expect([0, 1, 2, 3].map((index) => estimateCachePrefix(value, ["messages", index]))).toEqual([0, 23, 47, 70].map(prefix))
    expect(estimateCachePrefix(document({ messages: [0, "aaa"] }), ["messages", 1])).toEqual(prefix(25))
  })

  test("floors the final ratio without rounding short individual values", () => {
    const value = document({ messages: ["a", "a", "a"] })
    expect(estimateCachePrefix(value, ["messages", 1])).toEqual(prefix(33))
    expect(estimateCachePrefix(value, ["messages", 2])).toEqual(prefix(66))
  })

  test("does not lose a percent to floating-point division at an exact integer boundary", () => {
    const value = document({ system: ["a".repeat(29)], messages: ["b".repeat(21)] })
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(58))
  })

  test("returns zero for empty prompt content, with no synthetic structural weight", () => {
    for (const value of [document(), document({ system: ["", [], {}], messages: [{ text: "" }], tools: { empty: {} } })]) {
      for (const path of [["tools"], ["system"], ["messages"]] as const) expect(estimateCachePrefix(value, path)).toEqual(prefix(0))
    }
    expect(estimateCachePrefix(document({ system: ["", [], {}] }), ["system", 2])).toEqual(prefix(0))
  })

  test("an empty trailing node can have a 100 percent estimated prefix without promising a hit", () => {
    const value = document({ system: ["aaaa"], messages: [{ content: [] }] })
    expect(estimateCachePrefix(value, ["messages", 0, "content"])).toEqual(prefix(100))
  })

  test("marks existing options with a display ceiling of 100, even without prompt content", () => {
    const value = document({ options: { temperature: 0, nested: [{ enabled: false }], nullable: null } })
    for (const path of [["options"], ["options", "temperature"], ["options", "nested"], ["options", "nested", 0, "enabled"], ["options", "nullable"]] as const) {
      expect(estimateCachePrefix(value, path)).toEqual({ percent: 100, kind: "options" })
    }
    expect(estimateCachePrefix(document(), ["options"])).toEqual({ percent: 100, kind: "options" })
  })

  test("options never change the prompt denominator and version has no prefix", () => {
    const value = document({ system: ["aaaa"], messages: ["bbbb"] })
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(50))
    value.options = { maxTokens: 999999, huge: "汉".repeat(1000), extra: [null, true, false] }
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(50))
    expect(estimateCachePrefix(value, ["version"])).toEqual(prefix(0))
  })

  test("rejects missing paths, inherited properties, wrong segment types and scalar descendants", () => {
    const value = document({ system: ["aaaa"], messages: [null, { text: "bbbb" }], tools: { read: {} } })
    const paths = [
      [], ["unknown"], ["messages", 2], ["messages", -1], ["messages", 0.5], ["messages", NaN], ["messages", Infinity],
      ["messages", "1", "text"], ["messages", "length"], ["messages", 0, "text"], ["messages", 1, "text", 0],
      ["system", 0, "length"], ["tools", "read", "missing"], ["tools", "toString"], ["tools", "__proto__"], ["tools", 0],
    ] as const
    for (const path of paths) expect(estimateCachePrefix(value, path)).toEqual(prefix(0))
  })

  test("missing or malformed options paths also return zero, retaining their options kind", () => {
    const value = document({ options: { nested: [{ text: "aaaa" }], nullable: null } })
    const paths = [["options", "missing"], ["options", "toString"], ["options", "nested", 1], ["options", "nested", "0"], ["options", "nested", -1], ["options", "nested", 0.5], ["options", "nullable", "text"]] as const
    for (const path of paths) expect(estimateCachePrefix(value, path)).toEqual({ percent: 0, kind: "options" })
  })

  test("still accepts special property names when they really are own JSON properties", () => {
    const value = document({ tools: { ["__proto__"]: { constructor: { toString: "aaaa" } }, next: "bbbb" } })
    expect(estimateCachePrefix(value, ["tools", "__proto__", "constructor", "toString"])).toEqual(prefix(0))
    expect(estimateCachePrefix(value, ["tools", "next"])).toEqual(prefix(50))
  })

  test("remeasures after in-place insertion, deletion and changes to later content", () => {
    const value = document({ system: ["aaaa"], messages: ["bbbb", "cccc"] })
    expect(estimateCachePrefix(value, ["messages", 1])).toEqual(prefix(66))
    value.tools.read = "dddd"
    expect(estimateCachePrefix(value, ["messages", 1])).toEqual(prefix(75))
    value.system.unshift("eeee")
    expect(estimateCachePrefix(value, ["messages", 1])).toEqual(prefix(80))
    delete value.tools.read
    expect(estimateCachePrefix(value, ["messages", 1])).toEqual(prefix(75))
    value.messages.splice(0, 1)
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(66))
    expect(estimateCachePrefix(value, ["messages", 1])).toEqual(prefix(0))
    value.messages.push("ffff")
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(50))
    value.system.splice(0, 2)
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(0))
  })

  test("remeasures changed leaf lengths rather than caching the document identity", () => {
    const value = document({ system: ["aaaa"], messages: ["bbbb"] })
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(50))
    value.system[0] = "a".repeat(12)
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(75))
    value.messages[0] = "b".repeat(12)
    expect(estimateCachePrefix(value, ["messages", 0])).toEqual(prefix(50))
  })

  test("is deterministic and does not mutate frozen documents or readonly paths", () => {
    const value = document({ system: [{ text: "aaaa" }], messages: ["bbbb"], tools: { read: { description: "cccc" } } })
    const freeze = (item: unknown): void => {
      if (!item || typeof item !== "object") return
      Object.values(item).forEach(freeze)
      Object.freeze(item)
    }
    const before = structuredClone(value)
    freeze(value)
    const path = Object.freeze(["messages", 0] as const)
    const first = estimateCachePrefix(value, path)
    expect(first).toEqual(prefix(66))
    first.percent = -1
    expect(estimateCachePrefix(value, path)).toEqual(prefix(66))
    expect(value).toEqual(before)
    expect(path).toEqual(["messages", 0])
  })

  test("the indexed API agrees with one-off estimates for leaves, parents and invalid paths", () => {
    const value = document({
      tools: { read: { description: "tool", input: { required: ["path"] } } },
      system: [{ text: "你好😀" }], messages: [{ content: [{ text: "question" }, { text: "answer" }] }],
      options: { nested: { enabled: true } },
    })
    const estimate = createCacheEstimator(value)
    const paths = [
      ["tools"], ["tools", "read", "input", "required", 0], ["system", 0, "text"],
      ["messages", 0, "content"], ["messages", 0, "content", 1, "text"], ["messages", 9],
      ["options"], ["options", "nested", "enabled"], ["options", "missing"], [],
    ] as const
    for (const path of paths) expect(estimate(path)).toEqual(estimateCachePrefix(value, path))
  })

  test("indexed queries never revisit document properties, including options", () => {
    let reads = 0
    const value = document({
      system: [{ get text() { reads++; return "aaaa" } }], messages: ["bbbb"],
      options: { get enabled() { reads++; return true } },
    })
    const estimate = createCacheEstimator(value)
    expect(reads).toBe(2)
    for (let index = 0; index < 20; index++) {
      expect(estimate(["system", 0, "text"])).toEqual(prefix(0))
      expect(estimate(["messages", 0])).toEqual(prefix(50))
      expect(estimate(["options", "enabled"])).toEqual({ percent: 100, kind: "options" })
      expect(estimate(["missing"])).toEqual(prefix(0))
    }
    expect(reads).toBe(2)
  })

  test("an index is a stable snapshot and a new index reflects document revisions", () => {
    const value = document({ system: ["aaaa"], messages: ["bbbb"], options: { enabled: true } })
    const old = createCacheEstimator(value)
    value.tools.read = "dddd"
    value.system[0] = "a".repeat(12)
    value.messages.push("cccc")
    delete value.options.enabled
    value.options.temperature = 0
    const current = createCacheEstimator(value)
    expect(old(["messages", 0])).toEqual(prefix(50))
    expect(current(["messages", 0])).toEqual(prefix(66))
    expect(old(["messages", 1])).toEqual(prefix(0))
    expect(current(["messages", 1])).toEqual(prefix(83))
    expect(old(["options", "enabled"])).toEqual({ percent: 100, kind: "options" })
    expect(current(["options", "enabled"])).toEqual({ percent: 0, kind: "options" })
    expect(old(["options", "temperature"])).toEqual({ percent: 0, kind: "options" })
    expect(current(["options", "temperature"])).toEqual({ percent: 100, kind: "options" })
  })

  test("immutable revisions reuse unchanged children under replaced ancestors", () => {
    let promptReads = 0
    let optionReads = 0
    const unchanged = { get text() { promptReads++; return "汉😀" } }
    const nested = { get enabled() { optionReads++; return true } }
    const value = document({ system: [{ text: "abcd" }, unchanged], messages: ["tail"], options: { nested } })
    const old = createCacheEstimator(value)
    const updated = createCacheEstimator({
      ...value,
      system: [{ text: "abcdefgh" }, unchanged],
      options: { ...value.options, extra: false },
    })

    expect(promptReads).toBe(1)
    expect(optionReads).toBe(1)
    expect(old(["system", 1, "text"])).toEqual(prefix(25))
    expect(updated(["system", 1, "text"])).toEqual(prefix(40))
    expect(old(["messages", 0])).toEqual(prefix(75))
    expect(updated(["messages", 0])).toEqual(prefix(80))
    expect(old(["options", "extra"])).toEqual({ percent: 0, kind: "options" })
    expect(updated(["options", "extra"])).toEqual({ percent: 100, kind: "options" })
    expect(updated(["options", "nested", "enabled"])).toEqual({ percent: 100, kind: "options" })
    expect(promptReads).toBe(1)
    expect(optionReads).toBe(1)
  })

  test("immutable insertions, reordering and deletions recalculate cached child offsets", () => {
    const first = { text: "abcd" }
    const second = { text: "汉" }
    const value = document({ messages: [first, second] })
    const old = createCacheEstimator(value)
    const reordered = createCacheEstimator({ ...value, messages: [second, first, { text: "😀" }] })
    const removed = createCacheEstimator({ ...value, messages: [first] })

    expect(old(["messages", 1, "text"])).toEqual(prefix(50))
    expect(reordered(["messages", 0, "text"])).toEqual(prefix(0))
    expect(reordered(["messages", 1, "text"])).toEqual(prefix(33))
    expect(reordered(["messages", 2, "text"])).toEqual(prefix(66))
    expect(removed(["messages", 0, "text"])).toEqual(prefix(0))
    expect(removed(["messages", 1])).toEqual(prefix(0))
    expect(old(["messages", 1, "text"])).toEqual(prefix(50))
  })

  test("immutable object reordering keeps native key order with reused subtree indexes", () => {
    const first = { text: "aaaa" }
    const second = { text: "bbbb" }
    const value = document({ tools: { first, second }, system: ["cccc"] })
    const old = createCacheEstimator(value)
    const updated = createCacheEstimator({ ...value, tools: { second, ["__proto__"]: first } })

    expect(old(["tools", "second", "text"])).toEqual(prefix(33))
    expect(updated(["tools", "second", "text"])).toEqual(prefix(0))
    expect(updated(["tools", "__proto__", "text"])).toEqual(prefix(33))
    expect(updated(["tools", "first"])).toEqual(prefix(0))
    expect(updated(["system", 0])).toEqual(prefix(66))
  })

  test("revisiting an older document identity refreshes deeply mutated cached branches", () => {
    const input = { type: "bbbb" }
    const value = document({
      tools: { read: { description: "aaaa", input } }, messages: ["cccc"], options: { nested: { enabled: true } },
    })
    const old = createCacheEstimator(value)
    createCacheEstimator({ ...value, messages: ["dddd"] })
    input.type = "b".repeat(12)
    value.options.nested = null
    const updated = createCacheEstimator(value)

    expect(old(["messages", 0])).toEqual(prefix(66))
    expect(updated(["messages", 0])).toEqual(prefix(80))
    expect(old(["options", "nested", "enabled"])).toEqual({ percent: 100, kind: "options" })
    expect(updated(["options", "nested", "enabled"])).toEqual({ percent: 0, kind: "options" })
    expect(updated(["options", "nested"])).toEqual({ percent: 100, kind: "options" })
  })

  test("path indexing cannot confuse punctuation, numeric strings or array indices", () => {
    const estimate = createCacheEstimator(document({ tools: {
      "a.b": { c: "aaaa" }, a: { "b.c": "bbbb" }, "list[0]": "cccc", list: ["dddd"], "": { "": "eeee" },
    } }))
    expect(estimate(["tools", "a.b", "c"])).toEqual(prefix(0))
    expect(estimate(["tools", "a", "b.c"])).toEqual(prefix(20))
    expect(estimate(["tools", "list[0]"])).toEqual(prefix(40))
    expect(estimate(["tools", "list", 0])).toEqual(prefix(60))
    expect(estimate(["tools", "list", "0"])).toEqual(prefix(0))
    expect(estimate(["tools", "", ""])).toEqual(prefix(80))
  })
})

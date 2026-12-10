import type { Json } from "../schema"

const chunkSize = 4096
const budget = 4
type Section = Json[] | Record<string, Json>
type EntryKey = string | number

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Search cancelled", "AbortError")
}

// Keep lowercase work bounded, without splitting an astral Unicode character.
function* lowerChunks(value: string): Generator<string> {
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + chunkSize, value.length)
    const last = value.charCodeAt(end - 1)
    const next = value.charCodeAt(end)
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--
    yield value.slice(start, end).toLowerCase()
    start = end
  }
}

function* contains(value: string, query: string): Generator<undefined, boolean> {
  let overlap = ""
  for (const chunk of lowerChunks(value)) {
    const text = overlap + chunk
    if (text.includes(query)) return true
    // Retain folded characters, since lowercasing can expand a code point.
    overlap = query.length > 1 ? text.slice(1 - query.length) : ""
    yield undefined
  }
  return false
}

function* children(value: Section): Generator<Json> {
  if (Array.isArray(value)) {
    yield* value
    return
  }
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    yield key
    yield value[key]
  }
}

function* matches(value: Json, query: string): Generator<undefined, boolean> {
  // Iterator frames avoid recursive call-stack growth and eager copies of
  // potentially large nested arrays or object entry lists.
  const stack: Iterator<Json>[] = [[value][Symbol.iterator]()]
  while (stack.length) {
    const next = stack[stack.length - 1].next()
    yield undefined
    if (next.done) {
      stack.pop()
      continue
    }
    const item = next.value
    if (item !== null && typeof item === "object") stack.push(children(item))
    else if (yield* contains(String(item), query)) return true
  }
  return false
}

function* keys(value: Section): Generator<EntryKey> {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) yield index
    return
  }
  for (const key in value) if (Object.hasOwn(value, key)) yield key
}

function* scan(value: Section, query: string): Generator<EntryKey | undefined> {
  const parts: string[] = []
  for (const chunk of lowerChunks(query.trim())) {
    parts.push(chunk)
    yield undefined
  }
  const needle = parts.join("")
  for (const key of keys(value)) {
    if (!needle || (typeof key === "string" && (yield* contains(key, needle)))
      || (yield* matches((value as Record<EntryKey, Json>)[key], needle))) yield key
    else yield undefined
  }
}

/**
 * Return original array indices or own object keys in native enumeration order.
 * The trimmed query is a literal, case-insensitive substring of an original
 * object key or any nested scalar's string spelling (including false and null).
 * Blank queries return every entry; array indices are not searchable content.
 * Uses plain Unicode lowercasing, without locale rules or normalization.
 * Work yields to the event loop after roughly 4 ms, including inside long text.
 * Cancellation rejects with a DOMException named AbortError, even for blanks.
 * Does not mutate or cache the input; keep it stable while the search is pending.
 */
export async function findEntries(value: Json[] | Record<string, Json>, query: string, signal?: AbortSignal): Promise<(string | number)[]> {
  cancelled(signal)
  const result: EntryKey[] = []
  let deadline = performance.now() + budget
  for (const key of scan(value, query)) {
    if (key !== undefined) result.push(key)
    cancelled(signal)
    if (performance.now() < deadline) continue
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    cancelled(signal)
    deadline = performance.now() + budget
  }
  cancelled(signal)
  return result
}

/** Bounded, shallow collapsed-row text; never serializes a nested payload. */
export function preview(value: Json, limit = 90): string {
  const width = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 90
  if (!width) return ""
  const atom = (item: Json): string => {
    if (typeof item === "string") return item.slice(0, width + 1).replace(/\s+/g, " ")
    if (Array.isArray(item)) return `[${item.length} ${item.length === 1 ? "item" : "items"}]`
    if (item !== null && typeof item === "object") return "{…}"
    return String(item)
  }
  let text = atom(value)
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const parts: string[] = []
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      if (parts.length === 3) { parts.push("…"); break }
      parts.push(`${key.slice(0, width + 1)}: ${atom(value[key])}`)
    }
    text = parts.length ? `{ ${parts.join(", ")} }` : "{}"
  }
  return text.length > width ? `${text.slice(0, width - 1)}…` : text
}

import type { Document, Json } from "../schema"

type Path = readonly (string | number)[]

// Integer quarter-units avoid rounding individual values: ASCII = 1/4,
// each non-ASCII Unicode code point (including an emoji) = 1.
function textUnits(text: string): number {
  let units = 0
  for (const character of text) units += character.codePointAt(0)! <= 0x7f ? 1 : 4
  return units
}

/**
 * Build an indexed, display-only estimate of the prefix before each edited node.
 * Order: tools -> system -> messages, then native object-key / array order.
 * Only scalar values contribute: raw string characters and the textual spelling
 * of numbers, booleans and null. Keys, JSON punctuation, empty containers and
 * provider-specific framing/media costs are deliberately not modeled.
 * ASCII characters weigh 1/4; other Unicode code points weigh 1. The returned
 * percentage is floor(prefix weight / total prompt weight * 100), not a token
 * count, a provider's exact cacheable limit, or a guarantee of a cache hit.
 *
 * A container path starts before all its children. Invalid paths and zero-weight
 * prompts return 0. Array segments must be integer numbers, object keys strings.
 * Options are excluded from prompt weight: an existing options path returns 100
 * as a display ceiling only; actual option changes/cache eligibility are decided
 * by the provider. Missing options paths still return 0 with kind "options".
 * The index is a snapshot with no retained document references or mutations.
 * Build it once per document revision (e.g. in a GUI createMemo); later queries
 * only look up their path and never traverse the document again. Recreate the
 * estimator after any edits/insertions/deletions, including in-place mutations.
 */
export function createCacheEstimator(document: Document): (path: Path) => { percent: number; kind: "prefix" | "options" } {
  // JSON array encoding preserves string/number distinctions and punctuation in
  // keys; a dot-joined key would collide for ["a.b", "c"] and ["a", "b.c"].
  const offsets = new Map<string, number>()
  const optionPaths = new Set<string>()
  let total = 0
  const visit = (value: Json, path: Path, options = false): void => {
    const key = JSON.stringify(path)
    if (options) optionPaths.add(key)
    else offsets.set(key, total)
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, index], options))
    } else if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) visit(item, [...path, key], options)
    } else if (!options) {
      total += textUnits(typeof value === "string" ? value : String(value))
    }
  }
  for (const key of ["tools", "system", "messages"] as const) visit(document[key], [key])
  visit(document.options, ["options"], true)

  return (path) => {
    const key = JSON.stringify(path)
    if (path[0] === "options") return { percent: optionPaths.has(key) ? 100 : 0, kind: "options" }
    const prefix = offsets.get(key)
    return { percent: total > 0 && prefix !== undefined ? Math.max(0, Math.min(100, Math.floor(prefix * 100 / total))) : 0, kind: "prefix" }
  }
}

/** One-off convenience wrapper; use createCacheEstimator for multiple fields. */
export function estimateCachePrefix(document: Document, path: Path): { percent: number; kind: "prefix" | "options" } {
  return createCacheEstimator(document)(path)
}

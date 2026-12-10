import type { Document, Json } from "../schema"

type Path = readonly (string | number)[]

type IndexedNode = {
  units: number
  children?: ReadonlyMap<string | number, { offset: number; node: IndexedNode }>
}

const emptyNode: IndexedNode = { units: 0 }
let promptNodes = new WeakMap<object, IndexedNode>()
let optionNodes = new WeakMap<object, IndexedNode>()
const indexedDocuments = new WeakSet<Document>()

// Integer quarter-units avoid rounding individual values: ASCII = 1/4,
// each non-ASCII Unicode code point (including an emoji) = 1.
function textUnits(text: string): number {
  let units = 0
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index)
    units += code <= 0x7f ? 1 : 4
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) index++
    }
  }
  return units
}

function indexNode(value: Json, cache: WeakMap<object, IndexedNode>, weighted: boolean): IndexedNode {
  if (value === null || typeof value !== "object") {
    if (!weighted) return emptyNode
    return { units: typeof value === "string" ? textUnits(value) : String(value).length }
  }
  const cached = cache.get(value)
  if (cached) return cached

  let units = 0
  const children = new Map<string | number, { offset: number; node: IndexedNode }>()
  const append = (key: string | number, item: Json): void => {
    const node = indexNode(item, cache, weighted)
    children.set(key, { offset: units, node })
    units += node.units
  }
  if (Array.isArray(value)) value.forEach((item, index) => append(index, item))
  else for (const [key, item] of Object.entries(value)) append(key, item)

  const node = { units, children }
  cache.set(value, node)
  return node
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
 * New immutable document revisions reuse weakly cached subtree indexes; only
 * changed ancestors and leaves are rebuilt. Reusing a document identity forces
 * a fresh index for compatibility with in-place edits, including nested edits.
 * Shared branches between different document identities must stay immutable.
 * Build once per revision (e.g. in a GUI createMemo); queries follow indexed
 * children in O(path length), without serializing paths or reading the document.
 */
export function createCacheEstimator(document: Document): (path: Path) => { percent: number; kind: "prefix" | "options" } {
  // Identity reuse can hide arbitrary nested mutations. Do not trust any cached
  // descendant in that case; existing estimator snapshots remain independent.
  if (indexedDocuments.has(document)) {
    promptNodes = new WeakMap()
    optionNodes = new WeakMap()
  }
  indexedDocuments.add(document)

  const roots = new Map<string, { offset: number; node: IndexedNode }>()
  let total = 0
  for (const key of ["tools", "system", "messages"] as const) {
    const node = indexNode(document[key], promptNodes, true)
    roots.set(key, { offset: total, node })
    total += node.units
  }
  roots.set("options", { offset: 0, node: indexNode(document.options, optionNodes, false) })

  return (path) => {
    const kind = path[0] === "options" ? "options" : "prefix"
    let child = typeof path[0] === "string" ? roots.get(path[0]) : undefined
    if (!child) return { percent: 0, kind }
    let prefix = child.offset
    for (let index = 1; index < path.length; index++) {
      child = child.node.children?.get(path[index]!)
      if (!child) return { percent: 0, kind }
      prefix += child.offset
    }
    if (kind === "options") return { percent: 100, kind }
    return { percent: total > 0 ? Math.max(0, Math.min(100, Math.floor(prefix * 100 / total))) : 0, kind }
  }
}

/** One-off convenience wrapper; use createCacheEstimator for multiple fields. */
export function estimateCachePrefix(document: Document, path: Path): { percent: number; kind: "prefix" | "options" } {
  return createCacheEstimator(document)(path)
}

import type { Plugin } from "@opencode/plugin"
import {
  Capture, CaptureSummary, Document, SessionState, Settings, defaultSessionState, defaultSettings,
} from "./schema"

const prefix = "request-controls/"
const segment = (value: string) => encodeURIComponent(value)
const sessionKey = (id: string) => `${prefix}sessions/${segment(id)}`
const capturePrefix = (id: string) => `${prefix}captures/${segment(id)}/`
const summaryKey = (id: string) => `${prefix}capture-summaries/${segment(id)}`
const CaptureIndex = CaptureSummary.array()
const newestFirst = (a: CaptureSummary, b: CaptureSummary) => b.created - a.created || b.id.localeCompare(a.id)
const summary = (capture: Capture) => CaptureSummary.strip().parse(capture)

/** All durable state lives in the plugin's location-scoped storage, never the core database. */
export function createStore(storage: Plugin.Context["storage"]) {
  const pending = new Map<string, Promise<unknown>>()
  const serial = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
    pending.set(key, next)
    void next.finally(() => {
      if (pending.get(key) === next) pending.delete(key)
    }).catch(() => {})
    return next
  }
  const state = async (sessionID: string, includeBaseline = true): Promise<SessionState> => {
    const value = (await storage.get(sessionKey(sessionID))) ?? structuredClone(defaultSessionState)
    // Summary readers must not walk/clone either baseline document. Copy only
    // the other fields before validation, leaving the stored state untouched.
    if (!includeBaseline && value !== null && typeof value === "object" && !Array.isArray(value))
      return SessionState.parse(Object.fromEntries(Object.keys(value).filter((key) => key !== "baseline").map((key) => [key, (value as Record<string, unknown>)[key]])))
    return SessionState.parse(value)
  }

  const find = async (sessionID: string, captureID: string, includeWire = true): Promise<Capture | undefined> => {
    const value = await storage.get(`${capturePrefix(sessionID)}${segment(captureID)}`)
    if (value === undefined) return undefined
    // Storage already returns JSON. Skip walking/cloning wire evidence when only the
    // editor document is requested, while still validating every returned field.
    if (!includeWire && value !== null && typeof value === "object" && !Array.isArray(value) &&
      "wire" in value && Array.isArray(value.wire)) return Capture.parse({ ...value, wire: [] })
    return Capture.parse(value)
  }
  const get = async (sessionID: string, captureID: string, includeWire = true): Promise<Capture> => {
    const value = await find(sessionID, captureID, includeWire)
    if (value === undefined) throw new Error("Request capture not found in this session")
    return value
  }
  const all = async (sessionID: string): Promise<Capture[]> => {
    const result: Capture[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix: capturePrefix(sessionID), after, limit: 100 })
      result.push(...page.entries.map((entry) => Capture.parse(entry.value)))
      after = page.next
    } while (after !== undefined)
    return result.sort(newestFirst)
  }
  // Called under the capture lock so legacy migration cannot race a put or prune.
  // The index contains only summaries; full captures remain the source of truth.
  const summaries = async (sessionID: string): Promise<CaptureSummary[]> => {
    const value = await storage.get(summaryKey(sessionID))
    if (value !== undefined) return CaptureIndex.parse(value).sort(newestFirst)
    const index = (await all(sessionID)).map(summary)
    await storage.set(summaryKey(sessionID), index)
    return index
  }
  return {
    state,
    update: (sessionID: string, transform: (state: SessionState) => SessionState | void) =>
      serial(sessionKey(sessionID), async () => {
        const current = await state(sessionID)
        const next = SessionState.parse(transform(current) ?? current)
        await storage.set(sessionKey(sessionID), next)
        return next
      }),
    settings: async (): Promise<Settings> =>
      Settings.parse((await storage.get(`${prefix}settings`)) ?? structuredClone(defaultSettings)),
    configure: async (input: Settings) => {
      const settings = Settings.parse(input)
      await storage.set(`${prefix}settings`, settings)
      return settings
    },
    find,
    get,
    all,
    list: (sessionID: string) => serial(capturePrefix(sessionID), () => summaries(sessionID)),
    put: async (capture: Capture, request?: Document) => {
      const value = Capture.parse(capture)
      return serial(capturePrefix(value.sessionID), async () => {
        const index = await storage.get(summaryKey(value.sessionID))
        const next = index === undefined ? undefined : CaptureIndex.parse(index).filter((item) => item.id !== value.id)
        // Keep the pre-output request separately for recovery, without extending the shared Capture contract.
        if (request !== undefined)
          await storage.set(`${prefix}requests/${segment(value.sessionID)}/${segment(value.id)}`, Document.parse(request))
        await storage.set(`${capturePrefix(value.sessionID)}${segment(value.id)}`, value)
        if (next !== undefined) await storage.set(summaryKey(value.sessionID), [...next, summary(value)].sort(newestFirst))
      })
    },
    /** Manual native truncation owns this operation; recovery deliberately retains its history. */
    prune: (sessionID: string, messageIDs: readonly string[], selectedID: string) =>
      serial(capturePrefix(sessionID), async () => {
        const keep = new Set([...messageIDs, selectedID])
        const removed: string[] = []
        const index = await summaries(sessionID)
        for (const capture of index) {
          if (keep.has(capture.id)) continue
          await storage.remove(`${capturePrefix(sessionID)}${segment(capture.id)}`)
          await storage.remove(`${prefix}requests/${segment(sessionID)}/${segment(capture.id)}`)
          removed.push(capture.id)
        }
        const requests = `${prefix}requests/${segment(sessionID)}/`
        let after: string | undefined
        do {
          const page = await storage.scan({ prefix: requests, after, limit: 100 })
          for (const entry of page.entries) {
            const id = decodeURIComponent(entry.key.slice(requests.length))
            if (keep.has(id)) continue
            await storage.remove(entry.key)
            if (!removed.includes(id)) removed.push(id)
          }
          after = page.next
        } while (after !== undefined)
        await storage.set(summaryKey(sessionID), index.filter((capture) => keep.has(capture.id)))
        return removed
      }),
    request: async (sessionID: string, captureID: string): Promise<Document | undefined> => {
      const value = await storage.get(`${prefix}requests/${segment(sessionID)}/${segment(captureID)}`)
      return value === undefined ? undefined : Document.parse(value)
    },
  }
}

export type CaptureStore = ReturnType<typeof createStore>

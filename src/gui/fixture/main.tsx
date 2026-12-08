import { createMemo, createSignal, Show } from "solid-js"
import { render } from "solid-js/web"
import { Command, Panel, SettingsPage, Slot, Style, type Context, type MountedSession, type PanelProps } from "@opencode/plugin/gui"
import plugin from "../../gui"
import type { Capture, Settings } from "../../schema"
import { installContext } from "./public-sdk"

// This is a standalone browser fixture, not an alternative production host.
const calls: Array<{ method: string; input: unknown }> = []
const listeners = new Map<string, Set<(event: unknown) => void>>()
const captures: Record<string, Capture> = Object.fromEntries(["main", "child"].map((id) => [id, {
  id: `capture-${id}`, sessionID: id, assistantMessageID: "z-assistant", created: 1_800_000_000_000,
  model: { providerID: "fixture", id: "model" }, status: "completed", filesAvailable: true,
  document: {
    version: 1, system: [{ type: "text", text: `System ${id}` }],
    messages: [{ role: "user", content: [{ type: "text", text: `Question ${id}` }] }],
    tools: { check: { description: "Check", parameters: { type: "object" } } },
    options: { temperature: 0.7, max_tokens: 4096, stream: true },
  },
  wire: [{ transport: "http", at: 1_800_000_000_000, body: JSON.stringify({ model: "fixture", max_tokens: 4096 }) }],
  originalMessageIDs: ["z-assistant"],
}]))
let settings: Settings = { enabled: true, rules: [] }
const paused = new Set<string>()
const record = (method: string, input: unknown) => { calls.push({ method, input: structuredClone(input) }) }
const notify = (event: string, data: unknown) => listeners.get(event)?.forEach((handler) => handler({ data }))
const rpc = {
  list: async (input: { sessionID: string }) => ({ captures: [captures[input.sessionID]], state: { paused: paused.has(input.sessionID), attempts: 0, suppressReports: [], wakeIDs: [] } }),
  get: async (input: { sessionID: string }) => structuredClone(captures[input.sessionID]),
  pause: async (input: { sessionID: string }) => { record("pause", input); paused.add(input.sessionID); return { ...input, paused: true } },
  resume: async (input: { sessionID: string }) => { record("resume", input); paused.delete(input.sessionID); return { ...input, paused: false } },
  restoreFiles: async (input: unknown) => { record("restoreFiles", input); throw new Error("git restore failed: fixture index.lock exists") },
  save: async (input: unknown) => { record("save", input); return { sessionID: "main", paused: true } },
  fork: async (input: unknown) => { record("fork-baseline", input); return { sessionID: "fork", paused: true } },
  settings: async () => structuredClone(settings),
  configure: async (input: Settings) => { record("configure", input); settings = structuredClone(input); notify("settingsUpdated", {}); return structuredClone(settings) },
  events: {
    on(event: string, handler: (event: unknown) => void) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(handler)
      return () => { listeners.get(event)?.delete(handler) }
    },
  },
}
const client = {
  rpc: () => rpc,
  message: { list: async (input: { cursor?: string }) => {
    record("message.list", input)
    return input.cursor
      ? { data: [{ id: "a-next", type: "user" }], cursor: {} }
      : { data: [{ id: "z-assistant", type: "assistant" }], cursor: { next: "second-page" } }
  } },
  session: {
    revert: {
      stage: async (input: unknown) => { record("stage", input) },
      commit: async (input: unknown) => { record("commit", input) },
    },
    fork: async (input: unknown) => { record("fork", input); return { id: "fork" } },
  },
}

function Fixture() {
  const [locale, setLocale] = createSignal("zh-CN")
  const [sessionID, setSessionID] = createSignal("main")
  const [page, setPage] = createSignal("panel")
  const session = createMemo(() => ({ id: sessionID(), key: `fixture\n${sessionID()}`, server: { id: "fixture", client }, directory: "fixture", visit: {} }) as unknown as MountedSession)
  const registrations = new Map<unknown, unknown>()
  const context = {
    id: "request-controls", client, signal: new AbortController().signal, stores: {}, icons: {},
    locale: { locale },
    sessions: { current: session },
    layout: { open: () => setPage("panel"), state: () => "visible", settings: () => setPage("settings") },
    tabs: { open: (input: unknown) => record("tabs.open", input) },
    add(registry: unknown, entry: unknown) {
      registrations.set(registry, typeof entry === "function" ? createMemo(entry as () => unknown) : () => entry)
      return () => { registrations.delete(registry) }
    },
  } as unknown as Parameters<NonNullable<typeof plugin.setup>>[0]
  installContext(context as Context)
  plugin.setup!(context)
  const read = <T,>(registry: unknown) => (registrations.get(registry) as () => T)()
  const panel = read<Panel>(Panel)
  const settingsPage = read<SettingsPage>(SettingsPage)
  const slot = read<Slot>(Slot)
  const command = read<Command>(Command)
  const props = { get session() { return session() }, tab: panel.list({ session: session(), screen: {} as PanelProps["screen"], open: ["requests"] })[0]!, screen: {} } as PanelProps
  Object.assign(window, { fixture: { calls, emit: notify } })

  return <>
    <style>{read<string>(Style)}</style>
    <nav id="fixture-nav" aria-label="Fixture controls">
      <button onClick={() => setSessionID(sessionID() === "main" ? "child" : "main")}>Route main / child</button>
      <button onClick={() => setLocale(locale() === "zh-CN" ? "en-US" : "zh-CN")}>Switch language</button>
      <button onClick={() => command.run()}>Run plugin command</button>
      <Show when={slot.at === "session.header"}>{slot.at === "session.header" && slot.render({ get session() { return session() }, screen: props.screen, active: true, compact: false })}</Show>
    </nav>
    <Show when={page() === "panel"} fallback={<main id="fixture-settings">{settingsPage.render({})}</main>}>
      <main id="fixture-panel">{panel.render(props)}</main>
    </Show>
  </>
}

render(() => <Fixture />, document.getElementById("app")!)

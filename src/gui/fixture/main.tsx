import { createMemo, createSignal, For, Show, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { Command, Panel, SettingsPage, Slot, Style, type Context, type MountedSession, type PanelProps, type UiIconButtonProps } from "@opencode/plugin/gui"
import plugin from "../../gui"
import type { Capture, Json, Settings } from "../../schema"
import { installContext } from "./public-sdk"
import { Annotations } from "./metrics"

// This is a standalone browser fixture, not an alternative production host.
const calls: Array<{ method: string; input: unknown }> = []
const fetches: Array<{ sessionID: string; captureID: string; includeWire?: boolean }> = []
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
const older: Capture = { ...structuredClone(captures.main), id: "capture-main-older", assistantMessageID: "old-assistant", created: captures.main.created - 1000 }
older.document.messages = [{ role: "user", content: [{ type: "text", text: "Question older" }] }]
const large = new URLSearchParams(location.search).has("large")
if (large) {
  const body = "Long history payload 中文 😀\n".repeat(512)
  older.document.messages = Array.from({ length: 600 }, (_, index) => ({ role: "user", content: [{ type: "text", text: `Message ${index + 1}\n${body}` }] }))
  older.document.tools = Object.fromEntries(Array.from({ length: 160 }, (_, index) => [`tool_${index}`, { description: `Tool ${index}`, parameters: { type: "object", properties: {} } }]))
  older.wire = [{ transport: "http", at: older.created, body: JSON.stringify(older.document) }]
  const first = older.document.messages[0] as Record<string, Json>
  first.metadata = { experimental: { instructions: [{ key: "core/codemode", text: "Nested instruction ".repeat(1000) }] } }
  const content = first.content as Json[]
  ;(content[0] as Record<string, Json>).providerMetadata = { fixture: { reasoningEncryptedContent: "opaque".repeat(150000) } }
  older.wire = [{ transport: "http", at: older.created, body: JSON.stringify(older.document) }]
}
const sessionCaptures = (sessionID: string) => sessionID === "main" ? [older, captures.main] : [captures[sessionID]]
// Reconstructed requests can be fetched without changing the native-history action fixture.
const historyCaptures = new Map<string, Capture>()
const historyKey = (sessionID: string, captureID: string) => JSON.stringify([sessionID, captureID])
let settings: Settings = { enabled: true, rules: [] }
const paused = new Set<string>()
const record = (method: string, input: unknown) => { calls.push({ method, input: JSON.parse(JSON.stringify(input)) }) }
const notify = (event: string, data: unknown) => listeners.get(event)?.forEach((handler) => handler({ data }))
const rpc = {
  list: async (input: { sessionID: string }) => ({ captures: sessionCaptures(input.sessionID).map(({ document, wire, originalMessageIDs, ...summary }) => summary), state: { paused: paused.has(input.sessionID), attempts: 0, suppressReports: [], wakeIDs: [] } }),
  get: async (input: { sessionID: string; captureID: string; includeWire?: boolean }) => {
    fetches.push({ ...input })
    const capture = sessionCaptures(input.sessionID).find((value) => value.id === input.captureID) ?? historyCaptures.get(historyKey(input.sessionID, input.captureID))!
    return structuredClone(input.includeWire === false ? { ...capture, wire: [] } : capture)
  },
  reconstruct: async (input: { sessionID: string; assistantMessageID: string; history?: Json[] }) => {
    record("reconstruct", input)
    const existing = historyCaptures.get(historyKey(input.sessionID, input.assistantMessageID))
    if (existing) return structuredClone(existing)
    if (!input.history) throw { type: "REQUEST_CONTROLS_HISTORY_REQUIRED", message: "REQUEST_CONTROLS_HISTORY_REQUIRED", data: {} }
    const capture: Capture = {
      id: input.assistantMessageID, sessionID: input.sessionID, assistantMessageID: input.assistantMessageID,
      created: 1, model: { providerID: "fixture", id: "model" }, status: "completed", provenance: "history", filesAvailable: false,
      document: {
        version: 1, system: [],
        messages: [{ role: "user", content: [{ type: "text", text: `Question history ${input.sessionID}` }] }],
        tools: {}, options: {},
      },
      wire: [], originalMessageIDs: ["history-user"], inherit: ["system", "tools", "options"],
    }
    historyCaptures.set(historyKey(input.sessionID, capture.id), capture)
    return structuredClone(capture)
  },
  pause: async (input: { sessionID: string }) => { record("pause", input); paused.add(input.sessionID); return { ...input, paused: true } },
  validate: async (input: { sessionID: string; captureID: string; document: Capture["document"] }) => {
    record("validate", { sessionID: input.sessionID, captureID: input.captureID })
    const invalid = input.document.messages.some((message) => message !== null && typeof message === "object" && !Array.isArray(message) && Array.isArray(message.content) && message.content.some((part) => part !== null && typeof part === "object" && !Array.isArray(part) && part.type === "tool-call" && !part.name))
    if (invalid) throw new Error("Invalid tool name")
    return { valid: true as const }
  },
  resume: async (input: { sessionID: string }) => { record("resume", input); paused.delete(input.sessionID); return { ...input, paused: false } },
  rewind: async (input: { sessionID: string; assistantMessageID: string }) => { record("rewind", input); paused.add(input.sessionID); return { sessionID: input.sessionID, paused: true } },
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
  message: { list: async (input: { sessionID: string; cursor?: string; order?: string }) => {
    if (input.cursor && input.order) throw new Error("Cursor cannot be combined with order")
    record("message.list", input)
    return input.cursor
      ? { data: [{ id: "a-next", type: "user" }], cursor: {} }
      : { data: [
        { id: "history-user", type: "user" },
        // This old assistant has no capture, but still has a native rewind/fork boundary.
        { id: "uncaptured", type: "assistant" },
        { id: "uncaptured-next", type: "user" },
        ...(input.sessionID === "main" ? [{ id: "old-assistant", type: "assistant" }] : []),
        { id: "z-assistant", type: "assistant" },
      ], cursor: { next: "second-page" } }
  } },
  session: {
    revert: {
      stage: async (input: unknown) => { record("stage", input) },
      commit: async (input: unknown) => { record("commit", input) },
    },
    fork: async (input: { sessionID: string; before?: string }) => { record("fork", input); return { id: input.before === "uncaptured-next" ? "fork-history" : "fork" } },
  },
}

// Artwork copied from the host SDK's packages/ui/src/icons/catalog.ts.
const iconArtwork: Record<string, { viewBox: string; body: string }> = {
  "pencil-line": { viewBox: "0 0 20 20", body: '<path d="M9.58301 17.9166H17.9163M17.9163 5.83325L14.1663 2.08325L2.08301 14.1666V17.9166H5.83301L17.9163 5.83325Z" stroke="currentColor" stroke-linecap="square"/>' },
  reset: { viewBox: "0 0 16 16", body: '<path d="M2.5 6.5H12.5C13.0523 6.5 13.5 6.94772 13.5 7.5V10.5C13.5 11.0523 13.0523 11.5 12.5 11.5H8.5M5.5 9.5L2.5 6.5L5.5 3.5" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/>' },
  fork: { viewBox: "0 0 16 16", body: '<path d="M8.39211 13.5L8.39211 8.10506C8.39211 8.03787 8.36505 7.9735 8.31705 7.92648L2.77783 2.50007M6.77783 2.50007L2.77783 2.50007L2.77783 6.50007M13.5002 6.50007L13.5002 2.50007L9.5002 2.50007M13.5002 2.50007L10 6" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/>' },
  plus: { viewBox: "0 0 16 16", body: '<path d="M8 2.5V8M8 8V13.5M8 8H2.5M8 8H13.5" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/>' },
  trash: { viewBox: "0 0 16 16", body: '<path d="M5.5 4.5H2.5L4 14.5H12L13.5 4.5H10.5M5.5 4.5V1.5H10.5V4.5M5.5 4.5H10.5M6.5 11.5L6 7M9.5 11.5L10 7" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/>' },
  "arrow-up": { viewBox: "0 0 16 16", body: '<path d="M8 12.5V3.5M11.5 7L8 3.5L4.5 7" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/>' },
  "chevron-down": { viewBox: "0 0 16 16", body: '<g transform="rotate(180 8 8)"><path d="M4.5 9.5L8 6.5L11.5 9.5" stroke-linecap="round" stroke-linejoin="round" stroke="currentColor"/></g>' },
  close: { viewBox: "0 0 16 16", body: '<path d="M4.5 11.5L8 8M8 8L11.5 4.5M8 8L4.5 4.5M8 8L11.5 11.5" stroke-linecap="round" stroke="currentColor"/>' },
  stop: { viewBox: "0 0 16 16", body: '<path d="M13 3H3V13H13V3Z" fill="currentColor"/>' },
  "chevron-double-right": { viewBox: "0 0 20 20", body: '<path d="M11.6654 13.3346L14.9987 10.0013L11.6654 6.66797M5.83203 13.3346L9.16536 10.0013L5.83203 6.66797" stroke="currentColor" stroke-linecap="square"/>' },
}

function Fixture() {
  const [locale, setLocale] = createSignal("zh-CN")
  const [sessionID, setSessionID] = createSignal("main")
  const [page, setPage] = createSignal("panel")
  const [metrics, setMetrics] = createSignal(true)
  let anchor!: HTMLSpanElement
  const metricsValues = createMemo(() => [...sessionCaptures(sessionID()), { assistantMessageID: "uncaptured", created: 1 }].map((value) => ({
    id: value.assistantMessageID, created: value.created, partIDs: [`part-${value.assistantMessageID}`], toolFiles: {},
    model: "model", provider: "fixture", channel: undefined, responseID: undefined,
    input: 100, uncached: 10, output: 50, reasoning: 0, cacheRead: 90, cacheWrite: 0,
    ttft: 1.2, duration: 3, tps: 20, hitRate: 0.9, error: undefined,
  })))
  const session = createMemo(() => ({ id: sessionID(), key: `fixture\n${sessionID()}`, server: { id: "fixture", client, data: { session: { get: (id: string) => ({ title: `Fixture ${id}` }) } } }, directory: "fixture", visit: {} }) as unknown as MountedSession)
  const registrations = new Map<unknown, unknown>()
  const context = {
    id: "request-controls", client, signal: new AbortController().signal, stores: {}, icons: {},
    locale: { locale },
    sessions: { current: session },
    layout: { open: () => setPage("panel"), state: () => "visible", settings: () => setPage("settings") },
    tabs: { open: (input: unknown) => record("tabs.open", input) },
    ui: {
      IconButton: (props: UiIconButtonProps) => <button class={props.class} type="button" aria-label={props.label} title={props.label} disabled={props.disabled} onClick={props.onClick}
        data-fixture-icon={props.icon} data-fixture-variant={props.variant} data-fixture-size={props.size}>
        <svg width="16" height="16" viewBox={iconArtwork[props.icon]?.viewBox} fill="none" aria-hidden="true" innerHTML={iconArtwork[props.icon]?.body ?? ""} />
      </button>,
      Tooltip: (props: { children: JSX.Element }) => props.children,
    },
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
  Object.assign(window, { fixture: {
    calls, fetches, emit: notify, largeBytes: large ? older.wire[0].body.length : 0,
  } })

  return <div id="fixture-session">
    <style>{read<string>(Style)}</style>
    <style>{`
      #fixture-session { position:relative; }
      #fixture-timeline { height:370px; overflow:auto; margin-bottom:12px; }
      [data-slot="session-turn-assistant-content"] { margin-left:280px; }
      [data-component="text-part"] { min-height:54px; padding:12px; border-bottom:1px solid #8884; }
      .rm-gutter-layer { position:absolute; inset:0; pointer-events:none; }
      .rm-gutter-annotation { position:absolute; pointer-events:auto; width:228px; }
      .rm-gutter-badge { padding:1px 0 1px 9px; border-left:2px solid #8884; font-size:11px; }
      .rm-gutter-badge + .rm-gutter-badge { margin-top:10px; }
      .rm-gutter-cost { display:flex; justify-content:space-between; }
      .rm-gutter-columns { display:flex; justify-content:space-between; }
      .rm-gutter-columns dl { display:grid; grid-template-columns:auto auto; margin:0; }
      .rm-gutter-columns dd { margin:0 0 0 8px; }
      .rc-icon-action { border:0; background:transparent; width:24px; height:24px; padding:4px; cursor:pointer; }
      .rc-icon-action:hover { background:#8882; }
      @media(max-width:600px) { #fixture-timeline { display:none; } }
    `}</style>
    <nav id="fixture-nav" aria-label="Fixture controls">
      <button onClick={() => setSessionID(sessionID() === "main" ? "child" : "main")}>Route main / child</button>
      <button onClick={() => setLocale(locale() === "zh-CN" ? "en-US" : "zh-CN")}>Switch language</button>
      <button onClick={() => command.run()}>Run plugin command</button>
      <button onClick={() => setMetrics((value) => !value)}>Toggle metrics</button>
      <span ref={anchor} />
      <Show when={slot.at === "session.header"}>{slot.at === "session.header" && slot.render({ get session() { return session() }, screen: props.screen, active: true, compact: false })}</Show>
    </nav>
    <div id="fixture-timeline" data-slot="session-timeline-scroll"><div class="scroll-view__viewport">
      <div data-timeline-row="AssistantPart"><div data-slot="session-turn-assistant-content">
        <For each={metricsValues()}>{(value) => <div data-component="text-part" data-timeline-part-id={`part-${value.id}`}>{value.id}</div>}</For>
      </div></div>
    </div></div>
    <Annotations anchor={anchor} active={metrics()} values={metricsValues()} multiplier={100} toolsExpanded={false} />
    <Show when={page() === "panel"} fallback={<main id="fixture-settings">{settingsPage.render({})}</main>}>
      <main id="fixture-panel">{panel.render(props)}</main>
    </Show>
  </div>
}

render(() => <Fixture />, document.getElementById("app")!)

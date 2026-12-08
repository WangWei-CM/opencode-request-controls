import { createMemo, createSignal, For, Show, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { Command, Panel, SettingsPage, Slot, Style, type Context, type MountedSession, type PanelProps, type UiIconButtonProps } from "@opencode/plugin/gui"
import plugin from "../../gui"
import type { Capture, Settings } from "../../schema"
import { installContext } from "./public-sdk"
import { Annotations } from "./metrics"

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
const older: Capture = { ...structuredClone(captures.main), id: "capture-main-older", assistantMessageID: "old-assistant", created: captures.main.created - 1000 }
older.document.messages = [{ role: "user", content: [{ type: "text", text: "Question older" }] }]
const sessionCaptures = (sessionID: string) => sessionID === "main" ? [older, captures.main] : [captures[sessionID]]
let settings: Settings = { enabled: true, rules: [] }
const paused = new Set<string>()
const record = (method: string, input: unknown) => { calls.push({ method, input: JSON.parse(JSON.stringify(input)) }) }
const notify = (event: string, data: unknown) => listeners.get(event)?.forEach((handler) => handler({ data }))
const rpc = {
  list: async (input: { sessionID: string }) => ({ captures: sessionCaptures(input.sessionID), state: { paused: paused.has(input.sessionID), attempts: 0, suppressReports: [], wakeIDs: [] } }),
  get: async (input: { sessionID: string; captureID: string }) => structuredClone(sessionCaptures(input.sessionID).find((value) => value.id === input.captureID)!),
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
  message: { list: async (input: { cursor?: string; order?: string }) => {
    if (input.cursor && input.order) throw new Error("Cursor cannot be combined with order")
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
      IconButton: (props: UiIconButtonProps) => <button class={props.class} type="button" aria-label={props.label} title={props.label} disabled={props.disabled} onClick={props.onClick}>
        <svg width="16" height="16" viewBox={props.icon === "pencil-line" ? "0 0 20 20" : "0 0 16 16"} fill="none" aria-hidden="true">
          <path stroke="currentColor" d={props.icon === "pencil-line"
            ? "M9.58301 17.9166H17.9163M17.9163 5.83325L14.1663 2.08325L2.08301 14.1666V17.9166H5.83301L17.9163 5.83325Z"
            : props.icon === "reset" ? "M2.5 6.5H12.5C13.0523 6.5 13.5 6.94772 13.5 7.5V10.5C13.5 11.0523 13.0523 11.5 12.5 11.5H8.5M5.5 9.5L2.5 6.5L5.5 3.5"
            : "M8.39211 13.5L8.39211 8.10506C8.39211 8.03787 8.36505 7.9735 8.31705 7.92648L2.77783 2.50007M6.77783 2.50007L2.77783 2.50007L2.77783 6.50007M13.5002 6.50007L13.5002 2.50007L9.5002 2.50007M13.5002 2.50007L10 6"} />
        </svg>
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
  Object.assign(window, { fixture: { calls, emit: notify } })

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

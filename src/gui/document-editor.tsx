import { usePlugin } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, For, Index, onCleanup, onMount, Show } from "solid-js"
import type { Document, Json } from "../schema"
import { createCacheEstimator } from "./cache-estimate"
import { formatDocument, parseDocument } from "./helpers"
import { text, type CopyKey } from "./i18n"

type Path = readonly (string | number)[]
type Tab = "system" | "messages" | "tools" | "options" | "raw"
type Kind = "string" | "number" | "boolean" | "null" | "array" | "object"
const kind = (value: Json): Kind => value === null ? "null" : Array.isArray(value) ? "array" : typeof value as Kind
const initial: Record<Kind, () => Json> = { string: () => "", number: () => 0, boolean: () => false, null: () => null, array: () => [], object: () => ({}) }

function AutoTextarea(props: { value: string; label: string; class: string; readOnly: boolean; onInput(value: string): void; onFocus?(): void; onBlur?(): void }) {
  let textarea!: HTMLTextAreaElement
  function fit() {
    if (!textarea?.isConnected || !textarea.getClientRects().length) return
    const scroller = textarea.closest<HTMLElement>(".rc-dialog-scroll, .rc-panel")
    const scrollTop = scroller?.scrollTop
    textarea.style.height = "0px"
    textarea.style.height = `${textarea.scrollHeight + 2}px`
    if (scroller && scrollTop !== undefined) scroller.scrollTop = scrollTop
  }
  createEffect(() => { props.value; fit() })
  onMount(() => {
    fit()
    let width = textarea.clientWidth
    const observer = new ResizeObserver(() => {
      if (width === textarea.clientWidth) return
      width = textarea.clientWidth
      fit()
    })
    observer.observe(textarea)
    onCleanup(() => observer.disconnect())
  })
  return <textarea ref={textarea} class={props.class} aria-label={props.label} value={props.value} readOnly={props.readOnly} spellcheck={false}
    onFocus={props.onFocus} onBlur={props.onBlur} onInput={(event) => { props.onInput(event.currentTarget.value); fit() }} />
}

function replaceAt(value: Json, path: Path, replacement: Json): Json {
  if (!path.length) return replacement
  const [key, ...rest] = path
  if (Array.isArray(value)) return value.map((item, index) => index === key ? replaceAt(item, rest, replacement) : item)
  if (value && typeof value === "object") return { ...value, [key]: replaceAt(value[key], rest, replacement) }
  return value
}

export function DocumentEditor(props: { value: string; onChange(value: string): void; busy: boolean; unknownCache?: boolean }) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [tab, setTab] = createSignal<Tab>("system")
  let root!: HTMLDivElement
  createEffect(() => {
    props.value; tab()
    root?.dispatchEvent(new Event("rc-overview-update", { bubbles: true }))
  })
  const parsed = createMemo(() => {
    try { return { document: parseDocument(props.value), error: "" } }
    catch (error) { return { document: undefined, error: String(error) } }
  })
  const document = () => parsed().document
  const estimate = createMemo(() => document() && createCacheEstimator(document()!))
  const tabs: { id: Tab; label: CopyKey }[] = [
    { id: "system", label: "tabSystem" }, { id: "messages", label: "tabMessages" },
    { id: "tools", label: "tabTools" }, { id: "options", label: "tabOptions" }, { id: "raw", label: "tabRaw" },
  ]
  function change(path: Path, value: Json) {
    const current = document()
    if (props.busy || !current) return
    props.onChange(formatDocument(replaceAt(current, path, value) as Document))
  }
  function at(path: Path): Json {
    let value: Json = document() ?? null
    for (const key of path) {
      if (value === null || typeof value !== "object") return null
      value = (value as Record<string | number, Json>)[key]
    }
    return value
  }
  function remove(path: Path) {
    const parent = path.slice(0, -1)
    const key = path.at(-1)
    const value = at(parent)
    if (Array.isArray(value)) change(parent, value.filter((_, index) => index !== key))
    else if (value && typeof value === "object") change(parent, Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)))
  }
  function move(path: Path, by: number) {
    const parent = path.slice(0, -1)
    const from = Number(path.at(-1))
    const value = at(parent)
    if (!Array.isArray(value) || from + by < 0 || from + by >= value.length) return
    const next = [...value]
    ;[next[from], next[from + by]] = [next[from + by], next[from]]
    change(parent, next)
  }
  function addField(path: Path) {
    const value = at(path)
    if (!value || Array.isArray(value) || typeof value !== "object") return
    let key = "field"
    for (let index = 2; Object.hasOwn(value, key); index++) key = `field${index}`
    change(path, { ...value, [key]: "" })
  }

  function Badge(input: { path: Path }) {
    const info = () => estimate()?.(input.path)
    return <span class="rc-cache-estimate" title={t(props.unknownCache ? "historyCache" : info()?.kind === "options" ? "cacheOptionsHint" : "cachePrefixHint")}
      aria-label={props.unknownCache ? t("historyCache") : `${t("cacheUpper")}: ${info()?.percent ?? 0}%`}>
      {props.unknownCache ? "—" : `${info()?.percent ?? 0}%`}
    </span>
  }

  function Action(input: { icon: "trash" | "plus" | "arrow-up" | "chevron-down"; label: CopyKey; disabled?: boolean; onClick(): void }) {
    return <ctx.ui.Tooltip value={t(input.label)}><ctx.ui.IconButton class="rc-icon-action" icon={input.icon} label={t(input.label)}
      variant="ghost-muted" size="small" disabled={props.busy || input.disabled} onClick={input.onClick} /></ctx.ui.Tooltip>
  }

  function Field(input: { path: Path; value: Json; label: string; removable?: boolean; ordered?: boolean }) {
    const [keyError, setKeyError] = createSignal("")
    const [focusedString, setFocusedString] = createSignal<boolean>()
    const type = () => kind(input.value)
    const inlineString = () => type() === "string" && input.label !== "text" && input.label !== "content"
      && (focusedString() ?? ((input.value as string).length <= 100 && !/[\r\n]/.test(input.value as string)))
    const siblings = () => {
      const value = at(input.path.slice(0, -1))
      return Array.isArray(value) ? value : []
    }
    function rename(name: string) {
      const parent = input.path.slice(0, -1)
      const old = input.path.at(-1)
      const object = at(parent)
      if (name === old || !object || Array.isArray(object) || typeof object !== "object") return
      if (Object.hasOwn(object, name)) { setKeyError(t("duplicateField")); return }
      setKeyError("")
      change(parent, Object.fromEntries(Object.entries(object).map(([key, value]) => [key === old ? name : key, value])))
    }
    return <div class="rc-json-field" data-field-path={JSON.stringify(input.path)}>
      <div class="rc-field-toolbar">
        <Badge path={input.path} />
        <Show when={input.removable && typeof input.path.at(-1) === "string"} fallback={<span class="rc-field-name">{input.label}</span>}>
          <input class="rc-field-key" aria-label={t("fieldName")} value={input.label} disabled={props.busy} onChange={(event) => rename(event.currentTarget.value)} />
        </Show>
        <Show when={inlineString()}>
          <input class="rc-scalar-value" aria-label={input.label} value={input.value as string} disabled={props.busy} spellcheck={false}
            onFocus={() => setFocusedString(true)} onBlur={() => setFocusedString(undefined)} onInput={(event) => change(input.path, event.currentTarget.value)} />
        </Show>
        <Show when={type() === "number"}>
          <input class="rc-scalar-value" type="number" aria-label={input.label} value={input.value as number} disabled={props.busy} onChange={(event) => {
            const value = event.currentTarget.valueAsNumber
            if (Number.isFinite(value)) change(input.path, value)
          }} />
        </Show>
        <Show when={type() === "boolean"}>
          <select class="rc-scalar-value" aria-label={input.label} value={String(input.value)} disabled={props.busy} onChange={(event) => change(input.path, event.currentTarget.value === "true")}>
            <option value="true">true</option><option value="false">false</option>
          </select>
        </Show>
        <Show when={type() === "null"}><code class="rc-null">null</code></Show>
        <select class="rc-field-type" aria-label={`${input.label} ${t("valueType")}`} value={type()} disabled={props.busy} onChange={(event) => change(input.path, initial[event.currentTarget.value as Kind]())}>
          <For each={Object.keys(initial) as Kind[]}>{(name) => <option value={name}>{t(`type${name}` as CopyKey)}</option>}</For>
        </select>
        <span class="rc-field-actions">
          <Show when={type() === "object"}><Action icon="plus" label="addField" onClick={() => addField(input.path)} /></Show>
          <Show when={type() === "array"}><Action icon="plus" label="addItem" onClick={() => change(input.path, [...input.value as Json[], ""])} /></Show>
          <Show when={input.ordered}>
            <Action icon="arrow-up" label="moveUp" disabled={input.path.at(-1) === 0} onClick={() => move(input.path, -1)} />
            <Action icon="chevron-down" label="moveDown" disabled={input.path.at(-1) === siblings().length - 1} onClick={() => move(input.path, 1)} />
          </Show>
          <Show when={input.removable}><Action icon="trash" label="deleteItem" onClick={() => remove(input.path)} /></Show>
        </span>
      </div>
      <Show when={keyError()}><p role="alert" class="rc-error">{keyError()}</p></Show>
      <Show when={type() === "string" && !inlineString()}>
        <AutoTextarea class="rc-text-value" label={input.label} value={input.value as string} readOnly={props.busy}
          onFocus={() => setFocusedString(false)} onBlur={() => setFocusedString(undefined)} onInput={(value) => change(input.path, value)} />
      </Show>
      <Show when={type() === "array"}>
        <div class="rc-nested-fields">
          <Index each={input.value as Json[]}>{(item, index) => <Field path={[...input.path, index]} value={item()} label={`#${index + 1}`} removable ordered />}</Index>
        </div>
      </Show>
      <Show when={type() === "object"}>
        <div class="rc-nested-fields">
          <For each={Object.keys(input.value as object)}>{(name) => <Field path={[...input.path, name]} value={(input.value as Record<string, Json>)[name]} label={name} removable />}</For>
        </div>
      </Show>
    </div>
  }

  return <div ref={root} class="rc-document-editor">
    <div class="rc-editor-tabs" role="tablist" aria-label={t("editorTabs")}>
      <For each={tabs}>{(item, index) => <button type="button" role="tab" aria-selected={tab() === item.id} tabIndex={tab() === item.id ? 0 : -1}
        onKeyDown={(event) => {
          const next = event.key === "ArrowRight" ? (index() + 1) % tabs.length : event.key === "ArrowLeft" ? (index() + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1
          if (next < 0) return
          event.preventDefault(); setTab(tabs[next].id)
          ;(event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus()
        }} onClick={() => setTab(item.id)}>{t(item.label)}</button>}</For>
    </div>
    <p class="rc-muted rc-cache-legend">{t(props.unknownCache ? "historyCache" : "cacheLegend")}</p>
    <Show when={tab() === "raw"} fallback={
      <Show when={document()} fallback={<p class="rc-error" role="alert">{t("fixRawFirst")} {parsed().error}</p>}>
        <div role="tabpanel" aria-label={t(tabs.find((item) => item.id === tab())!.label)}>
          <Show when={tab() === "system" || tab() === "messages"}>
            <div class="rc-section-actions"><Action icon="plus" label="addItem" onClick={() => change([tab()], [...document()![tab() as "system" | "messages"], tab() === "system" ? { type: "text", text: "" } : { role: "user", content: [{ type: "text", text: "" }] }])} /></div>
            <Index each={(document()?.[tab() as "system" | "messages"] ?? []) as Json[]}>{(item, index) => <section class="rc-document-item">
              <Field path={[tab(), index]} value={item()} label={`${t(tab() === "system" ? "systemItem" : "messageItem")} ${index + 1}`} removable ordered />
            </section>}</Index>
          </Show>
          <Show when={tab() === "tools" || tab() === "options"}>
            <div class="rc-section-actions"><Action icon="plus" label="addField" onClick={() => addField([tab()])} /></div>
            <For each={Object.keys(document()?.[tab() as "tools" | "options"] ?? {})}>{(name) => <section class="rc-document-item">
              <Field path={[tab(), name]} value={document()![tab() as "tools" | "options"][name]} label={name} removable />
            </section>}</For>
          </Show>
        </div>
      </Show>
    }>
      <div role="tabpanel" aria-label={t("tabRaw")}>
        <div class="rc-actions"><button type="button" disabled={props.busy || !document()} onClick={() => props.onChange(formatDocument(document()!))}>{t("formatJSON")}</button></div>
        <AutoTextarea class="rc-json rc-raw-editor" label={t("tabRaw")} value={props.value} readOnly={props.busy} onInput={props.onChange} />
        <Show when={parsed().error}><p class="rc-error" role="alert">{parsed().error}</p></Show>
      </div>
    </Show>
  </div>
}

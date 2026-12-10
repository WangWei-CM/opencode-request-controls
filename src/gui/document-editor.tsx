import { usePlugin } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import type { Document, Json } from "../schema"
import { createCacheEstimator } from "./cache-estimate"
import { formatDocument, parseDocument } from "./helpers"
import { text, type CopyKey } from "./i18n"
import { AutoTextarea } from "./foldable-text"
import { findEntries } from "./document-search"

type Path = readonly (string | number)[]
type Tab = "system" | "messages" | "tools" | "options" | "raw"
type Kind = "string" | "number" | "boolean" | "null" | "array" | "object"
export type EditorValue = string | Document
export type EditorSection = "system" | "messages" | "tools" | "options"
const kind = (value: Json): Kind => value === null ? "null" : Array.isArray(value) ? "array" : typeof value as Kind
const initial: Record<Kind, () => Json> = { string: () => "", number: () => 0, boolean: () => false, null: () => null, array: () => [], object: () => ({}) }

function replaceAt(value: Json, path: Path, replacement: Json): Json {
  if (!path.length) return replacement
  const [key, ...rest] = path
  if (Array.isArray(value)) return value.map((item, index) => index === key ? replaceAt(item, rest, replacement) : item)
  if (value && typeof value === "object") return { ...value, [key]: replaceAt(value[key], rest, replacement) }
  return value
}

export function DocumentEditor(props: {
  value: EditorValue; onChange(value: EditorValue, section?: EditorSection): void; busy: boolean; unknownCache?: boolean; heading?: JSX.Element
}) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [tab, setTab] = createSignal<Tab>("system")
  const [simple, setSimple] = createSignal(true)
  const [query, setQuery] = createSignal("")
  const [matches, setMatches] = createSignal<(string | number)[]>()
  const [searching, setSearching] = createSignal(false)
  let searchScope = ""
  let root!: HTMLDivElement
  createEffect(() => {
    props.value; tab()
    root?.dispatchEvent(new Event("rc-overview-update", { bubbles: true }))
  })
  const parsed = createMemo(() => {
    try { return { document: typeof props.value === "string" ? parseDocument(props.value) : props.value, error: "" } }
    catch (error) { return { document: undefined, error: String(error) } }
  })
  const document = () => parsed().document
  const estimate = createMemo(() => !props.unknownCache && document() ? createCacheEstimator(document()!) : undefined)
  const section = createMemo(() => {
    const value = document()
    return !value || tab() === "raw" ? undefined : value[tab() as EditorSection]
  })
  const sectionKeys = createMemo<(string | number)[]>(() => {
    const value = section()
    return !value ? [] : Array.isArray(value) ? value.map((_, index) => index) : Object.keys(value)
  })
  const visibleKeys = () => query().trim() ? matches() ?? [] : sectionKeys()
  createEffect(() => {
    const value = section(), term = query().trim()
    const scope = JSON.stringify([tab(), term])
    const controller = new AbortController()
    if (searchScope !== scope) setMatches(undefined)
    searchScope = scope
    setSearching(Boolean(value && term))
    const timer = value && term ? setTimeout(() => {
      void findEntries(value, term, controller.signal).then((result) => {
        if (controller.signal.aborted) return
        // Keep the field being edited mounted even if the edit removes its
        // search term. A new query or tab still replaces the result set.
        const field = root?.ownerDocument.activeElement?.closest<HTMLElement>("[data-field-path]")
        if (field && root.contains(field)) {
          const path = JSON.parse(field.dataset.fieldPath!) as Path
          if (path[0] === tab() && path[1] !== undefined && sectionKeys().includes(path[1]) && !result.includes(path[1])) result.push(path[1])
          const positions = new Map(sectionKeys().map((key, index) => [key, index]))
          result.sort((left, right) => positions.get(left)! - positions.get(right)!)
        }
        setMatches(result); setSearching(false)
      }).catch((error) => { if (!controller.signal.aborted) { setSearching(false); console.error(error) } })
    }, 120) : undefined
    onCleanup(() => { controller.abort(); clearTimeout(timer) })
  })
  const tabs: { id: Tab; label: CopyKey }[] = [
    { id: "system", label: "tabSystem" }, { id: "messages", label: "tabMessages" },
    { id: "tools", label: "tabTools" }, { id: "options", label: "tabOptions" }, { id: "raw", label: "tabRaw" },
  ]
  function change(path: Path, value: Json) {
    const current = document()
    if (props.busy || !current) return
    props.onChange(replaceAt(current, path, value) as Document, path[0] as EditorSection)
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
    if (props.busy) return
    const parent = path.slice(0, -1)
    const key = path.at(-1)
    const value = at(parent)
    if (Array.isArray(value)) change(parent, value.filter((_, index) => index !== key))
    else if (value && typeof value === "object") change(parent, Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)))
  }
  function move(path: Path, by: number) {
    if (props.busy) return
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

  // Bound mounted controls for both long histories and large nested tool payloads.
  // All entries remain editable; navigation changes only the visible page.
  function Page(input: { count: number; children(index: number): JSX.Element }) {
    const size = 12
    const [offset, setOffset] = createSignal(0)
    const start = () => Math.min(offset(), Math.max(0, Math.ceil(input.count / size) - 1) * size)
    const indices = createMemo(() => Array.from({ length: Math.min(size, input.count - start()) }, (_, index) => start() + index))
    const nav = () => <Show when={input.count > size}><div class="rc-field-pagination">
      <Action icon="arrow-up" label="previousFields" disabled={start() === 0} onClick={() => setOffset(start() - size)} />
      <span>{start() + 1}–{Math.min(start() + size, input.count)} / {input.count}</span>
      <input type="number" class="rc-page-number" aria-label={t("fieldPage")} min="1" max={Math.ceil(input.count / size)} value={start() / size + 1}
        disabled={props.busy} onChange={(event) => { const page = event.currentTarget.valueAsNumber; if (Number.isFinite(page)) setOffset((Math.max(1, Math.min(Math.ceil(input.count / size), Math.floor(page))) - 1) * size) }} />
      <Action icon="chevron-down" label="nextFields" disabled={start() + size >= input.count} onClick={() => setOffset(start() + size)} />
    </div></Show>
    return <>{nav()}<For each={indices()}>{(index) => input.children(index)}</For>{nav()}</>
  }

  function Field(input: { path: Path; value: Json; label: string; removable?: boolean; ordered?: boolean; collapsed?: boolean }) {
    const [keyError, setKeyError] = createSignal("")
    const [focusedString, setFocusedString] = createSignal<boolean>()
    const [open, setOpen] = createSignal(!(input.collapsed || input.path.length >= 4))
    const type = () => kind(input.value)
    const container = () => type() === "array" || type() === "object"
    const envelope = () => (input.path[0] === "system" || input.path[0] === "messages") && !input.path.some((key) => key === "input" || key === "inputSchema" || key === "parameters" || key === "schema")
    const keys = createMemo(() => {
      const keys = type() === "object" ? Object.keys(input.value as object) : []
      return simple() && envelope() ? keys.filter((key) => {
        if (["type", "id", "role", "key", "providerMetadata", "providerExecuted", "resultType"].includes(key)) return false
        if (key === "metadata") {
          const metadata = (input.value as Record<string, Json>)[key]
          return metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) && "experimental" in metadata
        }
        return true
      }) : keys
    })
    const textBlock = () => simple() && envelope() && type() === "object" && typeof (input.value as Record<string, Json>).text === "string"
    const label = () => input.path[0] === "messages" && input.path.length === 2 && type() === "object" && typeof (input.value as Record<string, Json>).role === "string"
      ? `${input.label} · ${(input.value as Record<string, Json>).role}` : input.label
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
    const singleObject = () => type() === "object" && keys().length === 1 && kind((input.value as Record<string, Json>)[keys()[0]]) === "object"
    const visible = () => !container() || !simple() || keys().length > 0 || type() === "array"
    return <Show when={visible()}><Show when={textBlock()} fallback={<div class="rc-json-field" classList={{ "rc-inline-field": !container() && (type() !== "string" || inlineString()), "rc-single-object": !simple() && singleObject(), "rc-simple-field": simple() }} data-field-path={JSON.stringify(input.path)}>
      <Show when={!simple() || !container() || input.path.length === 2}>
      <div class="rc-field-toolbar">
        <Show when={container()}><ctx.ui.IconButton class="rc-icon-action rc-field-expand" icon={open() ? "arrow-up" : "chevron-down"} label={t(open() ? "collapseFields" : "expandFields")} pressed={open()} variant="ghost-muted" size="small" onClick={() => setOpen(!open())} /></Show>
        <Badge path={input.path} />
        <Show when={!simple() && input.removable && typeof input.path.at(-1) === "string"} fallback={<span class="rc-field-name">{label()}</span>}>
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
        <Show when={!simple()}><select class="rc-field-type" aria-label={`${input.label} ${t("valueType")}`} value={type()} disabled={props.busy} onChange={(event) => change(input.path, initial[event.currentTarget.value as Kind]())}>
          <For each={Object.keys(initial) as Kind[]}>{(name) => <option value={name}>{t(`type${name}` as CopyKey)}</option>}</For>
        </select></Show>
        <span class="rc-field-actions">
          <Show when={!simple()}>
          <Show when={type() === "object"}><Action icon="plus" label="addField" onClick={() => addField(input.path)} /></Show>
          <Show when={type() === "array"}><Action icon="plus" label="addItem" onClick={() => change(input.path, [...input.value as Json[], ""])} /></Show>
          <Show when={input.ordered}>
            <Action icon="arrow-up" label="moveUp" disabled={input.path.at(-1) === 0} onClick={() => move(input.path, -1)} />
            <Action icon="chevron-down" label="moveDown" disabled={input.path.at(-1) === siblings().length - 1} onClick={() => move(input.path, 1)} />
          </Show>
          </Show>
          <Show when={input.removable}><Action icon="trash" label="deleteItem" onClick={() => remove(input.path)} /></Show>
        </span>
      </div>
      </Show>
      <Show when={keyError()}><p role="alert" class="rc-error">{keyError()}</p></Show>
      <Show when={type() === "string" && !inlineString()}>
        <AutoTextarea class="rc-text-value" label={input.label} value={input.value as string} readOnly={props.busy}
          onFocus={() => setFocusedString(false)} onBlur={() => setFocusedString(undefined)} onInput={(value) => change(input.path, value)} />
      </Show>
      <Show when={type() === "array" && (open() || simple() && input.path.length > 2)}>
        <div class="rc-nested-fields">
          <Page count={(input.value as Json[]).length}>{(index) => <Field path={[...input.path, index]} value={(input.value as Json[])[index]} label={`#${index + 1}`} removable ordered />}</Page>
        </div>
      </Show>
      <Show when={type() === "object" && (open() || simple() && input.path.length > 2)}>
        <div class="rc-nested-fields rc-object-fields">
          <Page count={keys().length}>{(index) => {
            const name = () => keys()[index]
            return <Field path={[...input.path, name()]} value={(input.value as Record<string, Json>)[name()]} label={name()} removable />
          }}</Page>
        </div>
      </Show>
    </div>}>
      <div class="rc-json-field rc-simple-text" data-field-path={JSON.stringify([...input.path, "text"])}>
        <div class="rc-field-toolbar"><Badge path={[...input.path, "text"]} /><span class="rc-field-name">{label()}</span>
          <Show when={input.removable}><Action icon="trash" label="deleteItem" onClick={() => remove(input.path)} /></Show>
        </div>
        <AutoTextarea class="rc-text-value" label={input.label} value={(input.value as Record<string, Json>).text as string} readOnly={props.busy} onInput={(value) => change([...input.path, "text"], value)} />
        <Show when={keys().includes("metadata")}><Field path={[...input.path, "metadata"]} value={(input.value as Record<string, Json>).metadata} label="metadata" removable /></Show>
      </div>
    </Show></Show>
  }

  const isolateInputKey = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) event.stopPropagation()
  }
  // Bind natively on the editor: delegated handlers run at document, after
  // host shortcuts may already have handled Backspace/Delete. Keep defaults
  // intact so typing, selection, clipboard shortcuts and undo remain native.
  return <div ref={root} class="rc-document-editor" classList={{ "rc-simple-editor": simple() }} on:keydown={isolateInputKey} on:keyup={isolateInputKey}>
    <div class="rc-editor-sticky">
    <div class="rc-editor-heading"><div>{props.heading}</div><label class="rc-simple-toggle"><input type="checkbox" checked={simple()} onChange={(event) => setSimple(event.currentTarget.checked)} /><span>{t("simpleMode")}</span></label></div>
    <div class="rc-editor-tabs" role="tablist" aria-label={t("editorTabs")}>
      <For each={tabs}>{(item, index) => <button type="button" role="tab" aria-selected={tab() === item.id} tabIndex={tab() === item.id ? 0 : -1}
        onKeyDown={(event) => {
          const next = event.key === "ArrowRight" ? (index() + 1) % tabs.length : event.key === "ArrowLeft" ? (index() + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1
          if (next < 0) return
          event.preventDefault(); setTab(tabs[next].id)
          ;(event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus()
        }} onClick={() => setTab(item.id)}>{t(item.label)}</button>}</For>
    </div>
    <Show when={tab() !== "raw"}><input type="search" class="rc-editor-search" aria-label={t("searchFields")} placeholder={t("searchFields")} value={query()} onInput={(event) => setQuery(event.currentTarget.value)} /></Show>
    </div>
    <Show when={searching()}><p class="rc-muted">{t("searchingFields")}</p></Show>
    <Show when={query().trim() && !searching() && visibleKeys().length === 0}><p class="rc-muted">{t("noSearchResults")}</p></Show>
    <Show when={tab() === "raw"} fallback={
      <Show when={document()} fallback={<p class="rc-error" role="alert">{t("fixRawFirst")} {parsed().error}</p>}>
        <div role="tabpanel" aria-label={t(tabs.find((item) => item.id === tab())!.label)}>
          <Show when={tab() === "system" || tab() === "messages"}>
            <div class="rc-section-actions"><Action icon="plus" label="addItem" onClick={() => change([tab()], [...document()![tab() as "system" | "messages"], tab() === "system" ? { type: "text", text: "" } : { role: "user", content: [{ type: "text", text: "" }] }])} /></div>
            <Page count={visibleKeys().length}>{(position) => <section class="rc-document-item">
              <Field path={[tab(), visibleKeys()[position]]} value={document()![tab() as "system" | "messages"][Number(visibleKeys()[position])]} label={`${t(tab() === "system" ? "systemItem" : "messageItem")} ${Number(visibleKeys()[position]) + 1}`} removable ordered collapsed={tab() === "messages" && sectionKeys().length > 12 && position !== 0 && !query()} />
            </section>}</Page>
          </Show>
          <Show when={tab() === "tools" || tab() === "options"}>
            <div class="rc-section-actions"><Action icon="plus" label="addField" onClick={() => addField([tab()])} /></div>
            <Page count={visibleKeys().length}>{(index) => {
              const name = () => String(visibleKeys()[index])
              return <section class="rc-document-item"><Field path={[tab(), name()]} value={document()![tab() as "tools" | "options"][name()]} label={name()} removable /></section>
            }}</Page>
          </Show>
        </div>
      </Show>
    }>
      <div role="tabpanel" aria-label={t("tabRaw")}>
        <div class="rc-actions"><button type="button" disabled={props.busy || !document()} onClick={() => props.onChange(formatDocument(document()!))}>{t("formatJSON")}</button></div>
        <AutoTextarea class="rc-json rc-raw-editor" label={t("tabRaw")} value={typeof props.value === "string" ? props.value : formatDocument(props.value)} readOnly={props.busy} onInput={props.onChange} />
        <Show when={parsed().error}><p class="rc-error" role="alert">{parsed().error}</p></Show>
      </div>
    </Show>
  </div>
}

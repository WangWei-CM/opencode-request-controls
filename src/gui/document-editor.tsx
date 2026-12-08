import { usePlugin } from "@opencode/plugin/gui"
import { createMemo, createSignal, For, Index, Show } from "solid-js"
import type { Document, Json } from "../schema"
import { createCacheEstimator } from "./cache-estimate"
import { formatDocument, parseDocument } from "./helpers"
import { text, type CopyKey } from "./i18n"

type Path = readonly (string | number)[]
type Tab = "system" | "messages" | "tools" | "options" | "raw"
type Kind = "string" | "number" | "boolean" | "null" | "array" | "object"
const kind = (value: Json): Kind => value === null ? "null" : Array.isArray(value) ? "array" : typeof value as Kind
const initial: Record<Kind, () => Json> = { string: () => "", number: () => 0, boolean: () => false, null: () => null, array: () => [], object: () => ({}) }

function replaceAt(value: Json, path: Path, replacement: Json): Json {
  if (!path.length) return replacement
  const [key, ...rest] = path
  if (Array.isArray(value)) return value.map((item, index) => index === key ? replaceAt(item, rest, replacement) : item)
  if (value && typeof value === "object") return { ...value, [key]: replaceAt(value[key], rest, replacement) }
  return value
}

export function DocumentEditor(props: { value: string; onChange(value: string): void; busy: boolean }) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [tab, setTab] = createSignal<Tab>("system")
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
    return <span class="rc-cache-estimate" title={t(info()?.kind === "options" ? "cacheOptionsHint" : "cachePrefixHint")}
      aria-label={`${t("cacheUpper")}: ${info()?.percent ?? 0}%`}>
      {info()?.kind === "options" ? "≤" : "≈≤"}{info()?.percent ?? 0}%
    </span>
  }

  function Field(input: { path: Path; value: Json; label: string; removable?: boolean }) {
    const [keyError, setKeyError] = createSignal("")
    const type = () => kind(input.value)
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
        <select class="rc-field-type" aria-label={`${input.label} ${t("valueType")}`} value={type()} disabled={props.busy} onChange={(event) => change(input.path, initial[event.currentTarget.value as Kind]())}>
          <For each={Object.keys(initial) as Kind[]}>{(name) => <option value={name}>{t(`type${name}` as CopyKey)}</option>}</For>
        </select>
        <Show when={input.removable}><button type="button" class="rc-small-action" disabled={props.busy} onClick={() => remove(input.path)}>{t("deleteItem")}</button></Show>
      </div>
      <Show when={keyError()}><p role="alert" class="rc-error">{keyError()}</p></Show>
      <Show when={type() === "string"}>
        <textarea class="rc-text-value" aria-label={input.label} value={input.value as string} readOnly={props.busy} spellcheck={false} onInput={(event) => change(input.path, event.currentTarget.value)} />
      </Show>
      <Show when={type() === "number"}>
        <input type="number" aria-label={input.label} value={input.value as number} disabled={props.busy} onChange={(event) => {
          const value = event.currentTarget.valueAsNumber
          if (Number.isFinite(value)) change(input.path, value)
        }} />
      </Show>
      <Show when={type() === "boolean"}>
        <select aria-label={input.label} value={String(input.value)} disabled={props.busy} onChange={(event) => change(input.path, event.currentTarget.value === "true")}>
          <option value="true">true</option><option value="false">false</option>
        </select>
      </Show>
      <Show when={type() === "null"}><code class="rc-null">null</code></Show>
      <Show when={type() === "array"}>
        <div class="rc-nested-fields">
          <Index each={input.value as Json[]}>{(item, index) => <div>
            <Field path={[...input.path, index]} value={item()} label={`#${index + 1}`} removable />
            <div class="rc-item-order">
              <button type="button" disabled={props.busy || index === 0} onClick={() => move([...input.path, index], -1)}>{t("moveUp")}</button>
              <button type="button" disabled={props.busy || index === (input.value as Json[]).length - 1} onClick={() => move([...input.path, index], 1)}>{t("moveDown")}</button>
            </div>
          </div>}</Index>
          <button type="button" disabled={props.busy} onClick={() => change(input.path, [...input.value as Json[], ""])}>{t("addItem")}</button>
        </div>
      </Show>
      <Show when={type() === "object"}>
        <div class="rc-nested-fields">
          <For each={Object.keys(input.value as object)}>{(name) => <Field path={[...input.path, name]} value={(input.value as Record<string, Json>)[name]} label={name} removable />}</For>
          <button type="button" disabled={props.busy} onClick={() => addField(input.path)}>{t("addField")}</button>
        </div>
      </Show>
    </div>
  }

  return <div class="rc-document-editor">
    <div class="rc-editor-tabs" role="tablist" aria-label={t("editorTabs")}>
      <For each={tabs}>{(item, index) => <button type="button" role="tab" aria-selected={tab() === item.id} tabIndex={tab() === item.id ? 0 : -1}
        onKeyDown={(event) => {
          const next = event.key === "ArrowRight" ? (index() + 1) % tabs.length : event.key === "ArrowLeft" ? (index() + tabs.length - 1) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1
          if (next < 0) return
          event.preventDefault(); setTab(tabs[next].id)
          ;(event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus()
        }} onClick={() => setTab(item.id)}>{t(item.label)}</button>}</For>
    </div>
    <p class="rc-muted rc-cache-legend">{t("cacheLegend")}</p>
    <Show when={tab() === "raw"} fallback={
      <Show when={document()} fallback={<p class="rc-error" role="alert">{t("fixRawFirst")} {parsed().error}</p>}>
        <div role="tabpanel" aria-label={t(tabs.find((item) => item.id === tab())!.label)}>
          <Show when={tab() === "system" || tab() === "messages"}>
            <Index each={(document()?.[tab() as "system" | "messages"] ?? []) as Json[]}>{(item, index) => <section class="rc-document-item">
              <Field path={[tab(), index]} value={item()} label={`${t(tab() === "system" ? "systemItem" : "messageItem")} ${index + 1}`} />
              <div class="rc-actions rc-item-order">
                <button type="button" disabled={props.busy || index === 0} onClick={() => move([tab(), index], -1)}>{t("moveUp")}</button>
                <button type="button" disabled={props.busy || index === (document()?.[tab() as "system" | "messages"].length ?? 0) - 1} onClick={() => move([tab(), index], 1)}>{t("moveDown")}</button>
                <button type="button" disabled={props.busy} onClick={() => remove([tab(), index])}>{t("deleteItem")}</button>
              </div>
            </section>}</Index>
            <button type="button" disabled={props.busy} onClick={() => change([tab()], [...document()![tab() as "system" | "messages"], tab() === "system" ? { type: "text", text: "" } : { role: "user", content: [{ type: "text", text: "" }] }])}>{t("addItem")}</button>
          </Show>
          <Show when={tab() === "tools" || tab() === "options"}>
            <For each={Object.keys(document()?.[tab() as "tools" | "options"] ?? {})}>{(name) => <section class="rc-document-item">
              <Field path={[tab(), name]} value={document()![tab() as "tools" | "options"][name]} label={name} removable />
            </section>}</For>
            <button type="button" disabled={props.busy} onClick={() => addField([tab()])}>{t("addField")}</button>
          </Show>
        </div>
      </Show>
    }>
      <div role="tabpanel" aria-label={t("tabRaw")}>
        <div class="rc-actions"><button type="button" disabled={props.busy || !document()} onClick={() => props.onChange(formatDocument(document()!))}>{t("formatJSON")}</button></div>
        <textarea class="rc-json" aria-label={t("tabRaw")} spellcheck={false} value={props.value} readOnly={props.busy} onInput={(event) => props.onChange(event.currentTarget.value)} />
        <Show when={parsed().error}><p class="rc-error" role="alert">{parsed().error}</p></Show>
      </div>
    </Show>
  </div>
}

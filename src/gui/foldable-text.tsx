import { usePlugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, createUniqueId, onCleanup, Show } from "solid-js"
import { text } from "./i18n"

const longTextLimit = 8192
const previewLimit = 4096

export function AutoTextarea(props: { value: string; label: string; class: string; readOnly: boolean; onInput(value: string): void; onFocus?(): void; onBlur?(): void }) {
  const ctx = usePlugin()
  const [expanded, setExpanded] = createSignal(false)
  const [overflows, setOverflows] = createSignal(false)
  const [element, setElement] = createSignal<HTMLTextAreaElement>()
  const noticeID = createUniqueId()
  const longText = () => props.value.length > longTextLimit
  const preview = () => longText() && !expanded()
  const previewLabel = () => text(ctx.locale.locale(), "longTextPreview").replace("{count}", String(props.value.length))
  const toggleLabel = () => text(ctx.locale.locale(), expanded() ? "collapseText" : preview() ? "editFullText" : "expandText")
  let frame = 0
  let focusEditor = false
  let measuredValue: string | undefined
  let measuredWidth = -1
  let naturalHeight = 0
  let limit = 160
  let borders = 2

  function fit() {
    frame = 0
    const textarea = element()
    if (!textarea?.isConnected || !textarea.getClientRects().length) return
    const scroller = textarea.closest<HTMLElement>(".rc-dialog-scroll, .rc-panel")
    const scrollTop = scroller?.scrollTop
    if (longText()) {
      // Neither the bounded preview nor an explicitly opened large editor needs
      // a full-document height measurement, including on subsequent keystrokes.
      measuredValue = undefined
      measuredWidth = -1
      textarea.style.height = expanded() ? "60vh" : "var(--rc-text-limit, 160px)"
      textarea.style.overflowY = "auto"
      setOverflows(true)
    } else {
      const textScrollTop = textarea.scrollTop
      if (measuredValue !== props.value || measuredWidth !== textarea.clientWidth) {
        const style = getComputedStyle(textarea)
        limit = parseFloat(style.getPropertyValue("--rc-text-limit")) || 160
        borders = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
        measuredValue = props.value
        measuredWidth = textarea.clientWidth
        textarea.style.height = "0px"
        naturalHeight = textarea.scrollHeight + borders
      } else if (expanded() && naturalHeight <= limit) {
        textarea.style.height = "0px"
        naturalHeight = textarea.scrollHeight + borders
      }
      setOverflows(naturalHeight > limit)
      textarea.style.height = `${expanded() ? naturalHeight : Math.min(naturalHeight, limit)}px`
      textarea.style.overflowY = !expanded() && naturalHeight > limit ? "auto" : "hidden"
      textarea.scrollTop = textScrollTop
    }
    if (scroller && scrollTop !== undefined) scroller.scrollTop = scrollTop
    if (focusEditor && !preview()) {
      focusEditor = false
      textarea.focus({ preventScroll: true })
    }
    textarea.dispatchEvent(new Event("rc-overview-update", { bubbles: true }))
  }

  const schedule = () => { if (!frame) frame = requestAnimationFrame(fit) }
  createEffect(() => { props.value; expanded(); schedule() })
  createEffect(() => {
    const textarea = element()
    if (!textarea) return
    measuredValue = undefined
    measuredWidth = -1
    schedule()
    let width = textarea.clientWidth
    const observer = new ResizeObserver(() => {
      if (width === textarea.clientWidth) return
      width = textarea.clientWidth
      measuredWidth = -1
      schedule()
    })
    observer.observe(textarea)
    onCleanup(() => observer.disconnect())
  })
  onCleanup(() => cancelAnimationFrame(frame))

  return <div class="rc-foldable-text" classList={{ "rc-foldable-raw": props.class.includes("rc-raw-editor") }} data-expanded={expanded()} data-preview={preview()}>
    <Show when={preview()} fallback={
      <textarea ref={setElement} class={props.class} aria-label={props.label} value={props.value} readOnly={props.readOnly} spellcheck={false}
        onFocus={props.onFocus} onBlur={props.onBlur} onInput={(event) => {
          if (props.readOnly) return
          const value = event.currentTarget.value
          // Pasting into a small field is already an explicit edit. Keep its
          // textarea mounted if that edit crosses the preview threshold.
          if (value.length > longTextLimit) setExpanded(true)
          props.onInput(value)
          schedule()
        }} />
    }>
      <p id={noticeID} class="rc-long-text-notice">{previewLabel()}</p>
      <textarea ref={setElement} class={props.class} aria-label={props.label} aria-describedby={noticeID}
        value={props.value.slice(0, previewLimit)} readOnly spellcheck={false} onFocus={props.onFocus} onBlur={props.onBlur} />
    </Show>
    <Show when={longText() || overflows() || expanded()}><div class="rc-fold-toggle">
      <ctx.ui.Tooltip value={toggleLabel()}><ctx.ui.IconButton class="rc-icon-action" icon={expanded() ? "arrow-up" : "chevron-down"}
        label={toggleLabel()} variant="ghost-muted" size="small" pressed={expanded()} onClick={() => {
          const next = !expanded()
          focusEditor = next && longText()
          setExpanded(next)
          schedule()
        }} /></ctx.ui.Tooltip>
    </div></Show>
  </div>
}

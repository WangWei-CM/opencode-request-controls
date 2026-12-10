import { usePlugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup } from "solid-js"

const previewSelector = "textarea, input:not([type=checkbox]):not([type=hidden]), select, .rc-field-name, .rc-cache-estimate, .rc-identifiers, .rc-label-row, p, summary, [role=tab]"
const maxPreviewChars = 4096
const maxPreviewLines = 64

/** Read only a small prefix, without joining an element's entire text subtree. */
function previewText(node: HTMLElement, limit: number): string {
  if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) return node.value.slice(0, limit)
  if (node instanceof HTMLSelectElement) {
    const selected = node.selectedOptions.item(0)
    return selected ? previewText(selected, limit) : ""
  }
  let text = ""
  let current: Node | null = node.firstChild
  for (let visited = 0; current && visited < 64 && text.length < limit; visited++) {
    const hidden = current instanceof HTMLElement && (current.hidden || current.getAttribute("aria-hidden") === "true" || current.style.display === "none")
    if (current.nodeType === Node.TEXT_NODE) text += (current as Text).data.slice(0, limit - text.length)
    if (!hidden && current.firstChild) {
      current = current.firstChild
      continue
    }
    while (current && current !== node && !current.nextSibling) current = current.parentNode
    current = current && current !== node ? current.nextSibling : null
  }
  return text
}

/** A compressed view of the actual controls and text in the dialog's scroll body. */
export function ScrollOverview(props: { target: HTMLElement | undefined }) {
  const ctx = usePlugin()
  const label = () => !ctx.locale.locale() || ctx.locale.locale()?.toLowerCase().startsWith("zh") ? "编辑内容缩略滚动条" : "Editor scroll overview"
  const [viewport, setViewport] = createSignal({ top: 0, height: 0, value: 0, max: 0 })
  let track!: HTMLDivElement
  let canvas!: HTMLCanvasElement
  let drag: { id: number; offset: number } | undefined

  function updateViewport() {
    const target = props.target
    if (!target || !track) return
    const max = Math.max(0, target.scrollHeight - target.clientHeight)
    const height = Math.min(track.clientHeight, Math.max(18, track.clientHeight * target.clientHeight / Math.max(1, target.scrollHeight)))
    const top = max ? target.scrollTop / max * (track.clientHeight - height) : 0
    const value = Math.round(target.scrollTop)
    setViewport((previous) => previous.top === top && previous.height === height && previous.value === value && previous.max === max
      ? previous : { top, height, value, max })
  }

  function seek(clientY: number, offset: number) {
    const target = props.target
    if (!target) return
    const range = track.clientHeight - viewport().height
    const fraction = range > 0 ? (clientY - track.getBoundingClientRect().top - offset) / range : 0
    target.scrollTop = Math.max(0, Math.min(1, fraction)) * viewport().max
    updateViewport()
  }

  createEffect(() => {
    const target = props.target
    if (!target) return
    let frame = 0
    let redraw = true
    let next: Element | null = null
    let context: CanvasRenderingContext2D | null = null
    let scaleX = 1
    let scaleY = 1

    // Walk incrementally instead of querying/measuring every control in one frame.
    function following(node: Element, descend: boolean): Element | null {
      if (descend && node.firstElementChild) return node.firstElementChild
      let current: Element | null = node
      while (current && current !== target) {
        if (current.nextElementSibling) return current.nextElementSibling
        current = current.parentElement
      }
      return null
    }

    const draw = () => {
      frame = 0
      if (redraw) {
        redraw = false
        next = null
        updateViewport()
        const width = track.clientWidth
        const height = track.clientHeight
        if (!width || !height) return
        const ratio = window.devicePixelRatio || 1
        const pixelWidth = Math.round(width * ratio)
        const pixelHeight = Math.round(height * ratio)
        if (canvas.width !== pixelWidth) canvas.width = pixelWidth
        if (canvas.height !== pixelHeight) canvas.height = pixelHeight
        context = canvas.getContext("2d")
        if (!context) return
        context.setTransform(ratio, 0, 0, ratio, 0, 0)
        context.clearRect(0, 0, width, height)
        scaleX = Math.max(1, width - 6) / Math.max(1, target.scrollWidth)
        scaleY = height / Math.max(1, target.scrollHeight)
        next = target.firstElementChild
      }
      if (!context) return
      const deadline = performance.now() + 6
      const bounds = target.getBoundingClientRect()
      const originLeft = target.scrollLeft - bounds.left
      const originTop = target.scrollTop - bounds.top
      let visited = 0
      let sampled = 0
      let painted = 0
      while (next && visited < 160 && sampled + maxPreviewChars <= 32768 && painted + maxPreviewLines <= 256 && performance.now() < deadline) {
        const element = next
        visited++
        const hidden = element === track || element.hasAttribute("hidden") || element.getAttribute("aria-hidden") === "true"
          || (element instanceof HTMLElement && element.style.display === "none")
          || (element.parentElement instanceof HTMLDetailsElement && !element.parentElement.open && element.tagName !== "SUMMARY")
        const candidate = !hidden && element instanceof HTMLElement && element.matches(previewSelector)
        next = following(element, !hidden && !candidate)
        if (!candidate) continue
        const node = element as HTMLElement
        // A zero rectangle rejects CSS-hidden content before style/value access.
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        const style = getComputedStyle(node)
        if (style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0") continue
        const control = node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement || node instanceof HTMLSelectElement
        const fontSize = parseFloat(style.fontSize) || 13
        const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.5
        const insetLeft = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0)
        const insetTop = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)
        const left = rect.left + originLeft + insetLeft
        const top = rect.top + originTop + insetTop
        const available = Math.max(1, rect.width - insetLeft - (parseFloat(style.paddingRight) || 0) - (parseFloat(style.borderRightWidth) || 0))
        const contentHeight = Math.max(0, rect.height - insetTop - (parseFloat(style.paddingBottom) || 0) - (parseFloat(style.borderBottomWidth) || 0))
        if (!contentHeight) continue
        const wrap = (!control || node instanceof HTMLTextAreaElement) && style.whiteSpace !== "pre" && style.whiteSpace !== "nowrap"
          && !(node instanceof HTMLTextAreaElement && node.wrap === "off")
        const columns = Math.max(1, Math.floor(available / (fontSize * 0.58)))
        const scrollTop = control ? node.scrollTop : 0
        const scrollLeft = control ? node.scrollLeft : 0
        const firstLine = Math.max(0, Math.floor(scrollTop / lineHeight))
        const lines = Math.min(maxPreviewLines, Math.ceil(contentHeight / lineHeight) + 1)
        // A large/expanded control may have more content than this sample. Never
        // stretch its prefix over the unsampled area or read the entire value.
        const limit = Math.min(maxPreviewChars, (Math.min(firstLine, maxPreviewLines) + lines) * (Math.min(columns, 512) + 2))
        const value = previewText(node, limit)
        sampled += value.length
        if (!value.trim()) continue
        context.save()
        context.beginPath()
        context.rect(3 + left * scaleX, top * scaleY, available * scaleX, contentHeight * scaleY)
        context.clip()
        context.translate(3 + left * scaleX, top * scaleY)
        context.scale(scaleX, scaleY)
        context.font = `${style.fontStyle} ${style.fontWeight} ${fontSize}px ${style.fontFamily}`
        context.fillStyle = style.color
        context.globalAlpha = .78
        let line = 0
        paragraphs: for (const paragraph of value.replace(/\r/g, "").split("\n")) {
          const chunks = wrap ? Math.max(1, Math.ceil(paragraph.length / columns)) : 1
          for (let chunk = 0; chunk < chunks; chunk++) {
            // Stop BOTH loops at the visible-height budget, not just this paragraph.
            if (line >= firstLine + lines) break paragraphs
            if (line++ < firstLine) continue
            const preview = wrap ? paragraph.slice(chunk * columns, (chunk + 1) * columns) : paragraph
            context.fillText(preview, -scrollLeft, (line - .15) * lineHeight - scrollTop)
            painted++
          }
        }
        context.restore()
      }
      if (next) frame = requestAnimationFrame(draw)
    }
    const schedule = () => {
      redraw = true
      if (!frame) frame = requestAnimationFrame(draw)
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(target)
    resize.observe(track)
    let content: Element | null = null
    const observeContent = () => {
      if (content === target.firstElementChild) return
      if (content) resize.unobserve(content)
      content = target.firstElementChild
      if (content && content !== track) resize.observe(content)
    }
    observeContent()
    const mutations = new MutationObserver((records) => {
      const changed = records.some((record) => {
        if (record.target === track || track.contains(record.target)) return false
        return record.type !== "attributes" || (record.target as Element).getAttribute(record.attributeName!) !== record.oldValue
      })
      if (!changed) return
      observeContent()
      schedule()
    })
    // Textarea fitting repeatedly writes inline styles. Actual size changes are
    // covered by ResizeObserver / rc-overview-update, not style-attribute churn.
    mutations.observe(target, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true, attributeFilter: ["class", "open", "aria-selected", "hidden", "aria-hidden"] })
    const scroll = (event: Event) => {
      if (event.target === target) updateViewport()
      else if (event.target instanceof HTMLTextAreaElement) schedule()
    }
    target.addEventListener("scroll", scroll, { passive: true, capture: true })
    target.addEventListener("input", schedule)
    target.addEventListener("change", schedule)
    target.addEventListener("rc-overview-update", schedule)
    window.addEventListener("resize", schedule)
    schedule()
    onCleanup(() => {
      cancelAnimationFrame(frame)
      mutations.disconnect()
      resize.disconnect()
      target.removeEventListener("scroll", scroll, true)
      target.removeEventListener("input", schedule)
      target.removeEventListener("change", schedule)
      target.removeEventListener("rc-overview-update", schedule)
      window.removeEventListener("resize", schedule)
    })
  })

  return <div ref={track} class="rc-scroll-overview" role="scrollbar" tabIndex={0} aria-label={label()} title={label()}
    aria-orientation="vertical" aria-controls={props.target?.id} aria-valuemin={0} aria-valuemax={viewport().max} aria-valuenow={viewport().value}
    onPointerDown={(event) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.focus()
      const y = event.clientY - track.getBoundingClientRect().top
      const current = viewport()
      const offset = y >= current.top && y <= current.top + current.height ? y - current.top : current.height / 2
      drag = { id: event.pointerId, offset }
      track.setPointerCapture(event.pointerId)
      seek(event.clientY, offset)
    }}
    onPointerMove={(event) => { if (drag?.id === event.pointerId) seek(event.clientY, drag.offset) }}
    onPointerUp={(event) => {
      if (drag?.id !== event.pointerId) return
      drag = undefined
      if (track.hasPointerCapture(event.pointerId)) track.releasePointerCapture(event.pointerId)
    }}
    onPointerCancel={() => { drag = undefined }} onLostPointerCapture={() => { drag = undefined }}
    onKeyDown={(event) => {
      const target = props.target
      if (!target) return
      const next = event.key === "ArrowDown" ? target.scrollTop + 40 : event.key === "ArrowUp" ? target.scrollTop - 40
        : event.key === "PageDown" ? target.scrollTop + target.clientHeight : event.key === "PageUp" ? target.scrollTop - target.clientHeight
        : event.key === "Home" ? 0 : event.key === "End" ? viewport().max : undefined
      if (next === undefined) return
      event.preventDefault()
      target.scrollTop = next
      updateViewport()
    }}>
    <canvas ref={canvas} aria-hidden="true" />
    <div class="rc-overview-viewport" aria-hidden="true" style={{ top: `${viewport().top}px`, height: `${viewport().height}px` }} />
  </div>
}

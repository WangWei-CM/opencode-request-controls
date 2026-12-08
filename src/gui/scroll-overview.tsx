import { usePlugin } from "@opencode/plugin/gui"
import { createEffect, createSignal, onCleanup } from "solid-js"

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
    setViewport({
      top: max ? target.scrollTop / max * (track.clientHeight - height) : 0,
      height,
      value: Math.round(target.scrollTop),
      max,
    })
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
    const draw = () => {
      frame = 0
      const width = track.clientWidth
      const height = track.clientHeight
      if (!width || !height) return
      const ratio = window.devicePixelRatio || 1
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
      const context = canvas.getContext("2d")
      if (!context) return
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      context.clearRect(0, 0, width, height)
      const bounds = target.getBoundingClientRect()
      const scaleX = (width - 6) / Math.max(1, target.scrollWidth)
      const scaleY = height / Math.max(1, target.scrollHeight)
      const nodes = target.querySelectorAll<HTMLElement>("textarea, input:not([type=checkbox]), select, .rc-field-name, .rc-cache-estimate, .rc-identifiers, .rc-label-row, p, summary, [role=tab]")
      for (const node of nodes) {
        if (!node.getClientRects().length) continue
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) continue
        const style = getComputedStyle(node)
        const control = node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement || node instanceof HTMLSelectElement
        const value = control ? node.value : node.textContent ?? ""
        if (!value.trim()) continue
        const fontSize = parseFloat(style.fontSize) || 13
        const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.5
        const left = rect.left - bounds.left + target.scrollLeft + (parseFloat(style.paddingLeft) || 0)
        const top = rect.top - bounds.top + target.scrollTop + (parseFloat(style.paddingTop) || 0)
        const available = Math.max(1, rect.width - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0))
        const wrap = node instanceof HTMLTextAreaElement || !control
        const columns = Math.max(1, Math.floor(available / (fontSize * 0.58)))
        context.font = `${Math.max(1.25, Math.min(4, fontSize * scaleX))}px ${style.fontFamily}`
        context.fillStyle = style.color
        context.globalAlpha = .78
        let line = 0
        for (const paragraph of value.replace(/\r/g, "").split("\n")) {
          const chunks = wrap ? Math.max(1, Math.ceil(paragraph.length / columns)) : 1
          for (let chunk = 0; chunk < chunks; chunk++) {
            // Textarea content is clipped to its own (auto-sized) control, like the real DOM.
            if (line * lineHeight > rect.height) break
            const preview = wrap ? paragraph.slice(chunk * columns, (chunk + 1) * columns) : paragraph
            context.fillText(preview, 3 + left * scaleX, (top + (line + .85) * lineHeight) * scaleY, Math.max(1, available * scaleX))
            line++
          }
        }
      }
      context.globalAlpha = 1
      updateViewport()
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(draw) }
    const mutations = new MutationObserver(schedule)
    mutations.observe(target, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "open", "aria-selected"] })
    const resize = new ResizeObserver(schedule)
    resize.observe(target)
    resize.observe(track)
    if (target.firstElementChild) resize.observe(target.firstElementChild)
    target.addEventListener("scroll", updateViewport, { passive: true })
    target.addEventListener("input", schedule)
    target.addEventListener("change", schedule)
    target.addEventListener("rc-overview-update", schedule)
    window.addEventListener("resize", schedule)
    schedule()
    onCleanup(() => {
      cancelAnimationFrame(frame)
      mutations.disconnect()
      resize.disconnect()
      target.removeEventListener("scroll", updateViewport)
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

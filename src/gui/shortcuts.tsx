import { bindPlugin, createKeyed, createLatest, usePlugin, type MountedSession } from "@opencode/plugin/gui"
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { render } from "solid-js/web"
import { Controls } from "../rpc"
import { RequestActions } from "./panel"

export function RequestShortcuts(props: {
  session: MountedSession
  active: boolean
}) {
  return <Show when={props.session} keyed>{(session) =>
    <SessionShortcuts session={session} active={props.active} />
  }</Show>
}

function SessionShortcuts(props: {
  session: MountedSession
  active: boolean
}) {
  const ctx = usePlugin()
  const [revision, refresh] = createSignal(0)
  const data = createLatest(
    () => props.active && { client: props.session.server.client, revision: revision() },
    ({ client }, signal) => client.rpc(Controls).list({ sessionID: props.session.id, includeBaseline: false }, { signal }),
  )
  createKeyed(() => props.active && props.session.server.client, (client) => {
    onCleanup(client.rpc(Controls).events.on("updated", (event) => {
      if (event.data.sessionID === props.session.id) refresh((value) => value + 1)
    }, { signal: ctx.signal }))
  })
  const captures = createMemo(() => new Map((data.latest?.captures ?? []).map((capture) => [capture.assistantMessageID, capture.id])))
  const Actions = bindPlugin(RequestActions)
  type Controller = { host: HTMLElement; dispose(): void; captureID?: string }
  const buttons = new Map<HTMLElement, Controller>()
  // A metrics card may be unmounted during scrolling or layout changes. Keep
  // its action state alive in this session so an open edit dialog is not lost.
  const controllers = new Map<string, Controller>()
  let anchor!: HTMLSpanElement
  let observer: MutationObserver | undefined
  let resize: ResizeObserver | undefined
  let observed: HTMLElement | undefined
  let frame = 0

  function remove(badge: HTMLElement) {
    const item = buttons.get(badge)
    if (item) resize?.unobserve(item.host)
    buttons.get(badge)?.host.remove()
    buttons.delete(badge)
  }

  function sync() {
    frame = 0
    // The metrics plugin owns positioning and row spacing. Add a child only to
    // its explicitly identified request badge; never create a second overlay.
    let root = anchor?.parentElement
    while (root && !root.querySelector('[data-slot="session-timeline-scroll"]')) root = root.parentElement
    if (root && observed !== root) {
      observer?.disconnect()
      observer?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-rm-message"] })
      observed = root
    }
    // Wait for the capture index before choosing each button's loader. Creating
    // history controllers while the index is still loading sends captured calls
    // through reconstruction for the lifetime of that controller.
    const badges = new Set(props.active && data.latest && root
      ? root.querySelectorAll<HTMLElement>(".rm-gutter-layer .rm-gutter-badge[data-rm-message]")
      : [])
    const available = new Set(captures().values())
    for (const [key, controller] of controllers) {
      if (!props.active || (controller.captureID && !available.has(controller.captureID))) {
        controller.dispose()
        controller.host.remove()
        controllers.delete(key)
      }
    }
    let resized = false
    for (const [badge, item] of buttons) {
      if (!badges.has(badge) || !badge.contains(item.host)) {
        remove(badge)
        resized = true
      }
    }
    for (const badge of badges) {
      const captureID = captures().get(badge.dataset.rmMessage ?? "")
      let item = buttons.get(badge)
      if (item && item.captureID !== undefined && item.captureID !== captureID) { remove(badge); item = undefined }
      if (!item) {
        // Capturing/reconstructing a previously missing request must not replace
        // its controller while the person is editing that same message.
        const key = JSON.stringify([badge.dataset.rmMessage])
        item = controllers.get(key)
        if (!item) {
          const host = document.createElement("span")
          host.className = "request-controls rc-metric-action"
          const dispose = render(() => <Actions session={props.session} captureID={captureID} assistantMessageID={badge.dataset.rmMessage!} />, host)
          item = { host, dispose, captureID }
          controllers.set(key, item)
        }
        badge.append(item.host)
        buttons.set(badge, item)
        resize?.observe(item.host)
        resized = true
      }
    }
    // request-metrics ignores mutations inside its own overlay. Its resize
    // handler remeasures the added button and reserves matching timeline space.
    if (resized) window.dispatchEvent(new Event("resize"))
  }
  function schedule() { if (!frame) frame = requestAnimationFrame(sync) }
  onMount(() => {
    observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true })
    resize = new ResizeObserver(() => window.dispatchEvent(new Event("resize")))
    schedule()
  })
  createEffect(() => { void props.active; void captures(); void data.loading; void ctx.locale.locale(); schedule() })
  onCleanup(() => {
    observer?.disconnect()
    resize?.disconnect()
    cancelAnimationFrame(frame)
    const resized = buttons.size > 0
    for (const badge of buttons.keys()) remove(badge)
    for (const controller of controllers.values()) controller.dispose()
    controllers.clear()
    if (resized) window.dispatchEvent(new Event("resize"))
  })
  return <span ref={anchor} hidden aria-hidden="true" />
}

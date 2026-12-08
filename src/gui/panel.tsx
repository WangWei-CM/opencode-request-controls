import { createKeyed, createLatest, usePlugin, type MountedSession, type PanelProps } from "@opencode/plugin/gui"
import { For, Show, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { Portal } from "solid-js/web"
import { Controls } from "../rpc"
import type { Capture, Document } from "../schema"
import { allMessages, changeRequest, ControlError, describeControlError, errorText, formatDocument, nextMessage, parseDocument } from "./helpers"
import { text, type CopyKey } from "./i18n"
import { DocumentEditor } from "./document-editor"

export function RequestPanel(props: PanelProps) {
  // A host panel stays mounted while its routed session changes, including child sessions.
  return <Show when={props.session} keyed>{(session) => <SessionPanel session={session} />}</Show>
}

function SessionPanel(props: { session: MountedSession }) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [revision, refresh] = createSignal(0)
  const [selection, select] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [notice, setNotice] = createSignal("")
  const [failure, setFailure] = createSignal("")
  const abort = new AbortController()
  const signal = AbortSignal.any([ctx.signal, abort.signal])
  onCleanup(() => abort.abort())

  const data = createLatest(
    () => ({ client: props.session.server.client, revision: revision() }),
    ({ client }, signal) => client.rpc(Controls).list({ sessionID: props.session.id }, { signal }),
  )
  createKeyed(() => props.session.server.client, (client) => {
    onCleanup(client.rpc(Controls).events.on("updated", (event) => {
      if (event.data.sessionID === props.session.id) refresh((value) => value + 1)
    }, { signal }))
  })

  const captures = createMemo(() => [...(data.latest?.captures ?? [])].sort((a, b) => b.created - a.created))
  const selected = () => captures().some((item) => item.id === selection()) ? selection() : captures()[0]?.id
  const date = (at: number) => new Date(at).toLocaleString(ctx.locale.locale() || "zh-CN")

  async function stateAction(action: "pause" | "resume") {
    if (busy()) return
    setBusy(true)
    setFailure("")
    setNotice("")
    try {
      await props.session.server.client.rpc(Controls)[action]({ sessionID: props.session.id }, { signal })
      if (signal.aborted) return
      setNotice(t(action === "pause" ? "pausedNotice" : "resumed"))
      refresh((value) => value + 1)
    } catch (error) {
      if (!signal.aborted) setFailure(errorText(error))
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  return (
    <section class="request-controls rc-panel" aria-label={t("title")}>
      <header class="rc-header">
        <h2>{t("title")}</h2>
        <div class="rc-actions">
          <button type="button" disabled={data.loading || busy()} onClick={() => refresh((value) => value + 1)}>{t("refresh")}</button>
          <button type="button" onClick={() => ctx.layout.settings("request-controls")}>{t("settings")}</button>
        </div>
      </header>
      <p class="rc-muted rc-session">{t("session")}: {props.session.server.data.session.get(props.session.id)?.title || t("untitledSession")}</p>
      <div class="rc-actions">
        <ctx.ui.Tooltip value={t("pause")}><ctx.ui.IconButton class="rc-icon-action" icon="stop" label={t("pause")} variant="ghost-muted" size="small" pressed={data.latest?.state.paused} disabled={busy() || !data.latest} onClick={() => void stateAction("pause")} /></ctx.ui.Tooltip>
        <ctx.ui.Tooltip value={t("resume")}><ctx.ui.IconButton class="rc-icon-action" icon="chevron-double-right" label={t("resume")} variant="ghost-muted" size="small" disabled={busy() || !data.latest?.state.paused} onClick={() => void stateAction("resume")} /></ctx.ui.Tooltip>
      </div>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={failure()}><p class="rc-error" role="alert">{failure()}</p></Show>
      <Show when={data.loading}><p role="status" class="rc-muted">{t("loading")}</p></Show>
      <Show when={data.error}>
        <div class="rc-error" role="alert"><p>{t("unavailable")}</p><p>{errorText(data.error)}</p></div>
      </Show>
      <Show when={data.latest && captures().length === 0}><p class="rc-empty">{t("empty")}</p></Show>
      <Show when={captures().length > 0}>
        <label class="rc-field">
          <span>{t("capture")}</span>
          <select value={selected() ?? ""} disabled={busy()} onChange={(event) => select(event.currentTarget.value)}>
            <For each={captures()}>{(capture) => (
              <option value={capture.id}>
                {date(capture.created)} · {t(capture.status)} · {capture.model.providerID}/{capture.model.id} · {capture.id}
              </option>
            )}</For>
          </select>
        </label>
        <Show when={selected()} keyed>{(captureID) => (
          <CaptureLoader session={props.session} captureID={captureID} busy={busy()} setBusy={setBusy} refresh={() => refresh((value) => value + 1)} />
        )}</Show>
      </Show>
    </section>
  )
}

interface ActionState { busy: boolean; setBusy(value: boolean): void; refresh(): void }

function CaptureLoader(props: { session: MountedSession; captureID: string } & ActionState) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const capture = createLatest(
    () => props.session.server.client,
    (client, signal) => client.rpc(Controls).get({ sessionID: props.session.id, captureID: props.captureID }, { signal }),
  )
  return <>
    <Show when={capture.loading}><p role="status">{t("loading")}</p></Show>
    <Show when={capture.error}><p role="alert" class="rc-error">{t("unavailable")} {errorText(capture.error)}</p></Show>
    <Show when={capture.latest} keyed>{(value) => <CaptureEditor session={props.session} capture={value} busy={props.busy} setBusy={props.setBusy} refresh={props.refresh} />}</Show>
  </>
}

export function RequestActions(props: { session: MountedSession; captureID: string }) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [action, setAction] = createSignal<"edit" | "revert" | "fork">()
  const [busy, setBusy] = createSignal(false)
  const capture = createLatest(
    () => action() && { client: props.session.server.client, action: action() },
    ({ client }, signal) => client.rpc(Controls).get({ sessionID: props.session.id, captureID: props.captureID }, { signal }),
  )
  return <Show when={capture.latest} keyed fallback={<>
    <DirectActions busy={capture.loading} edit={() => setAction("edit")} revert={() => setAction("revert")} fork={() => setAction("fork")} />
    <Show when={capture.loading}><span role="status">{t("loading")}</span></Show>
    <Show when={capture.error}><span role="alert" class="rc-error">{errorText(capture.error)}</span><button type="button" onClick={() => setAction(undefined)}>{t("close")}</button></Show>
  </>}>{(value) => <CaptureEditor session={props.session} capture={value} busy={busy()} setBusy={setBusy} refresh={() => {}} compact initialAction={action()} />}</Show>
}

function DirectActions(props: { busy: boolean; edit(): void; revert(): void; fork(): void }) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  return <div class="rc-direct-buttons">
    <ctx.ui.Tooltip value={t("edit")}><ctx.ui.IconButton class="rc-icon-action" icon="pencil-line" label={t("edit")} variant="ghost-muted" size="small" disabled={props.busy} onClick={props.edit} /></ctx.ui.Tooltip>
    <ctx.ui.Tooltip value={t("revertShort")}><ctx.ui.IconButton class="rc-icon-action" icon="reset" label={t("revertShort")} variant="ghost-muted" size="small" disabled={props.busy} onClick={props.revert} /></ctx.ui.Tooltip>
    <ctx.ui.Tooltip value={t("forkShort")}><ctx.ui.IconButton class="rc-icon-action" icon="fork" label={t("forkShort")} variant="ghost-muted" size="small" disabled={props.busy} onClick={props.fork} /></ctx.ui.Tooltip>
  </div>
}

function EditDialog(props: { close(): void; children: JSX.Element }) {
  const ctx = usePlugin()
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  onCleanup(() => dialog.close())
  return <Portal><dialog ref={dialog} class="request-controls rc-edit-dialog" aria-label={text(ctx.locale.locale(), "edit")}
    onCancel={(event) => { event.preventDefault(); props.close() }}>
    <header class="rc-header"><h2>{text(ctx.locale.locale(), "edit")}</h2><button type="button" onClick={props.close}>{text(ctx.locale.locale(), "close")}</button></header>
    {props.children}
  </dialog></Portal>
}

function CaptureEditor(props: { session: MountedSession; capture: Capture; compact?: boolean; initialAction?: "edit" | "revert" | "fork" } & ActionState) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const original = formatDocument(props.capture.document)
  const [draft, setDraft] = createSignal(original)
  const [saved, setSaved] = createSignal(original)
  const [restore, setRestore] = createSignal(props.capture.filesAvailable)
  const busy = () => props.busy
  const setBusy = (value: boolean) => props.setBusy(value)
  const [failure, setFailure] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const [retry, setRetry] = createSignal<"save" | "revert">()
  const [pendingFork, setPendingFork] = createSignal<string>()
  const [editing, setEditing] = createSignal(props.initialAction === "edit")
  let alive = true
  onCleanup(() => { alive = false })
  const input = { sessionID: props.session.id, captureID: props.capture.id }
  const options = { signal: ctx.signal }
  // Always obtain the live public client, not an old connection captured during setup.
  const rpc = () => props.session.server.client.rpc(Controls)
  const messages = () => allMessages((page) => props.session.server.client.message.list({ sessionID: input.sessionID, ...page }, options))
  const describe = (error: unknown) => describeControlError(error, t)

  async function change(kind: "save" | "revert", withoutFiles = false) {
    if (busy()) return
    let document: Document
    try {
      document = kind === "save" ? parseDocument(draft()) : props.capture.document
    } catch (error) {
      setFailure(`${t("invalidDocument")}: ${errorText(error)}`)
      return
    }
    setBusy(true)
    setFailure("")
    setNotice("")
    setRetry(undefined)
    try {
      await changeRequest({
        pause: () => rpc().pause({ sessionID: input.sessionID }, options),
        messages,
        restore: () => rpc().restoreFiles(input, options),
        stage: (messageID) => props.session.server.client.session.revert.stage({ sessionID: input.sessionID, messageID, files: false }, options),
        commit: () => props.session.server.client.session.revert.commit({ sessionID: input.sessionID }, options),
        save: (document) => rpc().save({ ...input, document }, options),
      }, props.capture.assistantMessageID, document, !withoutFiles && restore())
      if (!alive || ctx.signal.aborted) return
      const formatted = formatDocument(document)
      setDraft(formatted)
      setSaved(formatted)
      setNotice(t(kind === "save" ? "saved" : "reverted"))
    } catch (error) {
      if (!alive || ctx.signal.aborted) return
      setFailure(describe(error))
      if (error instanceof ControlError && error.code === "restoreFailed") setRetry(kind)
    } finally {
      if (alive && !ctx.signal.aborted) {
        setBusy(false)
        props.refresh()
      }
    }
  }

  async function fork() {
    if (busy()) return
    setBusy(true)
    setFailure("")
    setNotice("")
    let target = pendingFork()
    try {
      if (!target) {
        await rpc().pause({ sessionID: input.sessionID }, options)
        const before = nextMessage(await messages(), props.capture.assistantMessageID)
        const result = await props.session.server.client.session.fork({ sessionID: input.sessionID, ...(before ? { before } : {}) }, options)
        target = result.id
        if (alive) setPendingFork(target)
      }
      await rpc().fork({ ...input, targetSessionID: target }, options)
      if (!alive || ctx.signal.aborted) return
      setPendingFork(undefined)
      // In @opencode/plugin 2.4.2, Sessions and Router are read-only. Tabs.open is the published navigation API.
      ctx.tabs.open({ server: props.session.server.id, id: target }, { focus: true })
    } catch (error) {
      if (alive && !ctx.signal.aborted) setFailure(`${target ? `${t("forkFailed")} ` : ""}${describe(error)}`)
    } finally {
      if (alive && !ctx.signal.aborted) {
        setBusy(false)
        props.refresh()
      }
    }
  }

  onMount(() => {
    if (!props.compact) return
    if (props.initialAction === "revert") void change("revert")
    if (props.initialAction === "fork") void fork()
  })

  const editor = () => (
    <article class="rc-capture" aria-busy={busy()}>
      <div class="rc-muted rc-identifiers"><code>{props.capture.assistantMessageID}</code></div>
      <Show when={props.capture.error}><details class="rc-evidence"><summary>{t("requestError")}</summary><pre>{props.capture.error}</pre></details></Show>
      <div class="rc-field">
        <span class="rc-label-row">{t("editor")} <Show when={draft() !== saved()}><span class="rc-badge">{t("dirty")}</span></Show></span>
        <DocumentEditor value={draft()} onChange={setDraft} busy={busy()} />
      </div>
      <div class="rc-actions"><button type="button" disabled={busy() || draft() === original} onClick={() => setDraft(original)}>{t("resetDraft")}</button></div>
      <p class="rc-warning">{t("destructive")}</p>
      <label class="rc-check"><input type="checkbox" checked={restore()} disabled={busy() || !props.capture.filesAvailable} onChange={(event) => setRestore(event.currentTarget.checked)} /><span>{t("restore")}</span></label>
      <Show when={!props.capture.filesAvailable}><p class="rc-muted">{t("noSnapshot")}</p></Show>
      <Show when={props.capture.snapshotError}><p class="rc-muted">{props.capture.snapshotError}</p></Show>
      <div class="rc-actions">
        <button class="rc-primary" type="button" disabled={busy()} onClick={() => void change("save")}>{t("save")}</button>
        <button type="button" disabled={busy()} onClick={() => void change("revert")}>{t("revert")}</button>
      </div>
      <Show when={busy()}><p role="status">{t("busy")}</p></Show>
      <Show when={failure()}><p class="rc-error" role="alert">{failure()}</p></Show>
      <Show when={retry()}>{(kind) => <button type="button" disabled={busy()} onClick={() => { setRestore(false); void change(kind(), true) }}>{t("retryWithoutFiles")}</button>}</Show>
      <Show when={notice()}><p role="status">{notice()}</p></Show>
      <p class="rc-muted">{t("sharedWorkspace")}</p>
      <Show when={pendingFork()}><p class="rc-muted">{t("forkID")}: <code>{pendingFork()}</code></p></Show>
      <button type="button" disabled={busy()} onClick={() => void fork()}>{t(pendingFork() ? "retryFork" : "fork")}</button>
      <details class="rc-evidence">
        <summary>{t("wire")}</summary>
        <Show when={props.capture.wire.length > 0} fallback={<p class="rc-muted">{t("noWire")}</p>}>
          <For each={props.capture.wire}>{(wire) => (
            <label class="rc-field">
              <span>{wire.transport === "http" ? "HTTP" : "WebSocket"} · {new Date(wire.at).toLocaleString(ctx.locale.locale() || "zh-CN")}</span>
              <textarea class="rc-json rc-wire" readOnly spellcheck={false} value={wire.body} />
            </label>
          )}</For>
        </Show>
      </details>
    </article>
  )
  if (!props.compact) return editor()
  return <>
    <DirectActions busy={busy()} edit={() => setEditing(true)} revert={() => void change("revert")} fork={() => void fork()} />
    <Show when={busy()}><span role="status">{t("busy")}</span></Show>
    <Show when={failure() && !editing()}><p role="alert" class="rc-error">{failure()}</p></Show>
    <Show when={!editing() ? retry() : undefined}>{(kind) => <button type="button" disabled={busy()} onClick={() => { setRestore(false); void change(kind(), true) }}>{t("retryWithoutFiles")}</button>}</Show>
    <Show when={notice() && !editing()}><p role="status">{notice()}</p></Show>
    <Show when={editing()}><EditDialog close={() => setEditing(false)}>{editor()}</EditDialog></Show>
  </>
}

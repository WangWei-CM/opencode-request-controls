import { createKeyed, createLatest, usePlugin } from "@opencode/plugin/gui"
import { For, Show, createSignal, onCleanup } from "solid-js"
import { Controls } from "../rpc"
import type { Settings } from "../schema"
import { draftNativeRetry, draftRule, errorText, moveItem, settingsFromDraft, SettingsError, type RuleDraft } from "./helpers"
import { text, type CopyKey } from "./i18n"

export function RequestSettings() {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [revision, refresh] = createSignal(0)
  const [updated, setUpdated] = createSignal(false)
  const settings = createLatest(
    () => ({ client: ctx.client, revision: revision() }),
    ({ client }, signal) => client.rpc(Controls).settings({}, { signal }),
  )
  createKeyed(() => ctx.client, (client) => {
    onCleanup(client.rpc(Controls).events.on("settingsUpdated", () => { setUpdated(true) }, { signal: ctx.signal }))
  })
  const reload = () => {
    setUpdated(false)
    refresh((value) => value + 1)
  }

  return (
    <section class="request-controls rc-settings" aria-label={t("settings")}>
      <h1>{t("settings")}</h1>
      <p class="rc-muted">{t("settingsHint")}</p>
      <Show when={settings.loading}><p role="status">{t("loading")}</p></Show>
      <Show when={settings.error}>
        <div class="rc-error" role="alert"><p>{t("unavailable")}</p><p>{errorText(settings.error)}</p></div>
        <button type="button" onClick={reload}>{t("refresh")}</button>
      </Show>
      <Show when={updated()}><p class="rc-warning" role="status">{t("settingsUpdated")}</p></Show>
      <Show when={settings.latest} keyed>{(value) => <SettingsForm initial={value} reload={reload} saved={() => setUpdated(false)} />}</Show>
    </section>
  )
}

function SettingsForm(props: { initial: Settings; reload(): void; saved(): void }) {
  const ctx = usePlugin()
  const t = (key: CopyKey) => text(ctx.locale.locale(), key)
  const [enabled, setEnabled] = createSignal(props.initial.enabled)
  const [rules, setRules] = createSignal(props.initial.rules.map(draftRule))
  const [retry, setRetry] = createSignal(draftNativeRetry(props.initial.nativeRetry))
  const [busy, setBusy] = createSignal(false)
  const [failure, setFailure] = createSignal("")
  const [notice, setNotice] = createSignal("")
  const abort = new AbortController()
  const signal = AbortSignal.any([ctx.signal, abort.signal])
  onCleanup(() => abort.abort())

  function update(id: string, patch: Partial<RuleDraft>) {
    setNotice("")
    setRules((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item))
  }

  async function save() {
    if (busy()) return
    setBusy(true)
    setFailure("")
    setNotice("")
    try {
      const settings = settingsFromDraft(enabled(), rules(), retry())
      const saved = await ctx.client.rpc(Controls).configure(settings, { signal })
      if (signal.aborted) return
      setEnabled(saved.enabled)
      setRules(saved.rules.map(draftRule))
      setRetry(draftNativeRetry(saved.nativeRetry))
      props.saved()
      setNotice(t("settingsSaved"))
    } catch (error) {
      if (!signal.aborted) setFailure(`${t("invalidSettings")}: ${error instanceof SettingsError ? t(error.code) : errorText(error)}`)
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  return <form onSubmit={(event) => { event.preventDefault(); void save() }} aria-busy={busy()}>
    <fieldset disabled={busy()} class="rc-form-body">
      <fieldset class="rc-rule">
        <legend>{t("nativeRetry")}</legend>
        <label class="rc-field"><span>{t("retryMode")}</span><select value={retry().mode} onChange={(event) => {
          setRetry((value) => ({ ...value, mode: event.currentTarget.value as typeof value.mode }))
          setNotice("")
        }}>
          <option value="default">{t("retryDefault")}</option>
          <option value="immediate">{t("retryImmediate")}</option>
          <option value="fixed">{t("retryFixed")}</option>
          <option value="exponential">{t("retryExponential")}</option>
          <option value="disabled">{t("retryDisabled")}</option>
        </select></label>
        <p class="rc-muted">{t("nativeRetryHint")}</p>
        <Show when={retry().mode === "fixed" || retry().mode === "exponential"}>
          <label class="rc-field"><span>{t("retryDelay")}</span><input type="text" inputMode="numeric" value={retry().delayMs} onInput={(event) => {
            const delayMs = event.currentTarget.value
            setRetry((value) => ({ ...value, delayMs })); setNotice("")
          }} /></label>
        </Show>
        <Show when={retry().mode !== "default" && retry().mode !== "disabled"}>
          <label class="rc-field"><span>{t("retryAttempts")}</span><input type="text" inputMode="numeric" value={retry().maxAttempts} onInput={(event) => {
            const maxAttempts = event.currentTarget.value
            setRetry((value) => ({ ...value, maxAttempts })); setNotice("")
          }} /></label>
          <p class="rc-muted">{t("retryAttemptsHint")}</p>
        </Show>
      </fieldset>
      <label class="rc-check rc-master"><input type="checkbox" checked={enabled()} onChange={(event) => { setEnabled(event.currentTarget.checked); setNotice("") }} /><span>{t("master")}</span></label>
      <Show when={rules().length === 0}><p class="rc-empty">{t("noRules")}</p></Show>
      <For each={rules().map((rule) => rule.id)}>{(id, index) => {
        const rule = () => rules().find((item) => item.id === id)!
        return <fieldset class="rc-rule">
          <legend>{t("rule")} {index() + 1}</legend>
          <div class="rc-actions">
            <button type="button" disabled={index() === 0} aria-label={`${t("rule")} ${index() + 1}: ${t("moveUp")}`} onClick={() => setRules((items) => moveItem(items, index(), index() - 1))}>{t("moveUp")}</button>
            <button type="button" disabled={index() === rules().length - 1} aria-label={`${t("rule")} ${index() + 1}: ${t("moveDown")}`} onClick={() => setRules((items) => moveItem(items, index(), index() + 1))}>{t("moveDown")}</button>
            <button type="button" aria-label={`${t("rule")} ${index() + 1}: ${t("removeRule")}`} onClick={() => setRules((items) => items.filter((item) => item.id !== id))}>{t("removeRule")}</button>
          </div>
          <label class="rc-check"><input type="checkbox" checked={rule().enabled} onChange={(event) => update(id, { enabled: event.currentTarget.checked })} /><span>{t("enabled")}</span></label>
          <label class="rc-field"><span>{t("keyword")}</span><input type="text" required value={rule().keyword} onInput={(event) => update(id, { keyword: event.currentTarget.value })} /></label>
          <label class="rc-check"><input type="checkbox" checked={rule().replaceEnabled} onChange={(event) => update(id, { replaceEnabled: event.currentTarget.checked })} /><span>{t("replaceEnabled")}</span></label>
          <Show when={rule().replaceEnabled}>
            <label class="rc-field"><span>{t("replacement")}</span><textarea rows={3} value={rule().replacement} onInput={(event) => update(id, { replacement: event.currentTarget.value })} /></label>
          </Show>
          <label class="rc-check"><input type="checkbox" checked={rule().continueEnabled} onChange={(event) => update(id, { continueEnabled: event.currentTarget.checked })} /><span>{t("continueEnabled")}</span></label>
          <div class="rc-continuation">
            <h3>{t("prompts")}</h3>
            <p class="rc-muted">{t("promptsHint")}</p>
            {/* Index positions, not prompt strings, keep focus stable while each prompt is edited. */}
            <For each={rule().prompts.map((_, index) => index)}>{(promptIndex) => <div class="rc-prompt">
              <label class="rc-field"><span>{t("prompt")} {promptIndex + 1}</span><textarea rows={3} value={rule().prompts[promptIndex]} onInput={(event) => {
                const prompts = [...rule().prompts]
                prompts[promptIndex] = event.currentTarget.value
                update(id, { prompts })
              }} /></label>
              <button type="button" aria-label={`${t("removePrompt")} ${promptIndex + 1}`} onClick={() => update(id, { prompts: rule().prompts.filter((_, index) => index !== promptIndex) })}>{t("removePrompt")}</button>
            </div>}</For>
            <button type="button" onClick={() => update(id, { prompts: [...rule().prompts, ""] })}>{t("addPrompt")}</button>
            <label class="rc-field"><span>{t("maxAttempts")}</span><input type="text" inputMode="numeric" value={rule().maxAttempts} onInput={(event) => update(id, { maxAttempts: event.currentTarget.value })} /></label>
            <label class="rc-check"><input type="checkbox" checked={rule().retryPrevious} onChange={(event) => update(id, { retryPrevious: event.currentTarget.checked })} /><span>{t("retryPrevious")}</span></label>
          </div>
        </fieldset>
      }}</For>
      <div class="rc-actions">
        <button type="button" onClick={() => { setRules((items) => [...items, draftRule()]); setNotice("") }}>{t("addRule")}</button>
        <button type="submit" class="rc-primary">{t("saveSettings")}</button>
        <button type="button" onClick={props.reload}>{t("reloadSettings")}</button>
      </div>
    </fieldset>
    <Show when={busy()}><p role="status">{t("busy")}</p></Show>
    <Show when={failure()}><p class="rc-error" role="alert">{failure()}</p></Show>
    <Show when={notice()}><p role="status">{notice()}</p></Show>
  </form>
}

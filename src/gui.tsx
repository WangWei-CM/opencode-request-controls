import { Command, MenuItem, Panel, Plugin, SettingsPage, Slot, Style, type PanelTab } from "@opencode/plugin/gui"
import { en, text, zh } from "./gui/i18n"
import { RequestPanel } from "./gui/panel"
import { RequestSettings } from "./gui/settings"
import { RequestShortcuts } from "./gui/shortcuts"
import css from "./gui/style.css?raw"

export default Plugin.define({
  i18n: { en, zh, "zh-CN": zh, "zh-TW": zh },
  setup(ctx) {
    const t = (key: keyof typeof en) => text(ctx.locale.locale(), key)
    const key = `${ctx.id}:requests`
    const tab: PanelTab = { id: "requests", get title() { return t("title") }, closable: "compact", fallback: true }

    ctx.add(Style, css)
    ctx.add(Panel, {
      id: "requests",
      region: "side",
      width: 560,
      mobile: { get title() { return t("title") }, order: 45, kind: "menu" },
      list: (input) => input.open.includes(tab.id) ? [tab] : [],
      render: (props) => <RequestPanel {...props} />,
    })
    ctx.add(Command, (): Command => ({
      id: "open",
      title: t("open"),
      keywords: "request context retry error 请求 上下文 重试 错误",
      section: "session",
      enabled: !!ctx.sessions.current(),
      run: () => {
        const session = ctx.sessions.current()
        if (session) ctx.layout.open(key, session)
      },
    }))
    ctx.add(MenuItem, (): MenuItem => {
      const session = ctx.sessions.current()
      return {
        id: "requests",
        menu: "session.panel",
        title: t("title"),
        keybind: `${ctx.id}.open`,
        opened: !!session && ctx.layout.state(key, session) !== "closed",
        run: () => { if (session) ctx.layout.open(key, session) },
      }
    })
    ctx.add(Slot, {
      at: "session.header",
      render: (input) => <>
        <span class="request-controls"><button type="button" disabled={!input.active} aria-label={t("open")} onClick={() => ctx.layout.open(key, input.session)}>{t("title")}</button></span>
        <RequestShortcuts session={input.session} active={input.active} />
      </>,
    })
    ctx.add(SettingsPage, {
      id: "request-controls",
      get title() { return t("title") },
      render: () => <RequestSettings />,
    })
  },
})

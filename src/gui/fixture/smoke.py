"""Isolated mock-RPC visual smoke test. Requires an existing Python Playwright install."""
import json
import os
from pathlib import Path
import re
import sys

from playwright.sync_api import sync_playwright, expect


def expect_icon(button, icon):
    expect(button).to_have_attribute("data-fixture-icon", icon)
    expect(button).to_have_attribute("data-fixture-variant", "ghost-muted")
    expect(button).to_have_attribute("data-fixture-size", "small")
    expect(button.locator("svg path")).to_have_count(1)
    assert button.inner_text().strip() == ""
    assert button.evaluate("el => ['Top', 'Right', 'Bottom', 'Left'].every(side => getComputedStyle(el)['border' + side + 'Width'] === '0px')")


def expect_editor_icons(root):
    for label, icon in {"添加一条": "plus", "添加字段": "plus", "删除": "trash", "上移": "arrow-up", "下移": "chevron-down"}.items():
        buttons = root.locator(".rc-document-editor").get_by_role("button", name=label, exact=True)
        assert buttons.count() > 0, label
        for button in buttons.all():
            expect_icon(button, icon)


def expect_centered(page, dialog):
    expect(dialog).to_be_visible()
    box, viewport = dialog.bounding_box(), page.viewport_size
    assert box is not None and viewport is not None
    assert abs(box["x"] + box["width"] / 2 - viewport["width"] / 2) < 2, box
    assert abs(box["y"] + box["height"] / 2 - viewport["height"] / 2) < 2, box
    assert box["x"] >= 0 and box["y"] >= 0
    assert box["x"] + box["width"] <= viewport["width"]
    assert box["y"] + box["height"] <= viewport["height"]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert dialog.locator(".rc-dialog-scroll").evaluate("el => el.scrollWidth <= el.clientWidth")


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    page = browser.new_page(viewport={"width": 900, "height": 1100})
    errors = []
    output = Path(os.environ.get("OPENCODE_GUI_FIXTURE_OUTPUT", Path(os.environ.get("LOCALAPPDATA", ".")) / "Temp" / "opencode" / "request-controls-gui-fixture"))
    output.mkdir(parents=True, exist_ok=True)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(sys.argv[1])
    editor = page.locator("#fixture-panel textarea.rc-json:not(.rc-wire)")
    main_panel = page.locator("#fixture-panel")
    expect(main_panel.get_by_role("tab", name="System", exact=True)).to_have_attribute("aria-selected", "true")
    system_text = main_panel.get_by_role("textbox", name="text", exact=True)
    expect(system_text).to_have_js_property("tagName", "TEXTAREA")
    system_type = main_panel.get_by_role("textbox", name="type", exact=True)
    expect(system_type).to_have_js_property("tagName", "INPUT")
    expect(system_type).to_have_js_property("type", "text")
    expect(system_type).to_have_value("text")
    expect_editor_icons(main_panel)
    expect_icon(main_panel.get_by_role("button", name="暂停", exact=True), "stop")
    expect_icon(main_panel.get_by_role("button", name="继续", exact=True), "chevron-double-right")
    escaped = 'System "quoted"\nsecond line \\ path'
    system_text.fill(escaped)
    system_text.press_sequentially("!")
    expect(system_text).to_be_focused()
    expect(system_text).to_have_value(escaped + "!")
    system_rate = main_panel.locator('[data-field-path=\'["system",0,"text"]\'] > .rc-field-toolbar .rc-cache-estimate').inner_text()
    main_panel.get_by_role("tab", name="历史消息", exact=True).click()
    message_rate = main_panel.locator('[data-field-path=\'["messages",0,"content",0,"text"]\'] > .rc-field-toolbar .rc-cache-estimate').inner_text()
    assert re.fullmatch(r"\d+%", system_rate) and re.fullmatch(r"\d+%", message_rate)
    assert int(re.sub(r"\D", "", system_rate)) <= int(re.sub(r"\D", "", message_rate))
    main_panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    assert json.loads(editor.input_value())["system"][0]["text"] == escaped + "!"
    main_panel.get_by_role("tab", name="请求选项", exact=True).click()
    assert all(re.fullmatch(r"\d+%", value) for value in main_panel.locator(".rc-cache-estimate").all_text_contents())
    main_panel.get_by_role("spinbutton", name="max_tokens", exact=True).fill("2048")
    main_panel.get_by_role("spinbutton", name="max_tokens", exact=True).press("Tab")
    main_panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    assert json.loads(editor.input_value())["options"]["max_tokens"] == 2048
    valid = editor.input_value()
    editor.fill("{")
    main_panel.get_by_role("tab", name="System", exact=True).click()
    expect(main_panel.get_by_role("alert")).to_contain_text("请先在")
    main_panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    expect(editor).to_have_value("{")
    editor.fill(valid)
    # Keep the existing action fixture baseline for the rest of the suite.
    main_panel.get_by_role("button", name="重置为捕获的原始请求", exact=True).click()
    main_panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    expect(editor).to_be_visible()
    older_button = page.locator('[data-rm-message="old-assistant"] .rc-metric-action').get_by_role("button", name="编辑", exact=True)
    current_button = page.locator('[data-rm-message="z-assistant"] .rc-metric-action').get_by_role("button", name="编辑", exact=True)
    expect(older_button).to_be_enabled()
    expect(current_button).to_be_enabled()
    uncaptured_actions = page.locator('[data-rm-message="uncaptured"] .rc-metric-action')
    uncaptured_buttons = uncaptured_actions.locator(".rc-direct-buttons > button")
    expect(uncaptured_actions.get_by_role("button")).to_have_count(3)
    expect(uncaptured_buttons).to_have_count(3)
    expect(uncaptured_actions.get_by_role("button", name="编辑", exact=True)).to_be_enabled()
    expect(uncaptured_actions.get_by_role("button", name="撤回", exact=True)).to_be_enabled()
    expect(uncaptured_actions.get_by_role("button", name="Fork", exact=True)).to_be_enabled()
    assert not page.evaluate("fixture.calls.some(x => x.method === 'reconstruct')")
    for button, icon in zip(uncaptured_buttons.all(), ["pencil-line", "reset", "fork"]):
        expect_icon(button, icon)
    page.screenshot(path=str(output / "direct-buttons-desktop.png"), full_page=True)
    dialog = page.get_by_role("dialog", name="编辑", exact=True)
    older_button.click()
    expect_centered(page, dialog)
    expect_icon(dialog.get_by_role("button", name="关闭", exact=True), "close")
    dialog.get_by_role("tab", name="原始 JSON", exact=True).click()
    expect(dialog.locator("textarea.rc-json:not(.rc-wire)")).to_have_value(re.compile("Question older"))
    page.screenshot(path=str(output / "direct-edit-dialog.png"), full_page=True)

    # Temporary, unsaved editor data exercises the actual scroll body and its right-hand overview.
    temporary = json.loads(dialog.locator("textarea.rc-json:not(.rc-wire)").input_value())
    temporary["messages"] = [{"role": "user", "content": [{"type": "text", "text": "\n".join(
        f"Overview message {index + 1}, line {line + 1}: bounded long text for scrolling." for line in range(12)
    )}]} for index in range(3)]
    dialog.locator("textarea.rc-json:not(.rc-wire)").fill(json.dumps(temporary, ensure_ascii=False, indent=2))
    dialog.get_by_role("tab", name="历史消息", exact=True).click()
    expect(dialog.get_by_role("tabpanel", name="历史消息", exact=True).locator(":scope > .rc-document-item")).to_have_count(3)
    expect_editor_icons(dialog)
    expect(dialog.get_by_role("textbox", name="type", exact=True).first).to_have_js_property("tagName", "INPUT")
    expect(dialog.get_by_role("textbox", name="text", exact=True).first).to_have_js_property("tagName", "TEXTAREA")
    scroll_body = dialog.locator(".rc-dialog-scroll")
    overview = dialog.get_by_role("scrollbar", name="编辑内容缩略滚动条", exact=True)
    expect(overview).to_have_attribute("aria-controls", scroll_body.get_attribute("id"))
    expect(overview).to_have_attribute("aria-orientation", "vertical")
    page.wait_for_function("Number(document.querySelector('dialog[open] [role=scrollbar]').getAttribute('aria-valuemax')) > 0")
    overview.press("Home")
    expect(overview).to_have_attribute("aria-valuenow", "0")
    track, body_box = overview.bounding_box(), scroll_body.bounding_box()
    assert track is not None and body_box is not None
    assert track["x"] >= body_box["x"] + body_box["width"]
    overview.click(position={"x": track["width"] / 2, "y": track["height"] * 0.75})
    expect(overview).not_to_have_attribute("aria-valuenow", "0")
    clicked_top = scroll_body.evaluate("el => el.scrollTop")
    clicked_value = overview.get_attribute("aria-valuenow")
    assert clicked_top > 0 and abs(float(clicked_value) - clicked_top) < 1
    thumb = overview.locator(".rc-overview-viewport").bounding_box()
    assert thumb is not None
    page.mouse.move(thumb["x"] + thumb["width"] / 2, thumb["y"] + thumb["height"] / 2)
    page.mouse.down()
    page.mouse.move(track["x"] + track["width"] / 2, track["y"] + track["height"] * 0.2, steps=5)
    page.mouse.up()
    expect(overview).not_to_have_attribute("aria-valuenow", clicked_value)
    dragged_top = scroll_body.evaluate("el => el.scrollTop")
    assert dragged_top < clicked_top
    assert abs(float(overview.get_attribute("aria-valuenow")) - dragged_top) < 1
    expect_centered(page, dialog)
    page.set_viewport_size({"width": 390, "height": 844})
    expect_centered(page, dialog)
    page.screenshot(path=str(output / "edit-dialog-mobile.png"), full_page=True)
    page.set_viewport_size({"width": 900, "height": 1100})
    dialog.get_by_role("button", name="关闭", exact=True).click()
    current_button.click()
    dialog.get_by_role("tab", name="原始 JSON", exact=True).click()
    expect(dialog.locator("textarea.rc-json:not(.rc-wire)")).to_have_value(re.compile("Question main"))
    dialog.get_by_role("button", name="关闭", exact=True).click()
    # Direct actions do not open the side panel or the editor dialog.
    before = page.evaluate("fixture.calls.length")
    current_actions = page.locator('[data-rm-message="z-assistant"] .rc-metric-action')
    current_actions.get_by_role("button", name="撤回", exact=True).click()
    expect(current_actions.get_by_role("alert")).to_contain_text("git restore failed")
    expect(dialog).to_have_count(0)
    direct_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert [item["method"] for item in direct_calls] == ["pause", "message.list", "message.list", "restoreFiles"]
    current_actions.get_by_role("button", name="仅撤回会话 / 不恢复文件重试", exact=True).click()
    expect(current_actions.get_by_role("status")).to_contain_text("已恢复原始请求")
    before = page.evaluate("fixture.calls.length")
    current_actions.get_by_role("button", name="Fork", exact=True).click()
    page.wait_for_function("fixture.calls.some(x => x.method === 'tabs.open')")
    direct_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert [item["method"] for item in direct_calls] == ["pause", "message.list", "message.list", "fork", "fork-baseline", "tabs.open"]
    # Old, uncaptured requests use only native history plus the rewind RPC.
    before = page.evaluate("fixture.calls.length")
    uncaptured_actions.get_by_role("button", name="撤回", exact=True).click()
    expect(uncaptured_actions.get_by_role("status")).to_contain_text("会话已撤回，文件未改动")
    expect(uncaptured_actions.get_by_role("alert")).to_have_count(0)
    expect(dialog).to_have_count(0)
    expect(main_panel).to_be_visible()
    history_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert history_calls == [
        {"method": "pause", "input": {"sessionID": "main"}},
        {"method": "message.list", "input": {"sessionID": "main", "limit": 100, "order": "asc"}},
        {"method": "message.list", "input": {"sessionID": "main", "limit": 100, "cursor": "second-page"}},
        {"method": "stage", "input": {"sessionID": "main", "messageID": "uncaptured-next", "files": False}},
        {"method": "commit", "input": {"sessionID": "main"}},
        {"method": "rewind", "input": {"sessionID": "main", "assistantMessageID": "uncaptured"}},
    ]
    # A history fork pauses the returned native session, without copying a capture baseline.
    before = page.evaluate("fixture.calls.length")
    uncaptured_actions.get_by_role("button", name="Fork", exact=True).click()
    page.wait_for_function("offset => fixture.calls.slice(offset).some(x => x.method === 'tabs.open')", arg=before)
    expect(uncaptured_actions.get_by_role("button", name="Fork", exact=True)).to_be_enabled()
    expect(uncaptured_actions.get_by_role("alert")).to_have_count(0)
    expect(dialog).to_have_count(0)
    history_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert history_calls == [
        {"method": "pause", "input": {"sessionID": "main"}},
        {"method": "message.list", "input": {"sessionID": "main", "limit": 100, "order": "asc"}},
        {"method": "message.list", "input": {"sessionID": "main", "limit": 100, "cursor": "second-page"}},
        {"method": "fork", "input": {"sessionID": "main", "before": "uncaptured-next"}},
        {"method": "pause", "input": {"sessionID": "fork-history"}},
        {"method": "tabs.open", "input": {"server": "fixture", "id": "fork-history"}},
    ]
    # Optional real-metrics run verifies its own layout reserves the new height.
    page.wait_for_function("""() => {
      const cards = [...document.querySelectorAll('.rm-gutter-annotation')].filter(x => !x.hidden);
      return cards.every((card, i) => !i || card.getBoundingClientRect().top >= cards[i-1].getBoundingClientRect().bottom);
    }""")
    page.get_by_role("button", name="Toggle metrics", exact=True).click()
    expect(page.locator(".rc-metric-action")).to_have_count(0)
    page.get_by_role("button", name="Toggle metrics", exact=True).click()
    expect(page.locator(".rc-metric-action")).to_have_count(3)
    assert not page.evaluate("fixture.calls.some(x => x.method === 'reconstruct')")
    page.evaluate("fixture.calls.length = 0")
    doc = json.loads(editor.input_value())
    assert doc["options"] == {"temperature": 0.7, "max_tokens": 4096, "stream": True}
    doc["options"]["max_tokens"] = 2048
    draft = json.dumps(doc, ensure_ascii=False, indent=2)
    editor.fill(draft)
    page.get_by_role("button", name="保存并撤回后续消息", exact=True).click()
    expect(page.get_by_role("alert")).to_contain_text("git restore failed: fixture index.lock exists")
    expect(editor).to_have_value(draft)
    assert not page.evaluate("fixture.calls.some(x => x.method === 'stage')")

    # Evidence stays read-only; record the failed state and mobile layout.
    page.get_by_text("只读传输证据（不含请求头）", exact=True).click()
    expect(page.locator("textarea.rc-wire")).to_have_attribute("readonly", "")
    page.screenshot(path=str(output / "restore-failure-desktop.png"), full_page=True)
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.screenshot(path=str(output / "restore-failure-mobile.png"), full_page=True)

    page.get_by_role("button", name="仅撤回会话 / 不恢复文件重试", exact=True).click()
    expect(page.get_by_role("status")).to_contain_text("请求已保存")
    calls = page.evaluate("fixture.calls")
    stage = next(item["input"] for item in calls if item["method"] == "stage")
    assert stage == {"sessionID": "main", "messageID": "a-next", "files": False}
    saved = next(item["input"] for item in calls if item["method"] == "save")
    assert saved["document"]["options"]["max_tokens"] == 2048
    assert len([item for item in calls if item["method"] == "message.list"]) == 4

    # Reconstruct only when Edit is opened, after native history actions and captured saves.
    assert not page.evaluate("fixture.calls.some(x => x.method === 'reconstruct')")
    page.set_viewport_size({"width": 900, "height": 1100})
    before = page.evaluate("fixture.calls.length")
    uncaptured_actions.get_by_role("button", name="编辑", exact=True).click()
    expect_centered(page, dialog)
    expect(dialog).to_contain_text("历史重建：")
    expect(dialog.get_by_text("沿用当前配置：", exact=True)).to_be_visible()
    reconstruction_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert [item["method"] for item in reconstruction_calls] == ["message.list", "message.list", "reconstruct"]
    assert reconstruction_calls[0]["input"] == {"sessionID": "main", "limit": 100, "order": "asc"}
    assert reconstruction_calls[1]["input"] == {"sessionID": "main", "limit": 100, "cursor": "second-page"}
    reconstruction = reconstruction_calls[2]["input"]
    assert reconstruction["sessionID"] == "main"
    assert reconstruction["assistantMessageID"] == "uncaptured"
    assert [message["id"] for message in reconstruction["history"]] == [
        "history-user", "uncaptured", "uncaptured-next", "old-assistant", "z-assistant", "a-next",
    ]
    assert reconstruction["history"][1]["type"] == "assistant"
    inherit_system = dialog.get_by_role("checkbox", name="System", exact=True)
    inherit_tools = dialog.get_by_role("checkbox", name="工具定义", exact=True)
    inherit_options = dialog.get_by_role("checkbox", name="请求选项", exact=True)
    for checkbox in (inherit_system, inherit_tools, inherit_options):
        expect(checkbox).to_be_enabled()
        expect(checkbox).to_be_checked()
    history_restore = dialog.get_by_role("checkbox", name="同时将文件恢复到所选请求完成时的状态", exact=True)
    expect(history_restore).to_be_disabled()
    expect(history_restore).not_to_be_checked()
    expect(dialog.locator("textarea.rc-wire")).to_have_count(0)

    # Editing a message preserves all three inherited sections and never invents a cache percentage.
    dialog.get_by_role("tab", name="历史消息", exact=True).click()
    history_text = dialog.get_by_role("textbox", name="text", exact=True)
    expect(history_text).to_have_value("Question history main")
    history_text.fill('Edited history "quoted"\nsecond line \\ path')
    history_rate = dialog.locator('[data-field-path=\'["messages",0,"content",0,"text"]\'] > .rc-field-toolbar .rc-cache-estimate')
    expect(history_rate).to_have_text("—")
    expect(history_rate).to_have_attribute("aria-label", "缺少历史请求完整前缀，缓存比例未知。")
    for checkbox in (inherit_system, inherit_tools, inherit_options):
        expect(checkbox).to_be_checked()
    history_document = {
        "version": 1, "system": [],
        "messages": [{"role": "user", "content": [{"type": "text", "text": 'Edited history "quoted"\nsecond line \\ path'}]}],
        "tools": {}, "options": {},
    }
    before = page.evaluate("fixture.calls.length")
    dialog.get_by_role("button", name="保存并撤回后续消息", exact=True).click()
    page.wait_for_function("offset => fixture.calls.slice(offset).some(x => x.method === 'save')", arg=before)
    expect(dialog.get_by_role("status")).to_contain_text("请求已保存")
    expect(dialog.get_by_role("alert")).to_have_count(0)
    history_save_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert [item["method"] for item in history_save_calls] == ["pause", "message.list", "message.list", "stage", "commit", "save"]
    assert history_save_calls[3]["input"] == {"sessionID": "main", "messageID": "uncaptured-next", "files": False}
    assert history_save_calls[4]["input"] == {"sessionID": "main"}
    assert history_save_calls[5]["input"] == {
        "sessionID": "main", "captureID": "uncaptured", "document": history_document,
        "inherit": ["system", "tools", "options"],
    }

    # An explicit system edit disables its inheritance; opting out of empty tools must stay explicit.
    dialog.get_by_role("tab", name="System", exact=True).click()
    dialog.get_by_role("tabpanel", name="System", exact=True).get_by_role("button", name="添加一条", exact=True).click()
    dialog.get_by_role("textbox", name="text", exact=True).fill("Explicit history system")
    expect(inherit_system).not_to_be_checked()
    expect(inherit_tools).to_be_checked()
    expect(inherit_options).to_be_checked()
    inherit_tools.uncheck()
    expect(inherit_tools).not_to_be_checked()
    dialog.get_by_role("tab", name="原始 JSON", exact=True).click()
    history_document["system"] = [{"type": "text", "text": "Explicit history system"}]
    assert json.loads(dialog.locator("textarea.rc-json:not(.rc-wire)").input_value()) == {
        key: value for key, value in history_document.items() if key != "version"
    }
    before = page.evaluate("fixture.calls.length")
    dialog.get_by_role("button", name="保存并撤回后续消息", exact=True).click()
    page.wait_for_function("offset => fixture.calls.slice(offset).some(x => x.method === 'save')", arg=before)
    expect(dialog.get_by_role("status")).to_contain_text("请求已保存")
    expect(dialog.get_by_role("alert")).to_have_count(0)
    history_save_calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert [item["method"] for item in history_save_calls] == ["pause", "message.list", "message.list", "stage", "commit", "save"]
    assert history_save_calls[-1]["input"] == {
        "sessionID": "main", "captureID": "uncaptured", "document": history_document, "inherit": ["options"],
    }
    assert len(page.evaluate("fixture.calls.filter(x => x.method === 'reconstruct')")) == 1
    expect(history_restore).to_be_disabled()
    page.screenshot(path=str(output / "history-reconstructed-edit-desktop.png"), full_page=True)
    dialog.get_by_role("button", name="关闭", exact=True).click()
    expect(dialog).to_have_count(0)
    page.set_viewport_size({"width": 390, "height": 844})

    page.get_by_role("button", name="Route main / child").click()
    main_panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    expect(editor).to_have_value(re.compile("Question child"))
    page.set_viewport_size({"width": 900, "height": 1100})
    expect(page.locator('[data-rm-message="old-assistant"]')).to_have_count(0)
    expect(page.locator(".rc-metric-action")).to_have_count(2)
    page.set_viewport_size({"width": 390, "height": 844})
    page.get_by_role("button", name="Switch language").click()
    expect(page.get_by_role("heading", name="Request controls", exact=True)).to_be_visible()
    page.get_by_role("button", name="Request control settings", exact=True).click()
    expect(page.get_by_text("No error recovery rules. Add a rule to start.", exact=True)).to_be_visible()
    page.get_by_role("button", name="Add rule", exact=True).click()
    page.get_by_label("Error keyword", exact=True).fill("fixture timeout")
    page.get_by_label("Enable automatic continuation independently", exact=True).check()
    page.get_by_role("button", name="Add prompt", exact=True).click()
    page.get_by_label("Continuation prompt 1", exact=True).fill("Please continue")
    page.get_by_role("button", name="Save settings", exact=True).click()
    expect(page.get_by_role("status")).to_contain_text("Settings saved to the server.")
    page.get_by_role("button", name="Run plugin command", exact=True).click()
    page.get_by_role("button", name="Request control settings", exact=True).click()
    expect(page.get_by_label("Error keyword", exact=True)).to_have_value("fixture timeout")
    expect(page.get_by_label("Continuation prompt 1", exact=True)).to_have_value("Please continue")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.screenshot(path=str(output / "saved-settings-mobile.png"), full_page=True)
    assert not errors, errors
    print(f"PASS: structured tabs, escaped text/typing focus, native action icons, scalar inputs/body textareas, percentage-only cache estimates, centered desktop/mobile dialogs, scroll overview click/drag, per-request edit dialogs, direct revert/fork, uncaptured native icons/history rewind/fork, lazy history reconstruction/edit/save, inherited sections and explicit empty tools, unknown historical cache, metrics toggle and no overlap, native options, restore error/draft, paginated revert, child routing, locale, settings reopen, mobile width. Screenshots: {output}")
    browser.close()

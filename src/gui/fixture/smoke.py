"""Isolated mock-RPC visual smoke test. Requires an existing Python Playwright install."""
import json
import os
from pathlib import Path
import re
import sys

from playwright.sync_api import sync_playwright, expect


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
    escaped = 'System "quoted"\nsecond line \\ path'
    system_text.fill(escaped)
    system_text.press_sequentially("!")
    expect(system_text).to_be_focused()
    expect(system_text).to_have_value(escaped + "!")
    system_rate = main_panel.locator('[data-field-path=\'["system",0,"text"]\'] > .rc-field-toolbar .rc-cache-estimate').inner_text()
    main_panel.get_by_role("tab", name="历史消息", exact=True).click()
    message_rate = main_panel.locator('[data-field-path=\'["messages",0,"content",0,"text"]\'] > .rc-field-toolbar .rc-cache-estimate').inner_text()
    assert int(re.sub(r"\D", "", system_rate)) <= int(re.sub(r"\D", "", message_rate))
    main_panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    assert json.loads(editor.input_value())["system"][0]["text"] == escaped + "!"
    main_panel.get_by_role("tab", name="请求选项", exact=True).click()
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
    expect(page.locator('[data-rm-message="uncaptured"] .rc-metric-action button')).to_be_disabled()
    page.screenshot(path=str(output / "direct-buttons-desktop.png"), full_page=True)
    dialog = page.get_by_role("dialog", name="编辑", exact=True)
    older_button.click()
    dialog.get_by_role("tab", name="原始 JSON", exact=True).click()
    expect(dialog.locator("textarea.rc-json:not(.rc-wire)")).to_have_value(re.compile("Question older"))
    page.screenshot(path=str(output / "direct-edit-dialog.png"), full_page=True)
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
    # Optional real-metrics run verifies its own layout reserves the new height.
    page.wait_for_function("""() => {
      const cards = [...document.querySelectorAll('.rm-gutter-annotation')].filter(x => !x.hidden);
      return cards.every((card, i) => !i || card.getBoundingClientRect().top >= cards[i-1].getBoundingClientRect().bottom);
    }""")
    page.get_by_role("button", name="Toggle metrics", exact=True).click()
    expect(page.locator(".rc-metric-action")).to_have_count(0)
    page.get_by_role("button", name="Toggle metrics", exact=True).click()
    expect(page.locator(".rc-metric-action")).to_have_count(3)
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
    print(f"PASS: structured tabs, escaped text/typing focus, ordered cache estimates, per-request edit dialogs, direct revert/fork, uncaptured request, metrics toggle and no overlap, native options, restore error/draft, paginated revert, child routing, locale, settings reopen, mobile width. Screenshots: {output}")
    browser.close()

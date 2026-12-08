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
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(sys.argv[1])
    editor = page.locator("textarea.rc-json:not(.rc-wire)")
    expect(editor).to_be_visible()
    expect(page.get_by_text("max_tokens", exact=False).first).to_be_visible()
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
    output = Path(os.environ.get("OPENCODE_GUI_FIXTURE_OUTPUT", Path(os.environ.get("LOCALAPPDATA", ".")) / "Temp" / "opencode" / "request-controls-gui-fixture"))
    output.mkdir(parents=True, exist_ok=True)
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
    expect(editor).to_have_value(re.compile("Question child"))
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
    print(f"PASS: isolated GUI setup, native options, restore error/draft, paginated revert, child routing, locale, settings reopen, mobile width. Screenshots: {output}")
    browser.close()

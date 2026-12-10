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


def expand_field(root, path):
    encoded = json.dumps(path, ensure_ascii=False, separators=(",", ":"))
    root.locator(f"[data-field-path='{encoded}'] > .rc-field-toolbar").get_by_role("button", name="展开字段", exact=True).click()


def expect_simple_editor(root):
    expect(root.get_by_role("checkbox", name="简洁模式", exact=True)).to_be_checked()
    expect(root.locator(".rc-document-editor")).to_have_class(re.compile(r"\brc-simple-editor\b"))
    expect(root.locator("select.rc-field-type")).to_have_count(0)
    expect(root.locator("input.rc-field-key")).to_have_count(0)
    for selector in (".rc-editor-tabs", ".rc-editor-sticky", ".rc-document-item"):
        elements = root.locator(selector)
        if selector != ".rc-document-item":
            assert elements.count() > 0, selector
        assert elements.evaluate_all("els => els.every(el => getComputedStyle(el).borderBottomWidth === '0px')"), selector
    assert not {"type", "id", "role", "key", "providerMetadata", "providerExecuted", "resultType"}.intersection(root.locator(".rc-field-name").all_text_contents())
    assert root.locator(".rc-nested-fields").evaluate_all("""elements => elements.every(el => {
      const style = getComputedStyle(el);
      return style.borderInlineStartWidth === '0px' && style.paddingInlineStart === '0px';
    })""")


def full_raw_editor(root):
    group = root.locator(".rc-foldable-raw")
    expect(group).to_be_visible()
    if group.get_attribute("data-preview") == "true":
        group.get_by_role("button", name="编辑完整文本", exact=True).click()
    return group.locator("textarea")


def expect_centered(page, dialog):
    expect(dialog).to_be_visible()
    box, viewport = dialog.bounding_box(), page.viewport_size
    assert box is not None and viewport is not None
    assert abs(box["x"] + box["width"] / 2 - viewport["width"] / 2) < 2, box
    assert abs(box["y"] + box["height"] / 2 - viewport["height"] / 2) < 2, box
    assert box["x"] >= 0 and box["y"] >= 0
    assert box["y"] >= 50, "Dialog must clear the desktop title-bar drag area"
    assert box["x"] + box["width"] <= viewport["width"]
    assert box["y"] + box["height"] <= viewport["height"]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert dialog.locator(".rc-dialog-scroll").evaluate("el => el.scrollWidth <= el.clientWidth")


def check_keyboard_editing(browser, url):
    context = browser.new_context(viewport={"width": 900, "height": 1100})
    # Install document/window bubble listeners before the app's delegated
    # handlers. Observe shortcuts without cancelling native text editing.
    context.add_init_script("""
      window.fixtureHostKeys = [];
      for (const [host, target] of [['document', document], ['window', window]]) {
        for (const type of ['keydown', 'keyup']) {
          target.addEventListener(type, event => {
            if (['Backspace', 'Delete'].includes(event.key)) {
              window.fixtureHostKeys.push({host, type, key: event.key});
            }
          });
        }
      }
    """)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url)
    panel = page.locator("#fixture-panel")
    expect(panel.get_by_role("textbox", name="系统指令 1", exact=True)).to_have_value("System main")
    expect_simple_editor(panel)

    # Prove the spies are live outside the editor, then isolate editing events.
    page.get_by_role("button", name="Route main / child", exact=True).focus()
    for key in ("Backspace", "Delete"):
        page.keyboard.press(key)
    assert page.evaluate("window.fixtureHostKeys") == [
        {"host": host, "type": event, "key": key}
        for key in ("Backspace", "Delete") for event in ("keydown", "keyup") for host in ("document", "window")
    ]
    page.evaluate("window.fixtureHostKeys.length = 0")

    def expect_edit(field, element, value, searching=False):
        expect(field).to_have_value(value)
        expect(field).to_be_focused()
        assert element.evaluate("el => el.isConnected && el === document.activeElement"), "Editing remounted or blurred the field"
        if searching:
            expect(panel.get_by_text("正在搜索…", exact=True)).to_have_count(0)
            expect(field).to_have_value(value)
            expect(field).to_be_focused()
            assert element.evaluate("el => el.isConnected && el === document.activeElement"), "Search remounted or blurred the active field"
        assert page.evaluate("window.fixtureHostKeys") == []

    def edit_with_keys(field, value, searching=False):
        expect(field).to_have_value(value)
        field.click()
        element = field.element_handle()
        page.keyboard.press("Control+End")
        page.keyboard.type("XYZ")
        expect_edit(field, element, value + "XYZ", searching)
        page.keyboard.press("Backspace")
        expect_edit(field, element, value + "XY", searching)
        page.keyboard.press("ArrowLeft")
        page.keyboard.press("Delete")
        expect_edit(field, element, value + "X", searching)
        page.keyboard.type("ab")
        expect_edit(field, element, value + "Xab", searching)
        return element

    # Real keyboard input must remove exactly one character, not trigger a
    # host shortcut, in both the compact textarea and a short scalar input.
    edit_with_keys(panel.get_by_role("textbox", name="系统指令 1", exact=True), "System main")
    panel.get_by_role("tab", name="工具定义", exact=True).click()
    scalar = panel.get_by_role("textbox", name="description", exact=True)
    expect(scalar).to_have_js_property("tagName", "INPUT")
    edit_with_keys(scalar, "Check")
    panel.get_by_role("tab", name="System", exact=True).click()
    panel.get_by_role("checkbox", name="简洁模式", exact=True).uncheck()
    detailed = panel.get_by_role("textbox", name="text", exact=True)
    expect(detailed).to_have_js_property("tagName", "TEXTAREA")
    edit_with_keys(detailed, "System mainXab")

    # Selects also sit inside the editor's shortcut-isolation boundary.
    value_type = panel.get_by_role("combobox", name="text 值类型", exact=True)
    value_type.focus()
    for key in ("Backspace", "Delete"):
        page.keyboard.press(key)
    expect(value_type).to_have_value("string")
    assert page.evaluate("window.fixtureHostKeys") == []

    panel.get_by_role("checkbox", name="简洁模式", exact=True).check()
    panel.get_by_role("tab", name="历史消息", exact=True).click()
    history = panel.get_by_role("tabpanel", name="历史消息", exact=True)
    search = panel.get_by_role("searchbox", name="搜索当前标签的全部内容（含其他页）", exact=True)
    search.fill("Question main")
    expect(panel.get_by_text("正在搜索…", exact=True)).to_have_count(0)
    expect(history.locator(":scope > .rc-document-item")).to_have_count(1)
    result = history.get_by_role("textbox", name="#1", exact=True)
    element = edit_with_keys(result, "Question main", searching=True)
    # Remove the entire query, not just a suffix: the active result must stay
    # mounted after the asynchronous search settles and accept more typing.
    for key, replacement in (("Backspace", "replacement text"), ("Delete", "second replacement")):
        page.keyboard.press("Control+A")
        page.keyboard.press(key)
        expect_edit(result, element, "", searching=True)
        expect(history.locator(":scope > .rc-document-item")).to_have_count(1)
        page.keyboard.type(replacement)
        expect_edit(result, element, replacement, searching=True)
    expect(search).to_have_value("Question main")
    expect(panel.get_by_text("没有匹配的条目", exact=True)).to_have_count(0)
    # A genuinely new query still replaces the retained result set.
    search.fill("absent-keyboard-search-term")
    expect(panel.get_by_text("没有匹配的条目", exact=True)).to_be_visible()
    expect(history.locator(":scope > .rc-document-item")).to_have_count(0)
    search.fill("")
    expect(result).to_have_value("second replacement")
    assert not errors, errors
    print("PASS: native Backspace/Delete in simple text, short scalar, detailed text and search results; active result survives query removal and repeated typing; host keydown/keyup isolation")
    context.close()


def check_invalid_save(browser, url):
    context = browser.new_context(viewport={"width": 900, "height": 1100})
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url)
    panel = page.locator("#fixture-panel")
    expect(panel.get_by_role("textbox", name="系统指令 1", exact=True)).to_have_value("System main")
    panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    raw = full_raw_editor(panel)
    document = json.loads(raw.input_value())
    document["messages"].append({"role": "assistant", "content": [{"type": "tool-call", "toolCallId": "invalid-save-call", "input": {}}]})
    invalid = json.dumps(document, ensure_ascii=False, indent=2)
    raw.fill(invalid)
    before = page.evaluate("fixture.calls.length")
    save = panel.get_by_role("button", name="保存并撤回后续消息", exact=True)
    save.click()
    expect(panel.get_by_role("alert")).to_contain_text("Invalid tool name")
    expect(save).to_be_enabled()
    expect(raw).to_have_value(invalid)
    assert page.evaluate("fixture.calls.slice(%d)" % before) == [
        {"method": "validate", "input": {"sessionID": "main", "captureID": "capture-main"}},
    ], "Invalid drafts must not pause, restore, stage, commit or save"

    document["messages"][-1]["content"][0]["name"] = "check"
    raw.fill(json.dumps(document, ensure_ascii=False, indent=2))
    panel.get_by_role("checkbox", name="同时将文件恢复到所选请求完成时的状态", exact=True).uncheck()
    before = page.evaluate("fixture.calls.length")
    save.click()
    expect(panel.get_by_role("status")).to_contain_text("请求已保存")
    expect(panel.get_by_role("alert")).to_have_count(0)
    calls = page.evaluate("fixture.calls.slice(%d)" % before)
    assert [item["method"] for item in calls] == ["validate", "pause", "message.list", "message.list", "stage", "commit", "save"]
    assert calls[4]["input"] == {"sessionID": "main", "messageID": "a-next", "files": False}
    assert calls[-1]["input"] == {"sessionID": "main", "captureID": "capture-main", "document": {"version": 1, **document}}
    assert json.loads(raw.input_value()) == document
    assert not errors, errors
    print("PASS: invalid tool-call save validates before all mutations, preserves the draft, and saves successfully after correction")
    context.close()


def check_simple_mode(browser, url, output):
    page = browser.new_page(viewport={"width": 900, "height": 1100})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url)
    panel = page.locator("#fixture-panel")
    expect(panel.get_by_role("textbox", name="系统指令 1", exact=True)).to_have_value("System main")
    expect_simple_editor(panel)
    panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    raw = full_raw_editor(panel)
    document = json.loads(raw.input_value())
    document["system"][0].update({"id": "system-hidden-id", "key": "system-hidden-key", "providerMetadata": {"fixture": {"cacheControl": "retained"}}})
    document["messages"][0].update({"id": "message-hidden-id", "providerMetadata": {"fixture": {"trace": "message-metadata"}}})
    document["messages"][0]["content"][0].update({"id": "part-hidden-id", "providerExecuted": False, "resultType": "fixture", "providerMetadata": {"fixture": {"trace": "part-metadata", "longHiddenValue": "hidden metadata " * 600 + "METADATA_END"}}})
    document["options"]["layout_probe"] = {"left": "Left scalar", "right": "Right scalar"}
    raw.fill(json.dumps(document, ensure_ascii=False, indent=2))
    panel.get_by_role("tab", name="System", exact=True).click()
    expect_simple_editor(panel)
    panel.get_by_role("textbox", name="系统指令 1", exact=True).fill("Simple system edit")
    document["system"][0]["text"] = "Simple system edit"
    panel.get_by_role("tab", name="历史消息", exact=True).click()
    expect_simple_editor(panel)
    assert panel.locator(".rc-nested-fields").count() > 0
    expect(panel.get_by_text("消息 1 · user", exact=True)).to_be_visible()
    simple_text = panel.get_by_role("textbox", name="#1", exact=True)
    expect(simple_text).to_have_value("Question main")
    simple_text.fill("Simple message edit")
    document["messages"][0]["content"][0]["text"] = "Simple message edit"
    page.screenshot(path=str(output / "simple-editor-desktop.png"), full_page=True)

    # Detailed mode exposes the original envelope without changing hidden fields.
    panel.get_by_role("checkbox", name="简洁模式", exact=True).uncheck()
    assert panel.locator("select.rc-field-type").count() > 0
    expect(panel.get_by_role("textbox", name="id", exact=True)).to_have_value("message-hidden-id")
    expect(panel.get_by_role("textbox", name="text", exact=True)).to_have_count(0)
    expand_field(panel, ["messages", 0, "content", 0])
    detailed_text = panel.get_by_role("textbox", name="text", exact=True)
    expect(detailed_text).to_have_value("Simple message edit")
    detailed_text.fill("Detailed message edit")
    document["messages"][0]["content"][0]["text"] = "Detailed message edit"
    assert {"type", "id", "providerMetadata"}.issubset(set(panel.locator("input.rc-field-key").evaluate_all("els => els.map(el => el.value)")))
    panel.get_by_role("tab", name="请求选项", exact=True).click()
    scalar_grid = panel.locator('[data-field-path=\'["options","layout_probe"]\'] > .rc-object-fields')
    expect(scalar_grid.locator(":scope > .rc-inline-field")).to_have_count(2)
    assert scalar_grid.evaluate("el => getComputedStyle(el).display === 'grid'")
    left, right = scalar_grid.locator(":scope > .rc-inline-field").all()
    left_box, right_box = left.bounding_box(), right.bounding_box()
    assert left_box is not None and right_box is not None
    assert abs(left_box["y"] - right_box["y"]) < 2, (left_box, right_box)
    assert right_box["x"] >= left_box["x"] + left_box["width"], (left_box, right_box)
    panel.get_by_role("tab", name="历史消息", exact=True).click()
    panel.get_by_role("checkbox", name="简洁模式", exact=True).check()
    expect_simple_editor(panel)
    expect(simple_text).to_have_value("Detailed message edit")
    page.set_viewport_size({"width": 390, "height": 844})
    expect_simple_editor(panel)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.screenshot(path=str(output / "simple-editor-mobile.png"), full_page=True)
    panel.get_by_role("tab", name="原始 JSON", exact=True).click()
    raw_group = panel.locator(".rc-foldable-raw")
    expect(raw_group).to_have_attribute("data-preview", "true")
    expect(raw).to_have_attribute("readonly", "")
    assert raw.evaluate("el => el.value.length") == 4096
    assert json.loads(full_raw_editor(panel).input_value()) == document
    raw_group.get_by_role("button", name="收起全文", exact=True).click()
    expect(raw_group).to_have_attribute("data-preview", "true")
    assert raw.evaluate("el => el.value.length") == 4096
    assert json.loads(full_raw_editor(panel).input_value()) == document
    assert not errors, errors
    print("PASS: default simple editor, hidden envelope metadata, flat nested layout on desktop/mobile, detailed two-column scalar fields, detailed/simple edit roundtrip, complete raw JSON retained after preview/expand/collapse")
    page.close()


def check_large_history(browser, url, output):
    page = browser.new_page(viewport={"width": 1100, "height": 1000})
    page.set_default_timeout(10000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(url + "?large=1")
    edit = page.locator('[data-rm-message="old-assistant"] .rc-metric-action').get_by_role("button", name="编辑", exact=True)
    expect(edit).to_be_enabled()
    page.evaluate("window.editStarted = performance.now()")
    edit.click()
    dialog = page.get_by_role("dialog", name="编辑", exact=True)
    expect(dialog.get_by_role("tab", name="历史消息", exact=True)).to_be_visible()
    expect_simple_editor(dialog)
    opened_ms = page.evaluate("performance.now() - window.editStarted")
    assert page.evaluate("fixture.fetches.every(x => x.includeWire === false)")
    history = dialog.get_by_role("tabpanel", name="历史消息", exact=True)
    switched_ms = page.evaluate("""async () => {
      const start = performance.now();
      [...document.querySelectorAll('dialog [role=tab]')].find(x => x.textContent === '历史消息').click();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return performance.now() - start;
    }""")
    expect(history.locator(":scope > .rc-document-item")).to_have_count(12)
    expect(history.locator("textarea.rc-text-value")).to_have_count(2)
    expect_simple_editor(dialog)
    assert dialog.locator(".rc-json-field").count() < 100
    assert switched_ms < 1500, switched_ms
    assert page.evaluate("fixture.largeBytes") > 8_000_000
    first_group = history.locator('[data-field-path=\'["messages",0,"content",0,"text"]\'] .rc-foldable-text')
    first = first_group.get_by_role("textbox", name="#1", exact=True)
    expect(first_group).to_have_attribute("data-preview", "true")
    expect(first).to_have_attribute("readonly", "")
    assert first.evaluate("el => el.value.length") == 4096
    first_group.get_by_role("button", name="编辑完整文本", exact=True).click()
    expect(first_group).to_have_attribute("data-preview", "false")
    expect(first).not_to_have_attribute("readonly", "")
    full_length = len(first.input_value())
    assert full_length > 8192
    typed_ms = first.evaluate("""async el => {
      el.focus(); el.setSelectionRange(0, 0);
      const start = performance.now();
      el.setRangeText('FIRST_EDIT ', 0, 0, 'end'); el.dispatchEvent(new Event('input', {bubbles:true}));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return performance.now() - start;
    }""")
    expect(first).to_be_focused()
    expect(first).to_have_value(re.compile("^FIRST_EDIT Message 1"))
    assert typed_ms < 1000, typed_ms
    # The tabs and all-page search remain usable when the long editor scrolls.
    scroll_body = dialog.locator(".rc-dialog-scroll")
    sticky = dialog.locator(".rc-editor-sticky")
    scrolled = scroll_body.evaluate("""async el => {
      el.scrollTop = Math.min(250, el.scrollHeight - el.clientHeight);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return el.scrollTop;
    }""")
    assert scrolled > 0, scrolled
    sticky_box, scroll_box = sticky.bounding_box(), scroll_body.bounding_box()
    assert sticky_box is not None and scroll_box is not None
    assert sticky.evaluate("el => getComputedStyle(el).position") == "sticky"
    assert abs(sticky_box["y"] - scroll_box["y"]) < 2, (sticky_box, scroll_box)
    expect(sticky.get_by_role("tab", name="历史消息", exact=True)).to_be_visible()
    search = sticky.get_by_role("searchbox", name="搜索当前标签的全部内容（含其他页）", exact=True)
    expect(search).to_be_visible()
    search.fill("Message 600")
    expect(history.locator(":scope > .rc-document-item")).to_have_count(1)
    expect(history.locator('[data-field-path=\'["messages",599,"content",0,"text"]\'] textarea')).to_have_value(re.compile("^Message 600"))
    expect(history.get_by_role("spinbutton", name="条目页码", exact=True)).to_have_count(0)
    search.fill("")
    expect(history.locator(":scope > .rc-document-item")).to_have_count(12)
    expect(first).to_have_value(re.compile("^FIRST_EDIT Message 1"))
    page_number = history.get_by_role("spinbutton", name="条目页码", exact=True).first
    page_number.fill("50")
    page_number.press("Enter")
    expand_field(history, ["messages", 599])
    last = history.locator('[data-field-path=\'["messages",599,"content",0,"text"]\'] textarea')
    expect(last).to_have_value(re.compile("^Message 600"))
    history.locator('[data-field-path=\'["messages",599,"content",0,"text"]\']').get_by_role("button", name="编辑完整文本", exact=True).click()
    expect(last).not_to_have_attribute("readonly", "")
    last.fill("LAST_EDIT")
    # Editing later pages must not remount or discard earlier drafts.
    page_number.fill("1")
    page_number.press("Enter")
    expect(first).to_have_value(re.compile("^FIRST_EDIT Message 1"))
    dialog.get_by_role("checkbox", name="同时将文件恢复到所选请求完成时的状态", exact=True).uncheck()
    dialog.get_by_role("button", name="保存并撤回后续消息", exact=True).click()
    expect(dialog.get_by_role("status")).to_contain_text("请求已保存")
    saved = page.evaluate("""() => {
      const doc = fixture.calls.find(x => x.method === 'save').input.document;
      return {count:doc.messages.length, first:doc.messages[0].content[0].text.slice(0, 20), firstLength:Array.from(doc.messages[0].content[0].text).length, last:doc.messages.at(-1).content[0].text, tools:Object.keys(doc.tools).length};
    }""")
    assert saved == {"count": 600, "first": "FIRST_EDIT Message 1", "firstLength": full_length + len("FIRST_EDIT "), "last": "LAST_EDIT", "tools": 160}, saved
    # Drawing must settle while idle instead of continuously rescanning long text.
    idle_draws = page.evaluate("""async () => {
      await new Promise(resolve => setTimeout(resolve, 250));
      const original = CanvasRenderingContext2D.prototype.fillText;
      let draws = 0;
      CanvasRenderingContext2D.prototype.fillText = function(...args) { draws++; return original.apply(this,args); };
      await new Promise(resolve => setTimeout(resolve, 250));
      CanvasRenderingContext2D.prototype.fillText = original;
      return draws;
    }""")
    assert idle_draws == 0, idle_draws
    tab_timings = page.evaluate("""async () => {
      const timings = {};
      for (const name of ['System', '工具定义', '请求选项', '原始 JSON', '历史消息']) {
        const start = performance.now();
        [...document.querySelectorAll('dialog [role=tab]')].find(x => x.textContent === name).click();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        timings[name] = Math.round(performance.now() - start);
      }
      return timings;
    }""")
    assert max(tab_timings.values()) < 1500, tab_timings
    page.screenshot(path=str(output / "large-history-paginated.png"), full_page=True)
    assert not errors, errors
    print(f"PERF: 600 messages / {page.evaluate('fixture.largeBytes')} JSON chars; edit open {opened_ms:.0f} ms; history tab {switched_ms:.0f} ms; typing {typed_ms:.0f} ms; 12 mounted messages; sticky tabs/search finds message 600; all 600 saved; idle canvas draws {idle_draws}; all tabs: {tab_timings}")
    page.close()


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
    expect_simple_editor(main_panel)
    main_panel.get_by_role("checkbox", name="简洁模式", exact=True).uncheck()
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
    expand_field(main_panel, ["messages", 0, "content", 0])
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
    expect_simple_editor(dialog)
    dialog.get_by_role("checkbox", name="简洁模式", exact=True).uncheck()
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
    raw_group = dialog.locator(".rc-foldable-raw")
    raw_text = raw_group.locator("textarea")
    assert raw_text.evaluate("el => el.getBoundingClientRect().height") <= 300
    expect(raw_group).to_have_attribute("data-expanded", "false")
    raw_group.get_by_role("button", name="展开全文", exact=True).click()
    expect(raw_group).to_have_attribute("data-expanded", "true")
    page.wait_for_function("document.querySelector('dialog .rc-foldable-raw textarea').getBoundingClientRect().height > 300")
    assert raw_text.evaluate("el => el.getBoundingClientRect().height") > 300
    raw_group.get_by_role("button", name="收起全文", exact=True).click()
    expect(raw_group).to_have_attribute("data-expanded", "false")
    page.wait_for_function("document.querySelector('dialog .rc-foldable-raw textarea').getBoundingClientRect().height <= 300")
    assert json.loads(raw_text.input_value()) == temporary
    dialog.get_by_role("tab", name="历史消息", exact=True).click()
    expect(dialog.get_by_role("tabpanel", name="历史消息", exact=True).locator(":scope > .rc-document-item")).to_have_count(3)
    for index in range(3):
        expand_field(dialog, ["messages", index, "content", 0])
    expect_editor_icons(dialog)
    expect(dialog.get_by_role("textbox", name="type", exact=True).first).to_have_js_property("tagName", "INPUT")
    expect(dialog.get_by_role("textbox", name="text", exact=True).first).to_have_js_property("tagName", "TEXTAREA")
    text_group = dialog.locator(".rc-foldable-text:not(.rc-foldable-raw)").first
    body_text = text_group.locator("textarea")
    expect(text_group).to_have_attribute("data-expanded", "false")
    assert body_text.evaluate("el => el.scrollHeight > el.clientHeight && el.getBoundingClientRect().height <= 160")
    original_text = body_text.input_value()
    text_group.get_by_role("button", name="展开全文", exact=True).click()
    expect(text_group).to_have_attribute("data-expanded", "true")
    page.wait_for_function("document.querySelector('dialog .rc-text-value').getBoundingClientRect().height > 160")
    assert body_text.evaluate("el => el.getBoundingClientRect().height > 160 && el.scrollHeight <= el.clientHeight + 1")
    text_group.get_by_role("button", name="收起全文", exact=True).click()
    expect(text_group).to_have_attribute("data-expanded", "false")
    page.wait_for_function("document.querySelector('dialog .rc-text-value').getBoundingClientRect().height <= 160")
    expect(body_text).to_have_value(original_text)
    body_text.focus()
    body_text.press("Control+End")
    body_text.press_sequentially(" — retained")
    expect(body_text).to_have_value(original_text + " — retained")
    expect(body_text).to_be_focused()
    assert body_text.evaluate("el => el.scrollTop > 0 && el.getBoundingClientRect().height <= 160")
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
    assert [item["method"] for item in direct_calls] == ["validate", "pause", "message.list", "message.list", "restoreFiles"]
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
    assert [item["method"] for item in reconstruction_calls] == ["reconstruct", "message.list", "reconstruct"]
    assert reconstruction_calls[0]["input"] == {"sessionID": "main", "assistantMessageID": "uncaptured"}
    assert reconstruction_calls[1]["input"] == {"sessionID": "main", "limit": 100, "order": "asc"}
    reconstruction = reconstruction_calls[2]["input"]
    assert reconstruction["sessionID"] == "main"
    assert reconstruction["assistantMessageID"] == "uncaptured"
    assert [message["id"] for message in reconstruction["history"]] == [
        "history-user", "uncaptured",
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
    expect_simple_editor(dialog)
    dialog.get_by_role("checkbox", name="简洁模式", exact=True).uncheck()
    dialog.get_by_role("tab", name="历史消息", exact=True).click()
    expand_field(dialog, ["messages", 0, "content", 0])
    history_text = dialog.get_by_role("textbox", name="text", exact=True)
    expect(history_text).to_have_value("Question history main")
    history_text.fill('Edited history "quoted"\nsecond line \\ path')
    history_rate = dialog.locator('[data-field-path=\'["messages",0,"content",0,"text"]\'] > .rc-field-toolbar .rc-cache-estimate')
    expect(history_rate).to_have_text("—")
    expect(history_rate).to_have_attribute("aria-label", "此请求由聊天记录重建，当时的系统指令、工具定义等未被记录，因此无法估算缓存前缀比例。")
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
    assert [item["method"] for item in history_save_calls] == ["validate", "pause", "message.list", "message.list", "stage", "commit", "save"]
    assert history_save_calls[0]["input"] == {"sessionID": "main", "captureID": "uncaptured"}
    assert history_save_calls[4]["input"] == {"sessionID": "main", "messageID": "uncaptured-next", "files": False}
    assert history_save_calls[5]["input"] == {"sessionID": "main"}
    assert history_save_calls[6]["input"] == {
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
    assert [item["method"] for item in history_save_calls] == ["validate", "pause", "message.list", "message.list", "stage", "commit", "save"]
    assert history_save_calls[0]["input"] == {"sessionID": "main", "captureID": "uncaptured"}
    assert history_save_calls[-1]["input"] == {
        "sessionID": "main", "captureID": "uncaptured", "document": history_document, "inherit": ["options"],
    }
    assert len(page.evaluate("fixture.calls.filter(x => x.method === 'reconstruct')")) == 2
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
    retry_mode = page.get_by_role("combobox", name="Retry strategy", exact=True)
    expect(retry_mode).to_have_value("default")
    retry_mode.select_option("fixed")
    page.get_by_label("Base interval (milliseconds)", exact=True).fill("-1")
    page.get_by_role("button", name="Save settings", exact=True).click()
    expect(page.get_by_role("alert")).to_contain_text("Interval must be a whole number")
    retry_mode.select_option("immediate")
    expect(page.get_by_label("Base interval (milliseconds)", exact=True)).to_have_count(0)
    expect(page.get_by_label("Total request attempts (blank = unlimited)", exact=True)).to_have_value("")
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
    expect(page.get_by_role("combobox", name="Retry strategy", exact=True)).to_have_value("immediate")
    expect(page.get_by_label("Total request attempts (blank = unlimited)", exact=True)).to_have_value("")
    assert page.evaluate("window.fixture.calls.filter(call => call.method === 'configure').at(-1).input.nativeRetry") == {"mode": "immediate"}
    page.get_by_role("combobox", name="Retry strategy", exact=True).select_option("disabled")
    page.get_by_role("button", name="Save settings", exact=True).click()
    expect(page.get_by_role("status")).to_contain_text("Settings saved to the server.")
    assert page.evaluate("window.fixture.calls.filter(call => call.method === 'configure').at(-1).input.nativeRetry") == {"mode": "disabled"}
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.screenshot(path=str(output / "saved-settings-mobile.png"), full_page=True)
    assert not errors, errors
    print(f"PASS: structured tabs, escaped text/typing focus, native action icons, scalar inputs/body textareas, default bounded text folding/expansion without content loss, percentage-only cache estimates, centered desktop/mobile dialogs, scroll overview click/drag, per-request edit dialogs, direct revert/fork, uncaptured native icons/history rewind/fork, lazy history reconstruction/edit/save, inherited sections and explicit empty tools, unknown historical cache, metrics toggle and no overlap, native options, restore error/draft, paginated revert, child routing, locale, settings reopen, mobile width. Screenshots: {output}")
    check_keyboard_editing(browser, sys.argv[1])
    check_invalid_save(browser, sys.argv[1])
    check_simple_mode(browser, sys.argv[1], output)
    check_large_history(browser, sys.argv[1], output)
    browser.close()

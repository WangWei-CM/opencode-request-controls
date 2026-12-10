# Validation

The target host is unmodified **OpenCode 2.4.2** on Windows x64. The plugin uses the published 2.4.2 packages and the public plugin and client APIs. No replacement OpenCode executable is part of this repository or release.

## Automated checks

```sh
bun install --frozen-lockfile
bun run check
bun run package
```

The suite exercises context replacement, tool output boundaries, durable storage, file snapshots, native option removal, recovery ordering and accounting, parent report filtering, and GUI action sequencing. A POSIX-specific symlink test is skipped on Windows.

For v0.1.0, the Windows run on 2026-12-08 completed with **87 passed, 1 skipped, 0 failed**, followed by a successful TypeScript check and production build. The standalone release-folder server run passed all **14 end-to-end checks**.

The v0.1.1 editor update passed **112 tests, 1 skipped, 0 failed**, TypeScript checking, and the production build. Its 25 cache-estimate cases cover ordered prefixes, Unicode weighting, field paths, insertions/deletions, and the special handling of provider options.

The v0.1.2 suite passed **133 tests, 1 skipped, 0 failed**, TypeScript checking, and a production build on 2026-12-08. It adds historical-message reconstruction (including tool results, attachments, and compaction boundaries), native history-only rewind, inherited configuration, and explicit removal of inherited defaults. Historical drafts carry `provenance: "history"` and have no wire evidence or file snapshot.

## Installed server integration

`scripts/host-smoke.mjs` starts the stock executable with isolated configuration, database, cache, state, home and workspace directories. A loopback OpenAI-compatible fixture supplies deterministic responses. No actual provider account or credential is used.

The plugin directory can be selected with `OPENCODE_TEST_PLUGIN`; validation uses a copy of the release folder outside this repository so that the development `node_modules` cannot satisfy missing dependencies. The executable can be selected with `OPENCODE_TEST_BIN`.

The script checks actual plugin activation and RPC, recorded request bodies, post-output context, file restoration, native history truncation, pause and resume, persistent deletion of context fields and provider defaults, forked baseline continuity, compaction and subsequent new inputs, native retry grouping, recovery prompts as real user messages, and suppression of recovered child failures in parent requests.

With `OPENCODE_TEST_METRICS` pointing to the installed request-metrics source directory, the same suite loads both plugins. On 2026-12-08 all 14 checks also passed with request-metrics enabled. Request controls does not bypass that plugin's cache guard: resumed model requests still follow its admission and cooldown rules.

The v0.1.2 stock-host run passed all **17 checks** with both plugins loaded. The extra cases reconstruct an unrecorded native fork, rewind its history without changing files, and resume an edited historical message while retaining current system instructions, executable tools, and provider defaults. The test ran on a separate Windows desktop with isolated state and a local model fixture.

## GUI interaction

`bun run test:gui` loads the real GUI plugin setup against an isolated mock host. Python Playwright checks the editor, actual file-restore error display, preserved drafts, conversation-only fallback, paginated history truncation, child-session routing, language switching, settings persistence, and mobile layout. It requires an existing Python Playwright and Chromium installation.

The direct-action run additionally uses request-metrics' real `Annotations` component (`OPENCODE_TEST_METRICS`): exact request matching, inline edit dialogs, direct revert/fork, missing-capture state, enabling/disabling metrics, child routing, and non-overlapping card layout. Action icons are supplied by the host GUI SDK (`pencil-line`, `reset`, and `fork`, `ghost-muted` style).

Historical-request GUI cases verify three enabled icons, native rewind/fork without a file snapshot, lazy reconstruction only on Edit, inherited system/tools/options, explicit overrides including empty tools, saved edits, and unknown cache percentages. No original request is fabricated for an unrecorded call.

The final v0.1.2 GUI run passed those cases plus centered dialog geometry at 900×1100 and 390×844, verified native add/trash/reorder icons, single-line discriminator fields, percentage-only estimates, and content-overview click/drag scrolling with synchronized ARIA values. All GUI checks ran headlessly on the separate test desktop; no foreground Desktop instance was launched.

The subsequent local-only editor update defaults long text fields to 160 px (140 px on narrow screens) and raw JSON to 300 px (240 px on narrow screens), with expand/collapse icons. On 2026-12-08, 133 tests passed (1 skipped), type checking and build passed, and the headless GUI suite verified capped height, expansion and collapse without content loss, retained typing focus and internal scroll position, and the existing overview navigation. This update was installed locally without a new Release.

The local performance fix passed **147 tests, 1 skipped, 0 failed** (672 assertions), TypeScript checking, the production build, the GUI suite, and all **17 stock-host checks** with request-metrics on 2026-12-08. A fixture containing **600 messages, 160 tool definitions, and 8,655,218 JSON characters** opened the editor in 120 ms, switched to history in 125 ms, and applied a text edit in 34 ms on this test machine. These are fixture measurements, not a guarantee for other machines or live storage. Only 12 messages were mounted; edits on the first and last pages were retained when saving all 600 messages. Idle canvas text draws were zero. The checks also covered summary-index migration and maintenance, direct capture lookup, omitted wire validation/transfer for editor loads, lazy read-only evidence, immutable cache-estimate updates, and the existing folding, navigation and history behaviors. Tests ran on a separate Windows desktop; the fix is a local update without a new Release or remote push.

The next local editor revision passed **172 tests, 1 skipped, 0 failed** (797 assertions), type checking, build, and all **17 stock-host checks**. The final GUI run covered default simple mode, hidden-field preservation, editable nested instructions without wrapper indentation, two-column scalar fields in full mode, sticky identifiers/tabs/search, cross-page search and editing, the bounded long-text preview, and a minimum 50 px gap above the dialog. Loading an already captured request uses its direct lookup; uncaptured requests try active server context before a bounded historical fallback. The fallback stops at the chosen assistant, and summary refreshes omit saved baseline documents.

The expanded fixture contains **600 messages, 160 tools, nested instruction metadata, a 900,000-character opaque provider field, and 9,574,363 JSON characters in total**. On the final run the editor opened in **283 ms**, the initial history-tab switch took **68 ms**, and a text edit took **53 ms**. Subsequent tab switches took **20 ms** (System), **44 ms** (tools), **22 ms** (options), **480 ms** (raw JSON), and **40 ms** (history). Idle canvas text draws remained zero; all 600 messages and hidden metadata survived saving. These measurements use the isolated GUI fixture, not the person's Desktop renderer. The revision was installed locally; no Release or remote push was made.

The subsequent local keyboard revision passed **176 tests, 1 skipped, 0 failed** (840 assertions), type checking, build, the GUI suite, and **18 stock-host checks** on 2026-12-08. Real Playwright keyboard events verify that Backspace/Delete remove the expected characters in simple text, short scalar fields, full-mode text and search results. Document/window shortcut listeners receive neither editing keydown nor keyup events; the original input node and focus survive repeated input and deletion of the complete search term. Changing the search query still replaces the results. GUI and stock-host checks also verify that invalid documents are rejected before file restoration or history truncation, leave the draft and stored state intact, and can be corrected and saved.

The same 9,574,363-character fixture opened in **251 ms**, switched to history in **44 ms**, and applied an edit in **41 ms**. Other tab switches ranged from **16 to 527 ms**, with zero idle canvas draws. Horizontal borders under the tabs, sticky controls and document rows are absent. All tests ran on a separate Windows desktop. This revision remains a local update with no remote push or Release.

Structured-editor checks cover tab switching, string escaping, retained typing focus, numeric values, invalid raw JSON retained for correction, and cache estimates increasing with the unchanged prefix. Estimates use scalar content length, not an actual provider tokenizer or measured cache result.

The real stock Desktop dual-plugin run verified borderless host icons, correct per-request edit dialogs, all five tabs, and quote/newline escaping. It also exposed a pagination rejection when `cursor` and `order` were sent together. The corrected helper sends `order` only on the first page; the mock now rejects that combination, and the stock-host suite uses this same helper for real message pagination.

Windows snapshot subprocesses use `windowsHide: true`. Use `scripts/windows-isolated.ps1 -ScriptPath <test-script.ps1>` to run tests on a separate Windows desktop without switching the input desktop; its children inherit that desktop. The Desktop test refuses ordinary Windows launches unless the isolated launcher marks the environment. Headless GUI checks create no visible browser window.

The final 2026-12-08 run used a separate Windows desktop for the complete build, 112 tests (1 skipped), headless GUI fixture, and all 14 stock-host checks with both plugins loaded. All passed, including real cursor pagination after the fix. No further visible Desktop run was performed on the user's input desktop.

Mock-host GUI checks and stock-host integration are distinct. Neither establishes compatibility with every provider, transport, operating system, or future OpenCode release. Provider-specific response formats and another plugin's later request hooks can affect behavior.

`scripts/desktop-smoke.mjs` additionally loads byte-identical extracted stock 2.4.2 Desktop bundles under Electron 44.9.1 with a fresh private profile. It verifies the actual settings page, server RPC save/reload, and the host's plugin list. It does not rebuild or replace OpenCode. The script needs locally installed Electron, Playwright, and ASAR tooling; its default paths reflect the validation machine and can be overridden with `OPENCODE_TEST_RESOURCES`, `OPENCODE_TEST_TOOLING`, and `OPENCODE_TEST_ELECTRON`.

The final standalone folder passed this Desktop check on 2026-12-08: settings rendered with empty rules, a changed setting survived server save/reload, and the host listed the GUI extension without plugin errors. The [settings screenshot](docs/stock-settings.png) comes from this isolated stock-host run.

Tested v0.1.0 release bundle hashes (before the direct-action GUI update):

| File | SHA-256 |
| --- | --- |
| `dist/server.js` | `173724e2f9b3261dd5a28310e8c985e77a553ad3888b0bdb21c5eb39e5500041` |
| `dist/rpc.js` | `00a13c8b345770520847e0d96ab08498bd9db8716d5a3641c3fada7fb56b8c34` |
| `dist/gui-experimental.cjs` | `9fe7761890af2e04c86eed8e9ff836492cdeab5d8ea10823f19e0740ee33c9d1` |

## Public API limits

Automatic rollback edits the context supplied to future model requests. It cannot delete native history through the server plugin API. Manual rollback uses the GUI client's public stage/commit API. Subagent recovery filters failed reports before parent model requests; the original host may retain failures in history and logs.

Edited sessions adopt the completed host summary after native compaction, keeping the selected source edit for inspection and Fork. Live model transport testing uses HTTP/SSE; WebSocket rewriting is covered by module tests, not a real provider connection.

## Local retry revision (2026-12-09)

The retry settings add OpenCode default, immediate, fixed, exponential and disabled modes. An optional positive total-attempt limit includes the first request; blank means unlimited. Existing stored settings without `nativeRetry` retain their previous shape and behavior.

The Windows isolated run passed **208 tests, 1 skipped, 0 failed** (1,217 assertions), TypeScript checking, production build, and the GUI Playwright suite. The stock OpenCode **2.4.2** host suite passed **31 checks** with both request-controls and request-metrics loaded. The local fixture verified that immediate retry overrides a 60-second `Retry-After`, fixed and exponential intervals follow their configured delays, disabled mode sends once, and finite limits count the first request.

OpenCode 2.4.2's retry hook does not expose the terminal error after its final hard-capped attempt. To avoid inferring why a host retry stopped, custom retry mode closes each batch before request 11 while the hook still explicitly approves that same failure. It then continues the captured pre-output request through the public synthetic API. The integration fixture failed requests 1–11 and succeeded on request 12 across two executions; it confirmed the model received the same user input on each attempt, no retry prompt was added, and an earlier successful capture remained available. A second fixture stopped exactly at its cumulative finite limit of 15 requests across executions.

Automatic replay is refused once an assistant has emitted text, reasoning, or any tool content, because repeating such a request could duplicate output or tool effects. Tests also cover authentication/400 terminal errors, pause and active-request Stop, settings changes during recovery, cancellation of a pending pause/resume, and concurrent failures in two sessions while one replay is blocked. A public event for Stop while execution is idle in retry backoff is unavailable; Pause cancels the backoff, while Stop interrupts an active request.

All GUI and host checks ran on a separate Windows desktop with isolated state and a local model fixture. The revision is intended for local installation only; no Release or remote push was made.

The compaction follow-up in the same local revision passed the same **208 tests, 1 skipped**, type check, build, GUI suite, and 31 stock-host checks. The compaction integration assertion now verifies that a fresh request uses the host-generated summary after native compaction. The selected original edit remains available for inspection and Fork while subsequent requests use the compacted cursor. The affected session had a 1,175,236-character baseline cursor (107 messages), three completed compactions, and a latest compaction interrupted; automatic compaction was enabled with a 12,000-token buffer. The loop came from restoring the whole cursor after each summary, not from an unusually small configured buffer.

## Local media restoration fix (2026-12-10)

An installed bundle owns a different `Media.Asset` class from the stock host. Restoring an edited image message with the plugin's JSON codec produced a plugin-owned asset, which the host rejected during request normalization with `Media strings must be base64, a data URL or an http(s) URL; read files with Media.file`. The attachment data was intact. Media restoration now uses a live host asset constructor, or the public message JSON codec retained by a native message class. The bridge is cached before editing so a later text-only hook can still restore media after metadata spreads.

The fix passed **210 tests, 1 skipped, 0 failed** (1,238 assertions), TypeScript checking and the production build. A regression test bundles the context module separately, reproduces the original error without the fix, and verifies bytes, base64, URLs, provider references, image info, filenames, cache hints and metadata across the class boundary. It covers both native image messages with desktop metadata and a text-only native window.

The standalone release folder passed the 31 existing stock-host checks plus three media scenarios with request-metrics loaded: save an edited image context and send a new prompt; fork that edit and resume; reconstruct a historical image context and continue. All three compare the complete image data URL received by the loopback provider and verify stored provenance is absent from the model request. The run issued 81 local fixture requests on an isolated Windows desktop with private configuration and database; no paid model or live session was used.

The second local follow-up fixes a separate compaction race. A context hook now consumes only message IDs covered by its raw host window, so a stale hook cannot advance the cursor over concurrent input; completed native checkpoints are adopted before the saved edit is reapplied, including repair of cursors written by the earlier race. The original selected edit remains available for inspection and Fork. An offline replay of the affected session used no provider: its effective request context changed from 55 messages, 3 images and 1,074,503 serialized document characters to the checkpoint summary and subsequent 4 messages, 0 old images and 208,431 serialized document characters. The saved edit was unchanged and applying it twice produced the same result. Serialized character counts are not token counts.

On 2026-12-09, the second follow-up passed **223 tests, 1 skipped, 0 failed**, server TypeScript checking and a production server build. The isolated stock OpenCode **2.4.2** run passed **35 checks** with request-metrics loaded, including the four image edit/fork/compaction/history scenarios; the loopback fixture received 86 requests. No live provider or session was used. `test/media-boundary.test.ts` intentionally records one unsupported cold-start case as an expected failure: if a fresh plugin bundle receives only metadata-spread plain text messages, with no live host `Media.Asset` instance or retained host message codec, 2.4.2 exposes no public decoder to reconstruct edited media. The plugin-local asset is rejected across the class boundary. This case remains unresolved; the passing integrated scenarios verify the host bridge paths, not every possible server-restart timing.

## v0.1.3 release validation (2026-12-10)

The release source excludes the unfinished System persistence GUI, which has no corresponding server API. Existing simple editing, cross-page search, keyboard behavior and retry settings are included. The original development workspace and disabled local plugin installation were left unchanged.

Using Bun **1.4.4**, `bun install --frozen-lockfile` succeeded with the repository's v2 lockfile. `bun run check` passed full TypeScript checking, **223 tests, 1 skipped, 0 failed** (1,348 assertions), and the production server and GUI builds. The headless GUI suite passed with request-metrics loaded on an isolated Windows desktop, including editing keys, validation before history changes, search, hidden-field retention and desktop/mobile layouts. Its 600-message, 9,574,363-character fixture opened in 156 ms, switched to history in 28 ms and applied an edit in 33 ms; 12 messages were mounted and idle canvas draws remained zero. The documented cold-start expected failure above remains unresolved and is included in the test runner's passing count.

The plugin extracted from the v0.1.3 ZIP passed all **35 stock-host checks** with request-metrics loaded and 86 loopback fixture requests. It had no development `node_modules` directory. The integration used isolated configuration, storage and a separate Windows desktop; it did not restart the user's computer or OpenCode instance. The archive includes the release notes and validation document, and ships with `SHA256SUMS`.

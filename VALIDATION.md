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

An edited baseline retains its full effective context across native compaction. This prevents deleted content from reappearing, but core compaction does not shorten that baseline. Live model transport testing uses HTTP/SSE; WebSocket rewriting is covered by module tests, not a real provider connection.

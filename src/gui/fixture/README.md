# Isolated GUI smoke fixture

Run `node src/gui/fixture/smoke.mjs` from the package directory. This requires an
existing Python installation with Playwright and Chromium; it does not install
dependencies or change the package manifest. `PYTHON` can select the interpreter.
`OPENCODE_GUI_FIXTURE_OUTPUT` can select the screenshot directory (by default,
`%LOCALAPPDATA%/Temp/opencode/request-controls-gui-fixture`).

For interactive inspection, start the fixture without Playwright:

```powershell
bun x vite --config src/gui/fixture/vite.config.ts --host 127.0.0.1 --port 41980 --strictPort
```

Open **http://127.0.0.1:41980/**. The automated runner chooses a free port and
prints its URL instead; it shuts down that server after the smoke test.

The runner starts a loopback Vite server on a free port, runs Playwright, then
closes the server. It imports the real `src/gui.tsx` definition and calls its
public `setup`. The fixture-only adapter re-exports the installed public GUI SDK
and supplies a mock `usePlugin` context; all other SDK exports, including the
Solid lifetime helpers, are real. RPC and canonical-message pages are in-memory
fixtures. No real OpenCode app, account, server, or workspace is contacted.

Set `OPENCODE_TEST_METRICS` to an existing request-metrics source directory to
exercise that plugin's real annotation component and layout logic. Otherwise a
minimal metrics DOM fixture is used.

Coverage: per-request edit dialogs, direct revert/fork without opening a panel,
uncaptured history, metrics enable/disable, request matching and spacing,
native option editing, actual restoration-error display and retained
draft, conversation-only retry at the next paginated message, routed child
session, locale changes, rule persistence/reopen, read-only evidence and mobile
width. Screenshots are visual evidence, not pixel-diff baselines. This does not
replace smoke testing inside the production desktop host.

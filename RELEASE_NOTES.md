# v0.1.3

Make long requests easier to edit, with a simpler default view and less work when opening or switching tabs.

- Enable simple mode by default: edit meaningful text, instructions, tool arguments and results without type selectors, IDs, opaque provider metadata or wrapper indentation. Switching views preserves hidden fields.
- Keep the message identifier, tabs and search above the scrolling content. Search across all pages of the selected tab, with cancellable background work.
- Limit long text by default; very large fields render a short preview until explicitly opened for full editing. Paginate large collections and expand deep fields on demand.
- Reuse cached prefix estimates across immutable edits. Load request summaries without full saved baselines, and fetch wire evidence only when opened.
- Load captured requests directly; for older uncaptured requests, try the active server context before reading history only as far as the selected step.
- Use two columns for short fields in the full view, group save/revert/fork actions, remove redundant explanatory text and horizontal divider lines, and leave space above the dialog for the window title bar.
- Preserve keyboard focus while editing search results and keep text-editing keys inside the editor.
- Validate edited documents before restoring files or removing later conversation history.
- Resume a paused edited conversation when the user submits a new prompt, without adding a synthetic wake or dispatching twice.
- Add model retry strategies: OpenCode default, immediate, fixed, exponential and disabled. Blank total-attempt limit means unlimited; custom policies continue the same failed request across the host's native execution cap through public APIs.
- Preserve edits, prior outputs and inherited configuration during same-request retries; only replay failures with no text, reasoning or tool output. Pause and fresh manual input cancel the retry chain; Stop interrupts an active request. Keyword recovery rules remain separately configurable.
- Run custom retries in batches of ten requests, ending each batch while the host still approves retry, then continue with a new execution and a cumulative attempt limit.
- Adopt completed host compaction summaries in edited sessions while retaining the selected original edit for inspection and Fork, preventing the full baseline from expanding after every compaction.
- Restore media with the host's public asset constructor or message codec when a native host media bridge is available, preserving attachment bytes, filenames and metadata across the installed plugin's separate AI bundle. A cold text-only hook containing only metadata-spread plain objects still has no public 2.4.2 media decoder; see `VALIDATION.md`.

The release passes full TypeScript checking, 223 tests (1 skipped), the production server and GUI build, and the GUI interaction suite. GUI and stock-host validation are recorded in `VALIDATION.md`; the 600-message fixture covers cross-page edits, hidden-field preservation and tab switching. Timings are fixture measurements, not a guarantee for every live session.

Known limitation: after a cold plugin start, restoring saved images can still fail if the current host window contains only metadata-spread plain text messages and no host media bridge has been captured. The regression suite records this as an expected failure. Existing history, images and selected edits are preserved. See `VALIDATION.md` for the tested paths and public API limits.

Download `opencode-request-controls-0.1.3.zip` and extract it to your configured plugin directory. The archive includes runtime bundles and requires no dependency installation. This release does not change your local plugin enablement setting.

# v0.1.2

Enable controls for requests created before plugin installation.

- Show edit, revert and fork icons for historical requests instead of a disabled “Not captured” label.
- Rewind or fork native conversation history without requiring a plugin snapshot, keeping files unchanged and the session paused.
- Reconstruct editable messages, assistant outputs and tool results from public history. Label the source clearly and preserve current system/tools/options unless explicitly overridden.
- Mark historical cache estimates as unknown, since the original complete request prefix is unavailable.
- Clear obsolete edited baselines on history-only rewind so later context cannot reappear.
- Center the edit dialog, use a compact single-line layout for short fields and native icon buttons for add/delete/reorder actions, and simplify cache labels to percentages.
- Add a right-side content overview with a viewport marker, click/drag navigation and keyboard scrolling.

# v0.1.1

Add direct per-request controls beside request-metrics statistics in stock OpenCode Desktop 2.4.2.

- Show the host's borderless edit, revert, and fork icons beneath each captured request's statistics.
- Open the selected request in an edit dialog; revert and fork run directly without opening a side panel.
- Use the metrics plugin's message IDs and layout so statistics and actions stay together without a second overlay.
- Show uncaptured history explicitly, retain file-restore error handling, and preserve the metrics cache guard.
- Edit System, messages, tools, and provider options as structured fields in tabs; keep formatted raw JSON as the last tab.
- Show content-based cache-prefix estimates beside fields, with provider-specific limitations stated in the editor.
- Fix stock-server message pagination for direct revert/fork, preserve edit dialogs when statistics rows remount, and hide Windows snapshot subprocess consoles.
- Show session titles and native pause/resume icons in the side panel.

Download `opencode-request-controls-0.1.1.zip` and extract it to your configured plugin directory. No dependency installation is required. The per-request icons integrate with request-metrics; the header and side-panel controls remain available independently.

## v0.1.0

Standalone request controls for stock OpenCode Desktop 2.4.2.

- Inspect settled model requests, tool calls/results, and HTTP/WebSocket request bodies.
- Edit system instructions, messages, existing tool definitions, and native provider options.
- Save an edited baseline, remove later conversation progress, and remain paused until Resume.
- Restore files from independent snapshots, with a visible conversation-only fallback.
- Fork a selected request into a session sharing the same workspace.
- Match ordered error rules against the original error before applying text replacement.
- Continue automatically with a randomly selected real user prompt and an optional attempt limit.
- Keep recovering child-session failure reports out of parent model requests, including checkpoint copies.

Download `opencode-request-controls-0.1.0.zip`, extract it, and add its directory to `plugins` in the global OpenCode configuration. The ZIP includes runtime dependencies; no separate dependency installation is required. See README.md for installation and VALIDATION.md for test coverage and API limits.

Automatic retry rollback changes future model context; stock server plugins cannot delete native history. Internal resume messages and past failures may remain visible in native history/logs. Edited sessions follow the host's compacted summary in subsequent requests; the selected source edit remains available for inspection and Fork. WebSocket behavior has module coverage; live transport validation uses HTTP/SSE.

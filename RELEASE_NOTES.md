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

Automatic retry rollback changes future model context; stock server plugins cannot delete native history. Internal resume messages and past failures may remain visible in native history/logs. Edited baselines retain their full context across compaction, so long sessions may need manual trimming. WebSocket behavior has module coverage; live transport validation uses HTTP/SSE.

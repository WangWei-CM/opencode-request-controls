# v0.1.0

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

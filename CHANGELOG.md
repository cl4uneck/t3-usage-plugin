# Changelog

## [Unreleased]

## [1.0.0]

- Released the stable Custom Frontend for T3 Code 0.1.18, with a default polling interval of 30 seconds.
- Improved HTTP 429 handling with `Retry-After` and added the `--source-build` installer option.
- Added MCP protocol support for `2026-07-28` and `2025-11-25`, `server/discover`, and Codex TOML configuration.
- Passed 281/281 checks, verified the live Windows desktop, and verified CI on Ubuntu, macOS, and Windows.
- Kept the pop-out window disabled by default due to Electron picture-in-picture limitations. Live desktop verification on Linux and macOS remains outstanding.

## [0.9.4]

- Fixed the docked chat header bar overlapping protruding titlebar controls such as **Maximize panel** by measuring interactive descendants of fixed titlebar containers and preserving an 8 px gap.
- Improved Light theme muted-text contrast on tinted surfaces, including inactive segment buttons, badges, and section labels, above WCAG AA 4.5:1 across all screens while preserving native theme tokens.
- Fixed `scripts/register-mcp.mjs --remove --apply` to avoid leaving extra blank lines after repeated TOML apply/remove cycles while keeping unrelated trailing comments intact.

## [0.9.3]

- Fixed the docked header bar overlapping right-side chat header controls such as **Maximize panel**, and reduced header resize-observer work during streaming messages.
- Fixed Light theme detection and contrast in both the docked header bar and the expanded panel, including History chart bars.
- Fixed keyboard focus after clicking **Reset position** in Settings so pressing `Escape` closes the panel cleanly without intercepting `Escape` from unrelated host dialogs.
- Added Codex `config.toml` support to `scripts/register-mcp.mjs`, including quoted table headers, array tables, multiline values, and safe conflict handling.
- Added cross-platform CI verification across Linux, macOS, and Windows alongside automated API/MCP contract and artifact privacy checks.

## [0.9.2]

- Docked the compact usage bar inside the T3 Code chat header with automatic spacing for titlebar controls, draggable header whitespace, and one-click reset from floating mode.
- Fixed History token and cost totals growing when switching between `Day`, `24h`, `7d`, `30d`, and `90d` ranges, and added automatic cleanup of previously duplicated local history entries on load.
- Cleaned up **Accounts** tab spacing, checkbox alignment, right-aligned actions, and duplicate provider/group labels.
- Tightened privacy filtering across all local history store and JSON/CSV export fields while preserving model identifiers.
- Pressing `Escape` to close the panel now returns focus to the active chat composer.
- Updated the T3 Code version mismatch badge to alert on both older and newer T3 Code versions relative to the selected frontend.
- Improved standalone REST test stability.

## [0.9.1]

- Fixed hardcoded `0.3.0` version string in the Custom Frontend overlay, monitor, preview, and MCP server info so update checks compare against the actual packaged release version.
- Added automated `src/version.js` synchronization and verification during release checks.

## [0.9.0]

- Expanded the panel into five tabs: **Overview**, **Accounts**, **History**, **Agents**, and **Report**.
- Added native **Refresh**, login-generation and multi-environment tracking isolation, unified quota freshness and window derivation, and custom display color thresholds.
- Added a local history store with 90-day retention, JSON backup/restore, and CSV export.
- Added a configurable widget grid with layout presets and a unified **Report** tab with manual redacted local diagnostics export.
- Added run-tree aggregation, TPS/TTFT metrics, and improved quota forecasting on **Agents** and **Overview**.
- Added an optional renderer pop-out window (off by default).
- Added an optional local companion daemon (all features off by default) with alert notifications, local IPC, token-protected REST/SSE, a stdio MCP server (with `scripts/register-mcp.mjs` and the read-only agent skill), an anonymized OBS browser source, opt-in LAN pairing, and a Raspberry Pi kiosk module.
- Added community governance files (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`) and repository issue/PR templates and CI checks.

## [0.3.0]

- T3 Usage Monitor now runs as a Custom Frontend in T3 Code. The prebuilt ZIP for this release targets T3 Code 0.1.18. You can switch back at any time with **View → Restore Bundled Frontend**.
- The Windows, macOS and Linux installers detect your T3 Code version, verify the prebuilt ZIP with SHA-256 and print the folder to select in **View → Use Custom Frontend…**.
- If no matching ZIP is available, the installer can build from source when a compatible patch exists. Run the installer again to update the same folder.
- Separate badges tell you when a monitor update is available and when T3 Code is newer than your frontend. Click either badge to copy the update command or open Releases.
- The panel follows your active T3 Code theme, including custom themes.

## [0.2.2]

- Kept the bar and panel below the chat header as it changes size. Pressing `Escape` now closes the monitor without interrupting a response.
- Applied provider visibility settings consistently across **Quotas**, **Usage** and **Providers**.
- Kept account status visible during short reloads and quota warnings visible until the next reading.
- Distinguished missing prices from free usage, corrected provider names and added a timeout for update checks.

## [0.2.1]

- Made the compact bar slimmer and clickable across its full width.
- Set English as the default language and added a language selector in **Settings**.
- Added context token counts, a progress bar and a labeled scale on the usage chart.
- Marked partial cost estimates when some records have no price.

## [0.2.0]

- Added provider icons, remaining quotas, reset times and a context indicator to the compact bar.
- Added controls for provider visibility, bar position, size, opacity and refresh interval.
- Added light and dark themes and support for English, Russian and Chinese.
- Introduced optional update checks and a dismissible badge for new releases.
- Kept available views working when usage history or cached data was unavailable.

## [0.1.0]

- Introduced the compact chat bar and the **Quotas**, **Usage**, **Agents** and **Providers** tabs.
- Added account filters, quota forecasts and indicators for stale readings.
- Included an offline demo with sample data.

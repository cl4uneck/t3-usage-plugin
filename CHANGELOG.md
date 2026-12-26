# Changelog

## [Unreleased]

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

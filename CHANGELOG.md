# Changelog

## [Unreleased]

## [0.2.2]

- The compact bar and expanded panel now follow the bottom edge of the T3 Code header as its height or padding changes. The entire bar and the **Settings** button stay clickable.
- Pressing `Escape` to close the monitor no longer stops an active chat response.
- Hiding a provider now works across **Quotas**, **Usage**, and **Providers**, including when Claude appears under different IDs. You can still show or hide any provider in **Settings**.
- Delegation warnings stay visible after the predicted time your quota runs out, until a fresh reading arrives.
- Account statuses stay visible during brief T3 Code reloads.
- **Usage** shows `Partial` when none of the records have prices and `$0.00` for free usage.
- Update checks now time out and ignore timestamps in the future.
- Cursor, Muse Code, and Grok now appear under their correct names.

## [0.2.1]

- Click anywhere on the compact bar to open the panel, even in the Electron title bar.
- The bar is slimmer by default and sits at the top of chat.
- The panel starts in English. Choose English, Russian or Chinese in **Settings**.
- A progress bar and token counts in the panel footer show how much context you have used.
- The **Usage** chart now labels the Y-axis so you can read token counts.
- **Usage** marks partial API cost estimates with `~$...` for both the total and individual models when some records lack prices.

## [0.2.0]

- The bar at the top of chat now shows provider icons, remaining quotas for `5h`, `7d` or other reported periods, and a context indicator. Hover for reset times. A `+N` count shows how many providers did not fit.
- Use the checkboxes in Settings to hide providers without switching the chat model. Enable drag mode there to move the bar within the top of the window or reset its position.
- Choose S, M or L and adjust opacity. The monitor follows T3 Code’s light or dark theme and supports English, Russian and Chinese. Press Escape or click outside to collapse it.
- Optional GitHub Releases checks cache results for 12 hours. Open the Settings card from the update badge or dismiss it for that version. For GitHub installs, use **Check for updates**. For ZIP installs, import the new archive.
- Set the polling interval in Settings. The monitor handles damaged cache entries and keeps available views working when `t3-internals` or usage history is unavailable.

**Compatibility** — Targets T3 Code Extensions 0.1.16 (API 8). The update card uses `host.settings(Component)` and opens through `host.openSettings()`. API 8 has no native support for a second window.

## [0.1.0]

- Introduced a compact chat bar and four tabs for quotas, token history, available agent data and provider status.

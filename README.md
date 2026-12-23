# T3 Usage Monitor

**v0.2.2** · [Releases](https://github.com/cl4uneck/t3-usage-plugin/releases) · [Changelog](CHANGELOG.md) · [License](LICENSE)

See how much quota you have left and when it resets without leaving your T3 Code chat. Click anywhere on the slimmer bar at the top of chat to compare accounts, check usage forecasts and explore token history.

## Features (v0.2.2)

- See provider icons, quota periods and context usage at a glance. Hover for reset times or expand the bar to see providers behind the `+N` count.
- Switch between used and remaining quota, filter by account and review token usage over 24 hours or 7, 30 or 90 days.
- Track context usage in the panel footer with a progress bar and token counts.
- Read token totals against the labeled Y-axis in **Usage**. Check estimated API costs overall and by model. A `~$...` amount covers only the records with known prices.
- Check provider status and available subagent information. Detail depends on what T3 Code reports.
- Hide providers without changing your chat model. In Settings, adjust the polling interval, size and opacity, or enable drag mode to move the bar. Reset its position at any time.
- The panel follows your theme and opens in English by default. Choose English, Russian or Chinese in the panel’s **Settings**. Press Escape or click outside to collapse the panel.
- Get an optional update badge and dismiss it for a specific version.

Designed for T3 Code Extensions 0.1.16 (API 8). The monitor stays inside T3 Code because API 8 does not support a separate window.

## Screenshots & Offline Demo

Download the [offline demo](artifacts/demo.html) and open it in a browser. It uses sample data and works without T3 Code or an internet connection.

![Compact chat bar with quota and context indicators](docs/screenshots/compact.png)

| Account quotas and forecasts | Provider status |
| --- | --- |
| ![Quotas](docs/screenshots/quotas.png) | ![Providers](docs/screenshots/providers.png) |
| **Token history** | **Sample agent breakdown** |
| ![Usage history](docs/screenshots/history.png) | ![Agents](docs/screenshots/agents.png) |

## Installation

### Option 1 — GitHub (recommended)

1. Open **Settings → Extensions → Browse** in T3 Code.
2. Paste `https://github.com/cl4uneck/t3-usage-plugin`.
3. Review the [permissions](#permissions) and confirm installation.

Use **Check for updates** in T3 Code to update a GitHub installation.

### Option 2 — ZIP archive

1. Download `t3-usage-monitor-vX.Y.Z.zip` and `SHA256SUMS` from the same [release](https://github.com/cl4uneck/t3-usage-plugin/releases).
2. In the download folder, run the command for your platform, replacing the example version as needed. Compare the SHA-256 hash with the entry for that ZIP in `SHA256SUMS`. Stop if they differ.
3. Open **Settings → Extensions → Browse** and import the verified ZIP. Repeat with a newer archive to update.

| Platform | Command |
| --- | --- |
| Windows PowerShell | `Get-FileHash -Algorithm SHA256 .\t3-usage-monitor-v0.2.2.zip` |
| Linux | `sha256sum t3-usage-monitor-v0.2.2.zip` |
| macOS | `shasum -a 256 t3-usage-monitor-v0.2.2.zip` |

### Roll back or disable

Open **Settings → Extensions → Installed** to disable the extension. To roll back, remove the current version there and import a verified ZIP from an earlier release.

## Permissions

- `ui` displays the chat bar, panel and Settings card.
- `agent` reads token usage history reported by T3 Code.
- `t3-internals` reads provider status and account quota information. If this access or usage history is unavailable, the monitor still displays the data it can read.

The extension saves preferences, quota snapshots and update results in local T3 Code storage. The optional read-only GitHub Releases check caches results for 12 hours. The extension sends no personal data, chat content or usage statistics with the request. Disable **Check for updates** in the monitor’s Settings to turn it off.

## Planned Updates

- Compare usage history across more accounts and customize the bar layout.
- Explore agent and subagent usage in more detail as data becomes available.
- Get optional alerts when quotas reset.
- Move the monitor to a separate window when T3 Code supports it.

## License

[Apache-2.0](LICENSE)

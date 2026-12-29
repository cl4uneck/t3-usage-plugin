# T3 Usage Monitor

See provider quotas, reset times and remaining context without leaving your chat.<br>
This Custom Frontend adds a compact panel to T3 Code. The stable v1.0.0 prebuilt download targets T3 Code 0.1.18.

[Releases](https://github.com/cl4uneck/t3-usage-plugin/releases) · [Screenshots & offline demo](#screenshots--offline-demo) · [Changelog](CHANGELOG.md) · [Apache-2.0](LICENSE)

## Install with Your Agent

Paste this into any T3 Code thread.

```text
Install T3 Usage Monitor for me from https://github.com/cl4uneck/t3-usage-plugin

Read the installer for my OS first (install.ps1 on Windows or install.sh on macOS/Linux). Tell me in a few lines what it does, then run the script you reviewed.

Let it detect my T3 Code version and verify the prebuilt ZIP against SHA256SUMS. If there is no matching ZIP, use the source build fallback. Stop if a checksum fails.

When it finishes, give me the frontend folder path and the remaining clicks in T3 Code.
```

## Quick Install (Terminal)

Choose one method. The one-liners download and run a script from this repository. Review [install.ps1](install.ps1) or [install.sh](install.sh) before running it.

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/cl4uneck/t3-usage-plugin/main/install.ps1 | iex
```

**macOS or Linux** with Bash, curl, unzip and either Python 3 or Node.js

```sh
curl -fsSL https://raw.githubusercontent.com/cl4uneck/t3-usage-plugin/main/install.sh | bash
```

**Node.js 22+** from the repository root or the extracted module ZIP

```sh
node install.mjs
```

If detection fails or you have multiple copies of T3 Code, specify the version you use. For example, run `node install.mjs 0.1.18`.

## Apply in T3 Code (3 clicks)

1. Open **View → Use Custom Frontend…**. On Windows or Linux, press `Alt` if the menu bar is hidden.
2. Paste the folder path the installer copied to your clipboard. If the clipboard is unavailable, copy the path from the terminal.
3. Choose **Trust and Use**.

## Manual Install (Prebuilt ZIP + SHA256SUMS)

1. In [GitHub Releases](https://github.com/cl4uneck/t3-usage-plugin/releases), download `t3-usage-monitor-frontend-vX.Y.Z-t3-<version>.zip` for your exact T3 Code version and `SHA256SUMS` from the same release. The module ZIP is for building from source.
2. Open a terminal in the download folder. Use the command for your OS, replacing the example filename if needed.

**Windows PowerShell**

```powershell
$zip = 't3-usage-monitor-frontend-v1.0.0-t3-0.1.18.zip'
(Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash
Select-String -Path SHA256SUMS -SimpleMatch "  $zip"
```

**Linux**

```sh
zip=t3-usage-monitor-frontend-v1.0.0-t3-0.1.18.zip
sha256sum "$zip"
grep -F "  $zip" SHA256SUMS
```

**macOS**

```sh
zip=t3-usage-monitor-frontend-v1.0.0-t3-0.1.18.zip
shasum -a 256 "$zip"
grep -F "  $zip" SHA256SUMS
```

Compare the two 64-character hashes, ignoring letter case. **Stop if they differ or there is no single entry for that exact filename.**

Extract the verified ZIP to a folder you will keep. In **View → Use Custom Frontend…**, select the folder containing `index.html` and choose **Trust and Use**.

## Updates & Rollback

Run the installer again to update the same folder in place. It uses a matching prebuilt ZIP when available. For other versions, including nightlies, it can try a source build using Node.js 22+, npm and Git. This requires a matching T3 Code source tag and a compatible patch. The installer can download Vite+ if needed.

The compact bar can show two badges. **↑ vX.Y.Z** means a new monitor release is available. **T3 vX.Y.Z** means your T3 Code version differs from the selected frontend. Click either badge to open **Settings**, copy the update command or visit Releases.

For a manual installation, verify and extract the new ZIP and select its folder again.

To switch back in one step, choose **View → Restore Bundled Frontend**.

## Custom Themes

Keep using **Settings → Appearance**, themes from Open VSX or files in `~/.t3/userdata/themes/`. The installer leaves your themes untouched. The panel reads T3 Code’s CSS variables and follows your active theme automatically.

## Security & Privacy

Like any Custom Frontend, this one runs with T3 Code’s desktop permissions. Only choose **Trust and Use** for code you trust. You can inspect the [source](src/), [patches](patches/) and [build checks](.github/workflows/check.yml). CI checks builds and patch compatibility. SHA-256 verifies that your download matches the published file. It cannot establish whether the publisher is trustworthy.

The monitor stores preferences and recent quota readings locally. Optional GitHub Releases checks are on by default and cache results for 12 hours. The monitor sends no personal details, credentials, chats or usage data with the request. GitHub receives normal connection information, including your IP address. Turn off **Settings → Check for updates** in the monitor to stop these requests. The T3 Code version comparison runs locally.

## Features (v1.0.0)

- **Compact bar** docks in the chat header and shows quotas and context space. Hover for reset times or click to open the panel.
- **Overview** combines a configurable widget grid with layout presets, native **Refresh**, remaining/used toggle, provider/account filters, forecasts and custom display color thresholds.
- **Accounts** shows connected account status, login-generation tracking isolation and flags stale readings.
- **History** charts tokens over 24 hours or 7, 30 or 90 days with a local 90-day store, JSON backup/restore and CSV export. Cost estimates indicate when pricing is incomplete.
- **Agents** shows the subagent run tree for the current chat along with TPS and TTFT metrics. Per-agent token totals appear only in the demo.
- **Report** provides a unified local report view and a manual redacted diagnostics export.
- **Settings** lets you hide providers, move the bar, change its size and opacity, configure display color thresholds, and choose English, Russian or Chinese.
- **Optional pop-out window** (off by default) lets you detach the monitor into a separate renderer window.
- **Optional local companion daemon** (all modules off by default) adds alert notifications, local IPC, token-protected REST/SSE, a stdio MCP server (with `scripts/register-mcp.mjs` and the `skills/t3-usage-monitor-read` skill), an anonymized OBS browser source, opt-in LAN pairing and a Raspberry Pi kiosk module.

## Screenshots & Offline Demo

Download [demo.html](artifacts/demo.html) and open it in a browser. It uses sample data and works offline without T3 Code.

![Compact bar showing remaining quotas and context](docs/screenshots/compact.png)

[Quotas and reset times](docs/screenshots/quotas.png) · [Usage history](docs/screenshots/history.png) · [Agent breakdown with sample data](docs/screenshots/agents.png) · [Provider status](docs/screenshots/providers.png)

## Brief Planned Updates

More prebuilt downloads for new T3 Code versions and clearer guidance when a matching build is unavailable.

## License (Apache-2.0)

T3 Usage Monitor is available under the [Apache License, Version 2.0](LICENSE).

# T3 Usage Monitor changelog

## Agent Install Prompt

```text
Install or update T3 Usage Monitor from https://github.com/cl4uneck/t3-usage-plugin. Follow the repository installation instructions for my operating system, verify the downloaded release checksum, and tell me how to select the resulting frontend in T3 Code. Ask before making changes outside the installation.
```

## [1.3.2]

### Added

- Live subagent Lineage integration in the Agents tab and Overview summary widget for T3 Code `0.1.18`, showing delegated and native subagents (including nested children), provider icons, models, live/completed status, elapsed duration, and model breakdown without inventing per-subagent token counts.

### Verification

- Windows automated checks passed: full test suite, build, packaging, contract, privacy, patch compatibility (`0.1.18`), and version checks.

## [1.3.1]

### Changed

- Compact usage bar chips now show `?5h` (or localized `?5ч`) alongside the last saved non-expired weekly quota instead of replacing the chip with `Stale <age>` after T3 Code restarts or provider readings age past 30 minutes.
- Tooltips retain the saved weekly details together with the stale age indicator; providers whose weekly window has expired, was carried from an older partial reply, or is unavailable still fall back to `Stale <age>`.

### Verification

- Windows automated checks passed: 327/327 tests, plus build, packaging, contract, privacy, and version checks.

## [1.3.0]

### Added

- Optional companion installation with `--with-companion` for `install.sh` and `install.mjs`, or `-WithCompanion` for `install.ps1`. Companion removal is available with `--uninstall-companion` or `-UninstallCompanion` and runs cleanup.
- Alert and companion pop-out settings.
- Forever history retention with compact local storage, plus `1y` and `All` history ranges.
- Optional standalone companion services for local REST and MCP access, OBS views, LAN pairing, and Raspberry Pi kiosk use.

### Verification

- Windows automated checks passed: 325/325 tests. Packaging, contract, privacy, version, and boundary checks passed.
- Windows notification fallback delivered a test notification, and companion cleanup completed successfully.
- Linux and macOS hosted CI passed. Live desktop integration and operating system notification delivery on those platforms remain unverified. Physical multi-monitor pop-out, real OBS Studio browser-source capture, phone pairing over LAN, Raspberry Pi hardware, live Codex CLI discovery, and a live multi-contributor fork exercise remain open.

## [1.0.0]

### Added

- First stable standalone Custom Frontend release for official T3 Code `0.1.18`, without a `t3code-extensions` dependency.
- A usage bar, Light and Dark themes, and Quotas, Accounts, History, Agents, Report, and Settings views.
- Local diagnostics with manual redacted export.
- MCP protocol negotiation, discovery, and Codex TOML registration support.

### Changed

- Installers verify prebuilt frontend ZIPs against `SHA256SUMS` and support a source-build fallback.
- HTTP `429` responses honor `Retry-After`.

# T3 Usage Monitor

## Agent Install Prompt

```text
Install or update T3 Usage Monitor from https://github.com/cl4uneck/t3-usage-plugin. Follow the repository installation instructions for my operating system, verify the downloaded release checksum, and tell me how to select the resulting frontend in T3 Code. Ask before making changes outside the installation.
```

T3 Usage Monitor is a standalone Custom Frontend for official T3 Code. It displays provider quotas, reset times, usage history, and account information. The frontend works on its own; an optional companion adds local alerts, REST and MCP access, OBS views, LAN pairing, and Raspberry Pi kiosk support.

## Install or update

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/cl4uneck/t3-usage-plugin/main/install.ps1 | iex
```

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/cl4uneck/t3-usage-plugin/main/install.sh | bash
```

To install the optional companion, add `--with-companion` to the `install.sh` or `install.mjs` command, or use `-WithCompanion` with `install.ps1`. The companion requires Node.js 22 or later. Installers verify SHA-256 checksums and roll back atomically if installation fails. Frontend-only installs do not require the companion.

In T3 Code, select **View → Use Custom Frontend…** and choose the installed folder. To return to the bundled frontend, select **View → Restore Bundled Frontend**. Re-run the installer to update. To remove the companion, use `--uninstall-companion` or `-UninstallCompanion`; removal runs companion cleanup.

## Features

- Settings for alerts and the optional companion pop-out window.
- History retention can be set to **Forever**. Older data is compacted locally while preserving exact token and cost totals. History includes `1y` and `All` ranges.
- Light, dark, and custom T3 themes.
- Local settings and history storage.

The Custom Frontend uses the permissions of the T3 desktop application. Install code only from a source you trust. Release archives include SHA-256 checksums; checksums confirm file integrity, not the identity of the publisher.

## Demo and screenshots

Open [demo.html](artifacts/demo.html) locally. It needs no network connection or T3 Code and uses sample data.

![Usage and forecast](docs/screenshots/quotas.png)
![Providers](docs/screenshots/providers.png)
![History](docs/screenshots/history.png)
![Agents](docs/screenshots/agents.png)
![Compact panel](docs/screenshots/compact.png)

## Compatibility

The standalone Custom Frontend targets official T3 Code. Live desktop checks were completed on Windows. Hosted CI covers Linux and macOS; live desktop behavior and operating system notification delivery on those platforms have not been verified. Physical multi-monitor pop-out, OBS Studio browser-source capture, phone pairing over LAN, and Raspberry Pi hardware also require physical-device verification.

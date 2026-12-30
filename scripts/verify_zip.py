"""Verify the exact contents of a Usage Monitor module or companion archive."""
import argparse
import json
from pathlib import Path
import re
import stat
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent.parent
MODULE = ROOT / "artifacts/t3-usage-monitor-module.zip"
COMPANION = ROOT / "artifacts/t3-usage-monitor-companion.zip"
FILES = (
    "dist/usage-monitor.mjs", "dist/usage-monitor.css",
    "patches/0.1.18.patch", "patches/versions.json",
    "install.mjs", "install.sh", "install.ps1", "LICENSE",
)


COMPANION_FILES = (
    "package.json", "LICENSE", "src/version.js",
    "core/alerts.js", "core/projection.js", "core/mcp-tools.json",
    "daemon/index.js", "daemon/store.js", "daemon/collector.js", "daemon/notify.js",
    "daemon/ipc.js", "daemon/rest.js", "daemon/popout-view.js", "daemon/mcp.js",
    "daemon/obs.js", "daemon/lan.js", "daemon/pi.js", "scripts/register-mcp.mjs",
    "skills/t3-usage-monitor-read/SKILL.md",
)


def manifest():
    source = (ROOT / "src/version.js").read_text(encoding="utf8")
    match = re.fullmatch(r"""export const APP_VERSION = ['"](\d+\.\d+\.\d+(?:-[\w.-]+)?)['"]\s*""", source)
    if not match:
        raise SystemExit("Invalid APP_VERSION")
    package = {
        "name": "t3-usage-monitor-companion", "version": match[1], "license": "Apache-2.0",
        "private": True, "type": "module", "engines": {"node": ">=22"},
        "bin": {"t3-usage-monitor": "daemon/index.js", "t3-usage-monitor-mcp": "daemon/mcp.js"},
        "scripts": {"start": "node daemon/index.js start", "mcp": "node daemon/mcp.js"},
    }
    return (json.dumps(package, indent=2) + "\n").encode()


def check_runtime(name, data):
    text = data.decode("utf8")
    if re.search(r"[\u0400-\u04ff]", text):
        raise SystemExit(f"Expected English text in companion file {name}")
    markers = [bytes.fromhex(value).decode() for value in
               ("6c657631706573", "74332d75736167652d6d6f6e69746f722d646576")]
    if any(marker in text.lower() for marker in markers) or re.search(
            r"[\w.+-]+@[\w.-]+\.[a-z]{2,}|/(?:home|users)/[^/\s]+|[a-z]:[\\/]+(?:users|work|projects|t3-usage-plugin)[\\/]"
            r"|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{16,}"
            r"""|(?:token|password|secret|api[_-]?key)['"]?\s*[:=]\s*['"][\w./+=-]{12,}['"]""", text, re.I):
        raise SystemExit(f"Private data in {name}")
    if name == "core/mcp-tools.json":
        tools = json.loads(text)["tools"]
        if (data != (ROOT / "docs/api/mcp-tools.json").read_bytes() or
                len({tool["name"] for tool in tools}) != 9 or len(tools) != 9 or
                not all(tool["inputSchema"]["type"] == "object" and tool["outputSchema"]["type"] == "object"
                        and tool["annotations"]["readOnlyHint"] is True for tool in tools)):
            raise SystemExit("Invalid companion MCP catalog")


def verify(path, kind=None):
    companion = kind == "companion" if kind else "companion" in Path(path).name.lower()
    files = COMPANION_FILES if companion else FILES
    with ZipFile(path) as bundle:
        if sorted(bundle.namelist()) != sorted(files):
            raise SystemExit("Unexpected or missing ZIP entries")
        if companion and bundle.comment:
            raise SystemExit("Unexpected archive comment")
        for name in files:
            expected = manifest() if name == "package.json" else (ROOT / name).read_bytes()
            entry = bundle.getinfo(name)
            if companion and (entry.extra or entry.comment or stat.S_ISLNK(entry.external_attr >> 16)):
                raise SystemExit(f"Unexpected metadata for {name}")
            if entry.file_size != len(expected) or bundle.read(name) != expected:
                raise SystemExit(f"Outdated { 'companion' if companion else 'module' } file {name}")
            if companion:
                check_runtime(name, expected)
    print(("Companion" if companion else "Module") + " ZIP matches the checked files")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("path", nargs="?", type=Path)
    parser.add_argument("--type", choices=("module", "companion"))
    args = parser.parse_args()
    verify(args.path or (COMPANION if args.type == "companion" else MODULE), args.type)

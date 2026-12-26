"""Verify the exact contents of a Usage Monitor module archive."""
from pathlib import Path
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent.parent
MODULE = ROOT / "artifacts/t3-usage-monitor-module.zip"
FILES = (
    "dist/usage-monitor.mjs", "dist/usage-monitor.css",
    "patches/0.1.18.patch", "patches/versions.json",
    "install.mjs", "install.sh", "install.ps1", "LICENSE",
)


def verify(path):
    with ZipFile(path) as bundle:
        if sorted(bundle.namelist()) != sorted(FILES):
            raise SystemExit("Unexpected or missing ZIP entries")
        for name in FILES:
            if bundle.read(name) != (ROOT / name).read_bytes():
                raise SystemExit(f"Outdated module file {name}")
    print("Module ZIP matches the checked files")


if __name__ == "__main__":
    verify(sys.argv[1] if len(sys.argv) > 1 else MODULE)

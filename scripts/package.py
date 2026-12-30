"""Package the checked module, installers and standalone companion. Python 3.9+."""
import argparse
import os
from shutil import copyfile, which
import subprocess
from zipfile import ZipFile, ZipInfo, ZIP_STORED

from verify_zip import FILES, MODULE, COMPANION_FILES, COMPANION, ROOT, manifest, verify


def package(path, files):
    # Fixed metadata and stored bytes keep the ZIP identical across OS and zlib versions.
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    try:
        with ZipFile(tmp, "w") as archive:
            for name in files:
                entry = ZipInfo(name)
                entry.create_system = 3
                entry.compress_type = ZIP_STORED
                entry.external_attr = (0o100755 if name == "install.sh" else 0o100644) << 16
                archive.writestr(entry, manifest() if name == "package.json" else (ROOT / name).read_bytes())
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            tmp.unlink()
    verify(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives-only", action="store_true",
                        help="package existing outputs inside the test suite without recursively running npm test")
    parser.add_argument("--companion-only", action="store_true",
                        help="build the standalone companion for extraction tests without touching the frontend")
    args = parser.parse_args()
    MODULE.parent.mkdir(exist_ok=True)
    if args.companion_only:
        package(COMPANION, COMPANION_FILES)
        return
    if not args.archives_only:
        subprocess.run([which("npm.cmd") or which("npm") or "npm", "run", "check"],
                       cwd=ROOT, check=True)
        copyfile(ROOT / "build/demo.html", MODULE.parent / "demo.html")
    package(MODULE, FILES)
    package(COMPANION, COMPANION_FILES)


if __name__ == "__main__":
    main()

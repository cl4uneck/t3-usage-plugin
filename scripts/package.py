"""Package the checked module and its installers. Python 3.9+."""
from shutil import copyfile, which
import subprocess
from zipfile import ZipFile, ZipInfo, ZIP_STORED

from verify_zip import FILES, MODULE, ROOT, verify


def main():
    subprocess.run([which("npm.cmd") or which("npm") or "npm", "run", "check"],
                   cwd=ROOT, check=True)
    MODULE.parent.mkdir(exist_ok=True)
    copyfile(ROOT / "build/demo.html", MODULE.parent / "demo.html")
    # Fixed metadata and stored bytes keep the ZIP identical across OS and zlib versions.
    with ZipFile(MODULE, "w") as archive:
        for name in FILES:
            entry = ZipInfo(name)
            entry.create_system = 3
            entry.compress_type = ZIP_STORED
            entry.external_attr = (0o100755 if name == "install.sh" else 0o100644) << 16
            archive.writestr(entry, (ROOT / name).read_bytes())
    verify(MODULE)


if __name__ == "__main__":
    main()

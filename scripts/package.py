"""Create the two offline artifacts from a checked build. Python 3.9+."""
from pathlib import Path
import subprocess
from shutil import which
from shutil import copyfile
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

root = Path(__file__).resolve().parent.parent
# Never publish unchecked output.
subprocess.run([which("npm.cmd") or which("npm") or "npm", "run", "check"], cwd=root, check=True)
out = root / "artifacts"
out.mkdir(exist_ok=True)
copyfile(root / "build/demo.html", out / "demo.html")
with ZipFile(out / "t3-usage-monitor.zip", "w") as archive:
    for name in ("plugin.json", "dist/web.js", "dist/styles.css"):
        entry = ZipInfo(name)
        entry.compress_type = ZIP_DEFLATED
        entry.external_attr = 0o644 << 16
        archive.writestr(entry, (root / "build/extension" / name).read_bytes())

"""Compare the installable files, independent of ZIP compression and metadata."""
from pathlib import Path
import sys
from zipfile import ZipFile

root = Path(__file__).resolve().parent.parent
expected = {"dist/web.js", "plugin.json", "dist/styles.css"}
with ZipFile(sys.argv[1]) as bundle:
    if sorted(bundle.namelist()) != sorted(expected):
        raise SystemExit("Unexpected ZIP entries")
    for name in expected:
        contents = bundle.read(name)
        if contents != (root / "build/extension" / name).read_bytes() or contents != (root / name).read_bytes():
            raise SystemExit(f"Outdated extension file {name}")
print("ZIP matches the checked build and dist/")

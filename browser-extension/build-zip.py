#!/usr/bin/env python3
"""Build the distributable Rust+ Link extension zip.

Writes web/public/rustplus-link-extension.zip — the SAME artifact that is
(a) served by the dashboard's "Manual install" download and (b) uploaded to the
Chrome Web Store.

Why this exists instead of a one-line `Compress-Archive`: on Windows PowerShell
5.1, Compress-Archive stores entry names with BACKSLASH separators
(`icons\\icon16.png`). That violates the ZIP spec (APPNOTE 4.4.17.1 mandates "/")
and makes Chrome's zip reader — and macOS Archive Utility — treat the icons as
flat files literally named `icons\\icon16.png`, so a Web Store upload fails with
"Could not load icon 'icons/icon16.png'". Python's zipfile always writes forward
slashes, so this builder is portable and reproducible.

Run from anywhere:  python browser-extension/build-zip.py
"""
import os
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.normpath(os.path.join(HERE, "..", "web", "public", "rustplus-link-extension.zip"))

# Everything Chrome needs, in a stable order. Add new files here when the
# extension grows. arcnames are forward-slash on every OS (see module docstring).
FILES = [
    "icons/icon16.png",
    "icons/icon32.png",
    "icons/icon48.png",
    "icons/icon128.png",
    "manifest.json",
    "present.json",
    "README.md",
    "shim.js",
]


def main() -> None:
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
        for arc in FILES:
            src = os.path.join(HERE, *arc.split("/"))
            # Fixed timestamp => byte-identical zip for identical inputs.
            zi = zipfile.ZipInfo(arc, date_time=(2026, 7, 14, 12, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            with open(src, "rb") as f:
                z.writestr(zi, f.read())
    print(f"wrote {OUT} ({len(FILES)} entries, forward-slash paths)")


if __name__ == "__main__":
    main()

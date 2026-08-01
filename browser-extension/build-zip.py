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
Verify only:        python browser-extension/build-zip.py --check

WHY --check EXISTS. The security fix in `20cca0e` (origin allowlist, no `"*"`
fallback) changed shim.js and manifest.json and nobody re-ran this script, so for
two weeks every release shipped a download that still handed the Rust+ token to
any origin — while the hole was recorded as closed. Source and artifact
diverging silently is the whole failure mode; `--check` is what makes it loud, and
the release workflow runs it before it builds anything.
"""
import hashlib
import io
import json
import os
import sys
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


def build() -> bytes:
    """The zip as the current sources say it should be. Deterministic."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as z:
        for arc in FILES:
            src = os.path.join(HERE, *arc.split("/"))
            # Fixed timestamp => byte-identical zip for identical inputs, which is
            # what lets --check be an exact comparison rather than a guess.
            zi = zipfile.ZipInfo(arc, date_time=(2026, 7, 14, 12, 0, 0))
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            with open(src, "rb") as f:
                z.writestr(zi, f.read())
    return buffer.getvalue()


def manifest_version(zip_bytes: bytes) -> str:
    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
            return "v" + json.loads(z.read("manifest.json"))["version"]
    except Exception:
        return "unreadable manifest"


def check() -> int:
    """0 when the artifact users download is exactly what these sources build."""
    expected = build()
    if not os.path.exists(OUT):
        print(f"FAIL: {OUT} does not exist.\n  Fix with: python browser-extension/build-zip.py")
        return 1
    with open(OUT, "rb") as f:
        actual = f.read()
    if actual == expected:
        print(f"ok: {os.path.basename(OUT)} matches browser-extension/ "
              f"({manifest_version(expected)}, sha256 {hashlib.sha256(expected).hexdigest()[:16]})")
        return 0

    print("FAIL: the extension users download is NOT built from browser-extension/.")
    print(f"  what ships:          {manifest_version(actual)}  sha256 {hashlib.sha256(actual).hexdigest()[:16]}")
    print(f"  what the source is:  {manifest_version(expected)}  sha256 {hashlib.sha256(expected).hexdigest()[:16]}")
    print("  Fix with: python browser-extension/build-zip.py   (then commit the zip)")
    return 1


def main() -> int:
    if "--check" in sys.argv[1:]:
        return check()
    with open(OUT, "wb") as f:
        f.write(build())
    print(f"wrote {OUT} ({len(FILES)} entries, forward-slash paths, {manifest_version(build())})")
    return 0


if __name__ == "__main__":
    sys.exit(main())

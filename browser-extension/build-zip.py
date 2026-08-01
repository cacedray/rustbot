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

# Text entries get CRLF folded to LF before they go in. A Windows checkout has
# CRLF in the working tree and a Linux CI runner has LF, so without this the same
# commit builds two different zips and --check can never pass on both — which is
# exactly how it failed the first time it ran in CI. Chrome does not care which
# it gets; reproducibility does.
TEXT_SUFFIXES = (".json", ".md", ".js", ".txt", ".html", ".css")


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
                data = f.read()
            if arc.endswith(TEXT_SUFFIXES):
                data = data.replace(b"\r\n", b"\n")
            z.writestr(zi, data)
    return buffer.getvalue()


def manifest_version(zip_bytes: bytes) -> str:
    try:
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
            return "v" + json.loads(z.read("manifest.json"))["version"]
    except Exception:
        return "unreadable manifest"


def entries(zip_bytes: bytes) -> "dict[str, bytes]":
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as z:
        return {name: z.read(name) for name in z.namelist()}


def check() -> int:
    """0 when the artifact users download holds exactly these source files.

    Compares the ENTRIES, not the container bytes. Two zips built from identical
    inputs by different zlib versions are byte-different and functionally the
    same — the first CI run of this gate failed on exactly that (local Python
    3.10/zlib 1.2.11 against the runner's newer one) while every file inside was
    identical. What matters is the contents; whose deflate produced them does
    not, and a check that cannot be satisfied on two machines gets deleted rather
    than obeyed.
    """
    if not os.path.exists(OUT):
        print(f"FAIL: {OUT} does not exist.\n  Fix with: python browser-extension/build-zip.py")
        return 1
    expected = build()
    with open(OUT, "rb") as f:
        shipped_bytes = f.read()
    try:
        shipped = entries(shipped_bytes)
    except zipfile.BadZipFile:
        print(f"FAIL: {OUT} is not a readable zip.")
        return 1
    want = entries(expected)

    missing = sorted(set(want) - set(shipped))
    extra = sorted(set(shipped) - set(want))
    differing = sorted(name for name in set(want) & set(shipped) if want[name] != shipped[name])

    if not (missing or extra or differing):
        print(f"ok: {os.path.basename(OUT)} matches browser-extension/ "
              f"({manifest_version(shipped_bytes)}, {len(want)} entries)")
        return 0

    print("FAIL: the extension users download is NOT built from browser-extension/.")
    print(f"  what ships:         {manifest_version(shipped_bytes)}")
    print(f"  what the source is: {manifest_version(expected)}")
    for name in differing:
        print(f"  differs: {name} ({len(shipped[name])}B shipped, {len(want[name])}B in source)")
    for name in missing:
        print(f"  missing from the zip: {name}")
    for name in extra:
        print(f"  in the zip but not in the source list: {name}")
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

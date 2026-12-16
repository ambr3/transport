#!/usr/bin/env python3
"""Rasterise the committed icon SVGs into the PNG sizes the manifest uses.

    python3 tools/make_icons.py

The drawings live in static/icons/icon.svg and static/icons/icon-maskable.svg
(dark field, white pin, orange route). This script only refreshes the PNGs from those
files. It does not replace the SVGs.

Needs ImageMagick (`magick`) on PATH.
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ICONS = HERE.parent / "static" / "icons"
ANY_SVG = ICONS / "icon.svg"
MASK_SVG = ICONS / "icon-maskable.svg"


def render(svg: Path, size: int, dest: Path) -> None:
    subprocess.run(
        [
            "magick",
            "-density",
            "384",
            "-background",
            "#ffffff",
            str(svg),
            "-flatten",
            "-resize",
            f"{size}x{size}",
            f"PNG32:{dest}",
        ],
        check=True,
    )


def render_ico(svg: Path, dest: Path) -> None:
    subprocess.run(
        [
            "magick",
            "-density",
            "384",
            "-background",
            "#ffffff",
            str(svg),
            "-flatten",
            "-define",
            "icon:auto-resize=48,32,16",
            str(dest),
        ],
        check=True,
    )


def main() -> int:
    if shutil.which("magick") is None:
        sys.stderr.write("magick is not on PATH. Install ImageMagick, then run this again.\n")
        return 1
    for svg in (ANY_SVG, MASK_SVG):
        if not svg.is_file():
            sys.stderr.write(f"Missing source artwork: {svg}\n")
            return 1
        text = svg.read_text(encoding="utf-8")
        if "REPLACE ME" in text:
            sys.stderr.write(f"{svg.name} is still the template. Draw the mark before rasterising.\n")
            return 1

    outputs = [
        (ANY_SVG, 16, ICONS / "icon-16.png"),
        (ANY_SVG, 32, ICONS / "icon-32.png"),
        (ANY_SVG, 192, ICONS / "icon-192.png"),
        (ANY_SVG, 512, ICONS / "icon-512.png"),
        (ANY_SVG, 180, ICONS / "apple-touch-icon.png"),
        (MASK_SVG, 192, ICONS / "icon-maskable-192.png"),
        (MASK_SVG, 512, ICONS / "icon-maskable-512.png"),
    ]
    for svg, size, dest in outputs:
        render(svg, size, dest)
        print(dest.relative_to(HERE.parent).as_posix())

    ico_dest = HERE.parent / "favicon.ico"
    render_ico(ANY_SVG, ico_dest)
    print(ico_dest.relative_to(HERE.parent).as_posix())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Render demo/transcript.txt (real captured CLI output) as a GIF.

The transcript is produced by scripts/capture-demo.sh from live runs;
this script only renders it, wrapping long lines for display.
"""
import os
import shutil
import subprocess
import textwrap

from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRAMES = "/tmp/writebudget-gif-frames"
W = 1240
LINE_H = 17
VIEW = 32
H = 16 + VIEW * LINE_H + 16
BG = (16, 18, 24)
FG = (222, 226, 232)
DIM = (150, 156, 168)
GREEN = (122, 222, 140)
YELLOW = (238, 202, 104)
RED = (244, 114, 114)
CYAN = (124, 202, 234)

font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 13)
bold = ImageFont.truetype(
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf", 13
)

raw = open(os.path.join(ROOT, "demo", "transcript.txt")).read().splitlines()
lines = []
for line in raw:
    if len(line) <= 108:
        lines.append(line)
    else:
        lines.extend(
            textwrap.wrap(
                line, width=108, subsequent_indent="    ", break_on_hyphens=False
            )
        )


def color(line):
    if line.startswith("$"):
        return GREEN
    if line.startswith("#"):
        return DIM
    if "[REVIEW]" in line or "verdict: OVER" in line:
        return RED
    if "verdict: REVIEW" in line:
        return YELLOW
    if "[PASS]" in line or "[APPROVED]" in line:
        return GREEN
    if line.startswith("verdict:") or line.startswith("PASS means"):
        return CYAN
    if line.startswith("exit: 1") or line.startswith("exit: 2"):
        return RED
    if line.startswith("exit: 0"):
        return GREEN
    return FG


def draw(shown):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    view = lines[max(0, shown - VIEW) : shown]
    y = 14
    for line in view:
        d.text((18, y), line, font=bold if line.startswith("$") else font,
               fill=color(line))
        y += LINE_H
    return img


shutil.rmtree(FRAMES, ignore_errors=True)
os.makedirs(FRAMES)
frame = 0


def emit(img, repeat):
    global frame
    for _ in range(repeat):
        img.save(os.path.join(FRAMES, f"f{frame:05d}.png"))
        frame += 1


# Title pause, then reveal one display line every 3 frames at 10 fps,
# with a longer pause after each exit line. Total lands near 26 s.
emit(draw(1), 8)
for shown in range(2, len(lines) + 1):
    line = lines[shown - 1]
    emit(draw(shown), 10 if line.startswith("exit:") else 2)
emit(draw(len(lines)), 30)

out = os.path.join(ROOT, "demo", "writebudget-demo.gif")
subprocess.run(
    [
        "ffmpeg", "-y", "-framerate", "10",
        "-i", os.path.join(FRAMES, "f%05d.png"),
        "-vf", "split[a][b];[a]palettegen=max_colors=16[p];[b][p]paletteuse=dither=none",
        out,
    ],
    check=True,
    capture_output=True,
)
print(f"frames={frame} seconds={frame / 10:.1f} bytes={os.path.getsize(out)}")

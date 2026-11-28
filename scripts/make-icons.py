"""Regenerates the extension icons from assets/agent-icon-source.png.

Run: python scripts/make-icons.py   (needs Pillow)
- media/agentdesk.png: activity bar icon. Black figure on transparency; VS Code
  uses it as a mask, so it follows the theme's icon colour.
- media/icon.png: 128x128 marketplace icon, black figure on a white rounded tile.
"""
from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent.parent
src = Image.open(root / "assets" / "agent-icon-source.png").convert("L")

# Dark pixels -> opaque, light background and the white face/hat band -> clear.
lo, hi = 70, 200
alpha = src.point(lambda v: 255 if v <= lo else 0 if v >= hi else int(255 * (hi - v) / (hi - lo)))
bbox = alpha.getbbox()
alpha = alpha.crop(bbox)
w, h = alpha.size
side = max(w, h)
square = Image.new("L", (side, side), 0)
square.paste(alpha, ((side - w) // 2, (side - h) // 2))

def figure(size: int, margin: float) -> Image.Image:
    inner = round(size * (1 - 2 * margin))
    mask = square.resize((inner, inner), Image.LANCZOS)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    black = Image.new("RGBA", (inner, inner), (0, 0, 0, 255))
    off = (size - inner) // 2
    out.paste(black, (off, off), mask)
    return out

figure(96, 0.04).save(root / "media" / "agentdesk.png")

size = 128
tile = Image.new("RGBA", (size, size), (0, 0, 0, 0))
ImageDraw.Draw(tile).rounded_rectangle((0, 0, size - 1, size - 1), radius=24, fill=(255, 255, 255, 255))
tile.alpha_composite(figure(size, 0.12))
tile.save(root / "media" / "icon.png")
print("wrote media/agentdesk.png and media/icon.png")

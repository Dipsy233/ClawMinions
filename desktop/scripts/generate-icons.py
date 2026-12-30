"""Regenerate Tauri icons from brand-mark.svg: python -m pip install Pillow; python desktop/scripts/generate-icons.py."""
from pathlib import Path
import xml.etree.ElementTree as ET

from PIL import Image, ImageDraw

DESKTOP = Path(__file__).resolve().parents[1]
SVG = DESKTOP / "src/assets/brand-mark.svg"
ICONS = DESKTOP / "src-tauri/icons"


def render(size):
    """Render the mark's line/circle primitives with antialiasing, without an SVG runtime."""
    root = ET.parse(SVG).getroot()
    scale = size * 4 / float(root.attrib["viewBox"].split()[2])
    image = Image.new("RGBA", (size * 4, size * 4))
    draw = ImageDraw.Draw(image)
    for group in root.findall("{*}g"):
        for element in group:
            attr = element.attrib
            if element.tag.endswith("}line"):
                points = tuple(float(attr[key]) * scale for key in ("x1", "y1", "x2", "y2"))
                width = float(group.attrib["stroke-width"]) * scale
                color = group.attrib["stroke"]
                draw.line(points, fill=color, width=round(width))
                for x, y in (points[:2], points[2:]):
                    draw.ellipse((x - width / 2, y - width / 2, x + width / 2, y + width / 2), fill=color)
            elif element.tag.endswith("}circle"):
                x, y, radius = (float(attr[key]) * scale for key in ("cx", "cy", "r"))
                draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=group.attrib["fill"])
            else:
                raise ValueError(f"Unsupported mark primitive: {element.tag}")
    return image.resize((size, size), Image.Resampling.LANCZOS)


def main():
    ICONS.mkdir(parents=True, exist_ok=True)
    for name, size in (("32x32.png", 32), ("128x128.png", 128), ("128x128@2x.png", 256), ("icon.png", 1024)):
        render(size).save(ICONS / name)
    image = render(1024)
    image.save(ICONS / "icon.ico", sizes=[(size, size) for size in (16, 24, 32, 48, 64, 128, 256)])
    image.save(ICONS / "icon.icns")
    print(f"Updated PNG, ICO and ICNS collaboration icons in {ICONS}")


if __name__ == "__main__":
    main()

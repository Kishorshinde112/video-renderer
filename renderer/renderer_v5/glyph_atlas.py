#!/usr/bin/env python3
"""Multilingual Glyph & Shaped-Word Texture Atlas for Video Studio V5 (Phase 8).

Features:
- Shelf-packing RGBA texture atlas pages (`page_size=2048`, `max_pages=4`) with dirty-page tracking.
- Latin / ASCII path: caches individual rasterized glyphs `(font_key, char, fill_rgba)` and composes
  lines by blitting cached glyph rects (eliminating repeated FreeType rasterization across frames/layers).
- Hindi & Marathi Devanagari path (`has_devanagari(text)` or `devanagari=True`):
  NEVER splits Devanagari codepoints — preserves conjuncts, matras, and halants via Pillow/HarfBuzz
  shaping by caching **whole shaped word/line bitmaps** `(font_key, shaped_run, fill_rgba, spacing)`.
- Provides `render_text_tight(...)` returning `(cropped_rgba_image, offset_x, offset_y)` for direct
  GPU tight-sprite upload and transform animation.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from PIL import Image, ImageDraw, ImageFont
from phase11_fx import parse_ttf_cmap, split_script_runs


def has_devanagari(text: str) -> bool:
    return any("\u0900" <= ch <= "\u097f" for ch in (text or ""))


@dataclass(frozen=True)
class AtlasEntry:
    page_idx: int
    x: int
    y: int
    w: int
    h: int
    bearing_x: int
    bearing_y: int
    advance: int
    is_shaped_run: bool = False


class _AtlasPage:
    def __init__(self, size: int) -> None:
        self.size = int(size)
        self.image = Image.new("RGBA", (self.size, self.size), (0, 0, 0, 0))
        self.cursor_x = 1
        self.cursor_y = 1
        self.shelf_h = 0

    def allocate(self, w: int, h: int) -> tuple[int, int] | None:
        pw, ph = w + 2, h + 2
        if pw > self.size or ph > self.size:
            return None
        if self.cursor_x + pw > self.size:
            self.cursor_x = 1
            self.cursor_y += self.shelf_h + 2
            self.shelf_h = 0
        if self.cursor_y + ph > self.size:
            return None
        x, y = self.cursor_x, self.cursor_y
        self.cursor_x += pw
        if ph > self.shelf_h:
            self.shelf_h = ph
        return x, y


class GlyphAtlas:
    """Shelf-packed multilingual glyph & shaped-word texture atlas."""

    def __init__(self, page_size: int = 2048, max_pages: int = 4) -> None:
        self.page_size = max(256, int(page_size))
        self.max_pages = max(1, int(max_pages))
        self.pages: list[_AtlasPage] = [_AtlasPage(self.page_size)]
        self.entries: dict[tuple[Any, ...], AtlasEntry] = {}
        self.dirty_pages: set[int] = set()
        self.hits = 0
        self.misses = 0
        self.devanagari_shaped_entries = 0
        self._scratch = ImageDraw.Draw(Image.new("RGBA", (1, 1)))

    def _font_key(self, font: ImageFont.FreeTypeFont) -> tuple[str, int]:
        path = str(getattr(font, "path", "default"))
        size = int(getattr(font, "size", 16))
        return (path, size)

    def _pack_bitmap(self, bmp: Image.Image, bearing_x: int, bearing_y: int, advance: int, is_shaped_run: bool) -> AtlasEntry | None:
        bw, bh = max(1, bmp.width), max(1, bmp.height)
        for pidx, page in enumerate(self.pages):
            pos = page.allocate(bw, bh)
            if pos is not None:
                page.image.paste(bmp, pos)
                self.dirty_pages.add(pidx)
                return AtlasEntry(pidx, pos[0], pos[1], bw, bh, bearing_x, bearing_y, advance, is_shaped_run)
        if len(self.pages) < self.max_pages:
            pidx = len(self.pages)
            new_page = _AtlasPage(self.page_size)
            pos = new_page.allocate(bw, bh)
            if pos is not None:
                self.pages.append(new_page)
                new_page.image.paste(bmp, pos)
                self.dirty_pages.add(pidx)
                return AtlasEntry(pidx, pos[0], pos[1], bw, bh, bearing_x, bearing_y, advance, is_shaped_run)
        return None

    def get_or_raster_run(
        self,
        text: str,
        font: ImageFont.FreeTypeFont,
        fill_rgba: tuple[int, int, int, int],
        is_shaped_run: bool = False,
    ) -> tuple[Image.Image, AtlasEntry]:
        key = (self._font_key(font), text, fill_rgba, bool(is_shaped_run))
        existing = self.entries.get(key)
        if existing is not None:
            self.hits += 1
            pg = self.pages[existing.page_idx].image
            return pg.crop((existing.x, existing.y, existing.x + existing.w, existing.y + existing.h)), existing

        self.misses += 1
        if is_shaped_run:
            self.devanagari_shaped_entries += 1
        bbox = self._scratch.textbbox((0, 0), text, font=font)
        bx0, by0, bx1, by1 = int(bbox[0]), int(bbox[1]), int(bbox[2]), int(bbox[3])
        tw = max(1, bx1 - bx0 + 4)
        th = max(1, by1 - by0 + 4)
        adv = max(0, int(round(self._scratch.textlength(text, font=font))))
        bmp = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
        ImageDraw.Draw(bmp).text((2 - bx0, 2 - by0), text, font=font, fill=fill_rgba)
        entry = self._pack_bitmap(bmp, bx0 - 2, by0 - 2, adv, is_shaped_run)
        if entry is not None:
            self.entries[key] = entry
            return bmp, entry
        # Atlas full fallback (still returns correct bitmap without crashing)
        return bmp, AtlasEntry(-1, 0, 0, tw, th, bx0 - 2, by0 - 2, adv, is_shaped_run)

    def render_line_to(
        self,
        dst: Image.Image,
        xy: tuple[int, int],
        line: str,
        font: ImageFont.FreeTypeFont,
        fill_rgba: tuple[int, int, int, int],
        letter_spacing: float = 0.0,
        devanagari: bool = False,
        fallback_font: ImageFont.FreeTypeFont | None = None,
    ) -> int:
        """Render one text line into `dst` using atlas cache. Preserves Devanagari conjunct shaping."""
        if not line:
            return 0
        x0, y0 = int(xy[0]), int(xy[1])
        use_shaped = bool(devanagari or has_devanagari(line))
        if use_shaped:
            # Split into contiguous script runs so Devanagari conjuncts stay intact while
            # Latin/punctuation ('|', '·', '—', 'A-Z', '0-9') use fallback_font (zero tofu!).
            p_cmap = parse_ttf_cmap(getattr(font, "path", "")) if (fallback_font and getattr(font, "path", None)) else set()
            f_cmap = parse_ttf_cmap(getattr(fallback_font, "path", "")) if (fallback_font and getattr(fallback_font, "path", None)) else set()
            runs = split_script_runs(line, p_cmap, f_cmap) if (fallback_font and p_cmap and f_cmap) else [(line, False)]
            p_asc = float(font.getmetrics()[0]) if hasattr(font, "getmetrics") else float(getattr(font, "size", 32)) * 0.85
            f_asc = float(fallback_font.getmetrics()[0]) if (fallback_font and hasattr(fallback_font, "getmetrics")) else p_asc
            fb_dy = p_asc - f_asc
            cx = float(x0)
            for rtxt, use_fb in runs:
                f_use = fallback_font if (use_fb and fallback_font is not None) else font
                dy_r = fb_dy if (use_fb and fallback_font is not None) else 0.0
                if not use_fb:
                    words = rtxt.split(" ")
                    space_w = float(self._scratch.textlength(" ", font=f_use)) + float(letter_spacing)
                    for wi, w in enumerate(words):
                        if w:
                            bmp, ent = self.get_or_raster_run(w, f_use, fill_rgba, is_shaped_run=True)
                            dst.alpha_composite(bmp, dest=(int(round(cx + ent.bearing_x)), int(round(y0 + dy_r + ent.bearing_y))))
                            cx += float(ent.advance) + float(letter_spacing)
                        if wi < len(words) - 1:
                            cx += space_w
                else:
                    for ch in rtxt:
                        if ch == " ":
                            cx += float(self._scratch.textlength(" ", font=f_use)) + float(letter_spacing)
                            continue
                        bmp, ent = self.get_or_raster_run(ch, f_use, fill_rgba, is_shaped_run=False)
                        dst.alpha_composite(bmp, dest=(int(round(cx + ent.bearing_x)), int(round(y0 + dy_r + ent.bearing_y))))
                        cx += float(ent.advance)
            return int(round(cx - x0))

        # Latin / ASCII fast path: blit cached per-character glyphs
        cx = float(x0)
        for idx, ch in enumerate(line):
            if ch == " ":
                cx += float(self._scratch.textlength(" ", font=font)) + float(letter_spacing)
                continue
            bmp, ent = self.get_or_raster_run(ch, font, fill_rgba, is_shaped_run=False)
            dst.alpha_composite(bmp, dest=(int(round(cx + ent.bearing_x)), int(round(y0 + ent.bearing_y))))
            cx += float(ent.advance) + (float(letter_spacing) if idx < len(line) - 1 else 0.0)
        return int(round(cx - x0))

    def render_text_tight(
        self,
        lines: list[str],
        font: ImageFont.FreeTypeFont,
        fill_rgba: tuple[int, int, int, int],
        align: str = "left",
        max_w: int = 800,
        lh: int = 52,
        letter_spacing: float = 0.0,
        devanagari: bool = False,
        pad: int = 12,
        fallback_font: ImageFont.FreeTypeFont | None = None,
    ) -> tuple[Image.Image, int, int]:
        """Render wrapped lines into a tight cropped RGBA sprite using cached atlas glyphs/words."""
        fsize = int(getattr(font, "size", 32))
        cw = max(16, int(max_w) + pad * 2)
        ch = max(16, max(1, len(lines)) * int(lh) + int(fsize * 0.5) + pad * 2)
        sprite = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        sd = ImageDraw.Draw(sprite)
        cy = pad
        for ln in lines:
            if not ln:
                cy += lh
                continue
            if fallback_font is not None and (devanagari or has_devanagari(ln)):
                from phase11_fx import measure_text_mixed_script
                lw = measure_text_mixed_script(sd, ln, font, fallback_font, 0.0)
            else:
                lw = int(round(sd.textlength(ln, font=font) + max(0, len(ln) - 1) * float(letter_spacing)))
            tx = pad
            if align == "center":
                tx = int(pad + (max_w - lw) * 0.5)
            elif align == "right":
                tx = int(pad + max_w - lw)
            self.render_line_to(sprite, (tx, cy), ln, font, fill_rgba, letter_spacing=letter_spacing, devanagari=devanagari, fallback_font=fallback_font)
            cy += lh
        bbox = sprite.getbbox()
        if not bbox:
            return sprite.crop((0, 0, 4, 4)), -pad, -pad
        x0, y0, x1, y1 = max(0, bbox[0] - 4), max(0, bbox[1] - 4), min(cw, bbox[2] + 4), min(ch, bbox[3] + 4)
        return sprite.crop((x0, y0, x1, y1)), x0 - pad, y0 - pad

    def get_stats(self) -> dict[str, Any]:
        return {
            "hits": self.hits,
            "misses": self.misses,
            "entries": len(self.entries),
            "pages": len(self.pages),
            "page_size": self.page_size,
            "devanagari_shaped_entries": self.devanagari_shaped_entries,
            "atlas_bytes": len(self.pages) * self.page_size * self.page_size * 4,
            "dirty_pages": len(self.dirty_pages),
        }

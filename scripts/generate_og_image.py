#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
QuantGems 模擬交易系統 —— OG 分享圖片產生器（1200x630）

在 macOS 上使用 Pillow 與系統中文字型產生社群分享用的 Open Graph 圖片，
輸出到 public/og-image.png。

用法：
    npm run generate:og
    # 或
    python3 scripts/generate_og_image.py
"""
import os
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageFont

WIDTH, HEIGHT = 1200, 630
OUTPUT = os.path.join(os.path.dirname(__file__), "..", "public", "og-image.png")

FONT_CANDIDATES = [
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
]


def load_font(size, bold=False):
    """依序嘗試可用字型，取第一個存在的檔案。"""
    paths = list(FONT_CANDIDATES)
    if bold:
        paths.insert(0, "/System/Library/Fonts/Supplemental/Arial Bold.ttf")
    for path in paths:
        if os.path.exists(path):
            try:
                return ImageFont.truetype(path, size)
            except Exception:
                continue
    return ImageFont.truetype("/System/Library/Fonts/STHeiti Medium.ttc", size)


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_diamond(draw, cx, cy, size):
    """依照 quantgems-mark.svg 的菱形圖樣繪製品牌標誌。"""
    half = size / 2
    top = (cx, cy - half)
    right = (cx + half, cy)
    bottom = (cx, cy + half)
    left = (cx - half, cy)
    outer = [top, right, bottom, left]

    # 外框輝光（多層淡線）
    for offset, alpha in ((10, 26), (6, 40), (3, 60)):
        glow = [(cx, cy - half - offset),
                (cx + half + offset, cy),
                (cx, cy + half + offset),
                (cx - half - offset, cy)]
        draw.polygon(glow, outline=(103, 232, 249, alpha))

    # 主體漸層：由上到下 淺青 -> 深藍
    steps = max(2, int(size))
    for i in range(steps):
        t = i / (steps - 1)
        fill = lerp((186, 230, 253), (7, 89, 133), t)
        y0 = cy - half + (size * i / steps)
        y1 = cy - half + (size * (i + 1) / steps)
        color = fill + (255,)
        draw.polygon([(cx, y0), (right[0], cy), (cx, y1), (left[0], cy)], fill=color)

    draw.line(outer, fill=(165, 243, 252, 255), width=6, joint="curve")
    # 內部切線裝飾
    draw.line([(cx - half, cy), (cx + half, cy), (cx, cy - half), (cx, cy + half)],
              fill=(224, 242, 254, 90), width=3)


def lerp_rgb(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def main():
    # 背景：左上 #050b16 -> 右下 #0b2236 的漸層
    base = Image.new("RGB", (WIDTH, HEIGHT))
    px = base.load()
    top_left = (5, 11, 22)
    bottom_right = (11, 34, 54)
    for y in range(HEIGHT):
        for x in range(WIDTH):
            t = (x + y) / (WIDTH + HEIGHT - 2)
            px[x, y] = lerp_rgb(top_left, bottom_right, t)

    overlay = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    # 右上角青色光暈
    glow = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glow)
    glow_draw.ellipse((760, -180, 1300, 360), fill=(56, 189, 248, 90))
    glow = glow.filter(ImageFilter.GaussianBlur(120))
    overlay.alpha_composite(glow)

    # 左上角 label 頁角光暈
    glow2 = Image.new("RGBA", (WIDTH, HEIGHT), (0, 0, 0, 0))
    glow2_draw = ImageDraw.Draw(glow2)
    glow2_draw.ellipse((-260, -320, 420, 420), fill=(99, 102, 241, 70))
    glow2 = glow2.filter(ImageFilter.GaussianBlur(160))
    overlay.alpha_composite(glow2)

    # 菱形品牌標誌（左側置中）
    draw_diamond(draw, 150, 320, 210)

    # 主標題
    title_font = load_font(96, bold=True)
    chinese_font = load_font(96)
    draw.text((300, 118), "QuantGems", font=title_font, fill=(225, 239, 252, 255))
    # ® 標記縮小置於右上
    reg_font = load_font(44)
    reg_bbox = draw.textbbox((0, 0), "QuantGems", font=title_font)
    draw.text((300 + reg_bbox[2] + 6, 110), "®", font=reg_font, fill=(125, 211, 252, 255))
    draw.text((300, 236), "模擬交易系統", font=chinese_font, fill=(241, 245, 249, 255))

    # 副標題
    sub_font = load_font(44)
    draw.text((300, 372), "用虛擬資金練習台股策略與風險管理", font=sub_font, fill=(148, 163, 184, 255))

    # 功能分類標籤
    chip_font = load_font(34)
    chips = ["現股交易", "融資融券", "智慧單", "模擬競賽"]
    chip_x = 300
    for chip in chips:
        text_bbox = draw.textbbox((0, 0), chip, font=chip_font)
        text_w = text_bbox[2] - text_bbox[0]
        text_h = text_bbox[3] - text_bbox[1]
        w, h = text_w + 52, text_h + 26
        x, y = chip_x, 448
        draw.rounded_rectangle((x, y, x + w, y + h), radius=18,
                               outline=(125, 211, 252, 120), width=2)
        draw.text((x + (w - text_w) / 2, y + (h - text_h) / 2 - text_bbox[1] - 4),
                  chip, font=chip_font, fill=(224, 242, 254, 255))
        chip_x += w + 26

    # 分隔線
    draw.line((80, 560, 1120, 560), fill=(148, 163, 184, 70), width=2)

    # 網址與聲明
    domain_font = load_font(36, bold=True)
    draw.text((80, 585), "paper.quantgems.com", font=domain_font, fill=(103, 232, 249, 255))
    note_font = load_font(26)
    note = "虛擬資金模擬績效僅供研究與學習參考，不代表未來績效。"
    note_bbox = draw.textbbox((0, 0), note, font=note_font)
    draw.text((WIDTH - 80 - (note_bbox[2] - note_bbox[0]), 598),
              note, font=note_font, fill=(100, 116, 139, 255))

    # 合併並輸出
    out = Image.alpha_composite(base.convert("RGBA"), overlay).convert("RGB")
    os.makedirs(os.path.dirname(OUTPUT), exist_ok=True)
    out.save(OUTPUT, "PNG", optimize=True)
    print(f"og-image written: {os.path.abspath(OUTPUT)} ({out.size[0]}x{out.size[1]})")


if __name__ == "__main__":
    sys.exit(main())
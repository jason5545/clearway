#!/usr/bin/env python3
"""從捷運向量資訊圖擷取可覆核的月台候選位置。

來源 PDF 留在 data/raw，不提交 Git。以向量路徑比對圖示樣板，
只記錄能明確判讀的座標，並在原圖旁產生覆核疊圖。
"""

from __future__ import annotations

import json
import math
import csv
import io
import shutil
import subprocess
import re
from pathlib import Path

import fitz
from PIL import Image, ImageDraw, ImageFont


ROOT = Path(__file__).resolve().parents[1]
MAPS = ROOT / "data/raw/mrt/maps"
INVENTORY = MAPS / "inventory.json"
OUTPUT = ROOT / "data/raw/mrt/platform-parts/vector.json"
REVIEW_DIR = MAPS / "review"
TEMPLATE_SID = "037"  # G05, whose symbol legend remains vector-readable.
TRAIN_SPAN_M = {"BR": 55.12, "BL": 141.0, "G": 141.0, "O": 141.0, "R": 141.0}
WENHU_DOOR_SPAN_M_ASSUMED = 48.23
LINE_NAMES = {
    "BR": ("Wenhu Line", "文湖線"),
    "BL": ("Bannan Line", "Banqiao Line", "板南線"),
    "G": ("Songshan-Xindian Line", "松山新店線"),
    "O": ("Zhonghe-Xinlu Line", "中和新蘆線"),
    "R": ("Tamsui-Xinyi Line", "淡水信義線"),
}
TERMINAL_ENGLISH = {
    "BR01": ("Taipei Zoo",), "BR24": ("Taipei Nangang Exhibition Center",),
    "BL01": ("Dingpu",), "BL23": ("Taipei Nangang Exhibition Center",),
    "G01": ("Xindian",), "G03A": ("Xiaobitan",), "G19": ("Songshan",),
    "O01": ("Nanshijiao",), "O19": ("Huilong",), "O21": ("Luzhou",),
    "R01": ("Guangci", "Fengtian Temple"), "R02": ("Tamsui",), "R24": ("Xiangshan",),
}

# 以下資料已由候選疊圖人工覆核。座標使用 PDF 單位，沿月台長軸量測；
# range 取圖上可見的黃色月台邊界。
CURATED = {
    "G05": {
        "sid": "037", "name": "景美", "map": "G05-SW(24.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 4.1493,
        "platforms": [
            {"platform": "2", "towardLabel": "往新店", "next": "G04", "prev": "G06", "travel": -1, "headZoneX": 129.8178, "range": [102.2374, 741.8164]},
            {"platform": "1", "towardLabel": "往松山", "next": "G06", "prev": "G04", "travel": 1, "headZoneX": 714.8683, "range": [102.2374, 741.8164]},
        ],
        "elevators": [{"x": 204.8011, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.94,
    },
    "G04": {
        "sid": "036", "name": "大坪林", "map": "Y07G04-SW(26.09)", "coord": "pdf-pt p1 x",
        "pxPerM": 1.7454,
        "platforms": [
            {"platform": "1", "towardLabel": "往松山", "next": "G05", "prev": "G03", "travel": -1, "headZoneX": 170.9000, "range": [156.3396, 432.9436]},
            {"platform": "2", "towardLabel": "往新店", "next": "G03", "prev": "G05", "travel": 1, "headZoneX": 417.0000, "range": [156.3396, 432.9436]},
        ],
        "elevators": [{"x": 200.0000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "G06": {
        "sid": "038", "name": "萬隆", "map": "G06-SW(26.08)", "coord": "pdf-pt p1 y",
        "pxPerM": 3.5344,
        "platforms": [
            {"platform": "2", "towardLabel": "往新店", "next": "G05", "prev": "G07", "travel": 1, "headZoneX": 762.9209, "range": [249.5641, 778.6151]},
            {"platform": "1", "towardLabel": "往松山", "next": "G07", "prev": "G05", "travel": -1, "headZoneX": 264.5693, "range": [249.5641, 778.6151]},
        ],
        "elevators": [{"x": 343.0567, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.88,
    },
    "BL15": {
        "sid": "010", "name": "忠孝復興", "map": "BL15-SW(26.06)", "coord": "pdf-pt p2 x",
        "pxPerM": 4.1946,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL14", "prev": "BL16", "travel": -1, "headZoneX": 142.3671, "range": [115.5401, 752.5571]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL16", "prev": "BL14", "travel": 1, "headZoneX": 733.8063, "range": [115.5401, 752.5571]},
        ],
        "elevators": [{"x": 215.1489, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.92,
    },
    "BL02": {
        "sid": "077", "name": "永寧", "map": "BL02-SW(24.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.8065,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL01", "prev": "BL03", "travel": -1, "headZoneX": 157.8666, "range": [123.2825, 729.3945]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL03", "prev": "BL01", "travel": 1, "headZoneX": 694.5888, "range": [123.2825, 729.3945]},
        ],
        "elevators": [{"x": 240.7504, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "BL04": {
        "sid": "079", "name": "海山", "map": "BL04-SW(24.08)", "coord": "pdf-pt p1 y",
        "pxPerM": 3.0544,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL03", "prev": "BL05", "travel": 1, "headZoneX": 721.0856, "range": [237.6076, 778.6316]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL05", "prev": "BL03", "travel": -1, "headZoneX": 290.4182, "range": [237.6076, 778.6316]},
        ],
        "elevators": [{"x": 529.2365, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.87,
    },
    "BL05": {
        "sid": "080", "name": "亞東醫院", "map": "BL05-SW(24.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.9790,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL04", "prev": "BL06", "travel": -1, "headZoneX": 125.8000, "range": [56.6208, 761.7388]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL06", "prev": "BL04", "travel": 1, "headZoneX": 687.0000, "range": [56.6208, 761.7388]},
        ],
        "elevators": [{"x": 437.1000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.83,
    },
    "BL07": {
        "sid": "082", "name": "板橋", "map": "BL07-SW(26.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 2.8881,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL06", "prev": "BL08", "travel": -1, "headZoneX": 152.8152, "range": [145.2843, 567.5533]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL08", "prev": "BL06", "travel": 1, "headZoneX": 560.0436, "range": [145.2843, 567.5533]},
        ],
        "elevators": [{"x": 441.5241, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.89,
    },
    "BL08": {
        "sid": "083", "name": "新埔", "map": "BL08-SW(25.07)", "coord": "pdf-pt p1 x",
        "pxPerM": 5.6598,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL07", "prev": "BL09", "travel": -1, "headZoneX": 356.1478, "range": [352.6270, 1156.2640]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL09", "prev": "BL07", "travel": 1, "headZoneX": 1154.1818, "range": [352.6270, 1156.2640]},
        ],
        "elevators": [{"x": 1065.9156, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "BL09": {
        "sid": "084", "name": "江子翠", "map": "BL09-SW(24.11)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.3459,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL08", "prev": "BL10", "travel": -1, "headZoneX": 212.8861, "range": [184.6190, 719.5890]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL10", "prev": "BL08", "travel": 1, "headZoneX": 684.6539, "range": [184.6190, 719.5890]},
        ],
        "elevators": [{"x": 259.2778, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "BL16": {
        "sid": "091", "name": "忠孝敦化", "map": "BL16-SW(26.02)", "coord": "pdf-pt p1 x",
        "pxPerM": 4.0246,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL15", "prev": "BL17", "travel": -1, "headZoneX": 99.6148, "range": [71.9013, 694.1253]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL17", "prev": "BL15", "travel": 1, "headZoneX": 667.0825, "range": [71.9013, 694.1253]},
        ],
        "elevators": [{"x": 595.1149, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.89,
    },
    "BL17": {
        "sid": "092", "name": "國父紀念館", "map": "BL17-SW(26.06)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.3810,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL16", "prev": "BL18", "travel": -1, "headZoneX": 116.5000, "range": [122.1770, 585.1820]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL18", "prev": "BL16", "travel": 1, "headZoneX": 593.2000, "range": [122.1770, 585.1820]},
        ],
        "elevators": [{"x": 522.3000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.82,
    },
    "BL18": {
        "sid": "093", "name": "市政府", "map": "BL18-SW(26.06)", "coord": "pdf-pt p1 x",
        "pxPerM": 4.0312,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL17", "prev": "BL19", "travel": -1, "headZoneX": 119.6000, "range": [113.7136, 693.0816]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL19", "prev": "BL17", "travel": 1, "headZoneX": 688.0000, "range": [113.7136, 693.0816]},
        ],
        "elevators": [{"x": 207.2000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.88,
    },
    "BL19": {
        "sid": "094", "name": "永春", "map": "BL19-SW(26.06)", "coord": "pdf-pt p1 x",
        "pxPerM": 4.0943,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL18", "prev": "BL20", "travel": -1, "headZoneX": 82.4000, "range": [55.8000, 687.0000]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL20", "prev": "BL18", "travel": 1, "headZoneX": 659.7000, "range": [55.8000, 687.0000]},
        ],
        "elevators": [{"x": 583.5000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "BL13": {
        "sid": "088", "name": "善導寺", "map": "BL13-SW(26.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.7546,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL12", "prev": "BL14", "travel": -1, "headZoneX": 153.6000, "range": [123.5441, 712.1241]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL14", "prev": "BL12", "travel": 1, "headZoneX": 683.0000, "range": [123.5441, 712.1241]},
        ],
        "elevators": [{"x": 221.2000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.86,
    },
    "BL20": {
        "sid": "095", "name": "後山埤", "map": "BL20-SW(26.06)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.8760,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL19", "prev": "BL21", "travel": -1, "headZoneX": 71.4332, "range": [42.0692, 647.6282]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL21", "prev": "BL19", "travel": 1, "headZoneX": 617.9433, "range": [42.0692, 647.6282]},
        ],
        "elevators": [{"x": 548.0268, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "BL21": {
        "sid": "096", "name": "昆陽", "map": "BL21-SW(24.09)", "coord": "pdf-pt p1 x",
        "pxPerM": 8.9699,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL20", "prev": "BL22", "travel": -1, "headZoneX": 194.4500, "range": [144.7162, 1483.2183]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL22", "prev": "BL20", "travel": 1, "headZoneX": 1459.2000, "range": [144.7162, 1483.2183]},
        ],
        "elevators": [{"x": 782.3000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.86,
    },
    "BL22": {
        "sid": "097", "name": "南港", "map": "BL22-SW(26.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 3.9440,
        "platforms": [
            {"platform": "2", "towardLabel": "往頂埔", "next": "BL21", "prev": "BL23", "travel": -1, "headZoneX": 128.5000, "range": [69.0246, 744.9576]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BL23", "prev": "BL21", "travel": 1, "headZoneX": 684.6000, "range": [69.0246, 744.9576]},
        ],
        "elevators": [{"x": 452.6000, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.89,
    },
    "O15": {
        "sid": "125", "name": "三重", "map": "O15-SW(25.12)", "coord": "pdf-pt p1 x",
        "pxPerM": 6.8549,
        "platforms": [
            {"platform": "1", "towardLabel": "往迴龍", "next": "O16", "prev": "O14", "travel": -1, "headZoneX": 481.4038, "range": [460.0856, 1457.9486]},
            {"platform": "2", "towardLabel": "往南勢角", "next": "O14", "prev": "O16", "travel": 1, "headZoneX": 1447.9485, "range": [460.0856, 1457.9486]},
        ],
        "elevators": [{"x": 1020.6169, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.9,
    },
    "O19": {
        "sid": "121", "name": "輔大", "map": "O19-SW(25.07)", "coord": "pdf-pt p1 x",
        "pxPerM": 6.9817,
        "platforms": [
            {"platform": "1", "towardLabel": "往迴龍", "next": "O20", "prev": "O18", "travel": -1, "headZoneX": 277.5620, "range": [253.6149, 1333.2129]},
            {"platform": "2", "towardLabel": "往南勢角", "next": "O18", "prev": "O20", "travel": 1, "headZoneX": 1261.9854, "range": [253.6149, 1333.2129]},
        ],
        "elevators": [{"x": 793.4307, "serves": ["1", "2"], "label": "月台電梯"}],
        "confidence": 0.89,
    },
    "BR13": {
        "sid": "007", "name": "松山機場", "map": "BR13-SW(24.01)", "coord": "pdf-pt p1 x",
        "pxPerM": 7.1491,
        "scaleAssumed": True,
        "scaleAssumption": "兩個輪椅候車標記視為 1 號與 8 號月台門中心；假設八扇門等距，55.12×7/8=48.23 m。官方未提供兩門中心距離。",
        "platforms": [
            {"platform": "2", "towardLabel": "往動物園", "next": "BR12", "prev": "BR14", "travel": -1, "headZoneX": 770.05, "tailZoneX": 1114.85, "range": [643.3729, 1242.7000]},
            {"platform": "1", "towardLabel": "往南港展覽館", "next": "BR14", "prev": "BR12", "travel": 1, "headZoneX": 1114.85, "tailZoneX": 770.05, "range": [643.3729, 1242.7000]},
        ],
        "elevators": [
            {"x": 866.7, "serves": ["1", "2"], "label": "月台中央電梯（西側）"},
            {"x": 889.1, "serves": ["1", "2"], "label": "月台中央電梯（東側）"},
        ],
        "confidence": 0.82,
    },
}


def blue(color):
    return bool(color and color[0] < 0.15 and color[1] > 0.25 and color[2] > 0.5)


def red(color):
    return bool(color and color[0] > 0.78 and color[1] < 0.42 and color[2] < 0.42)


def yellow(color):
    return bool(color and color[0] > 0.88 and color[1] > 0.55 and color[2] < 0.28)


def drawing_signature(drawing):
    """將路徑幾何正規化，使不同縮放的相同圖示仍能比對。"""
    rect = drawing["rect"]
    width = max(rect.width, 1e-8)
    height = max(rect.height, 1e-8)
    signature = []
    for item in drawing["items"]:
        row = [item[0]]
        for value in item[1:]:
            if hasattr(value, "x"):
                coords = (value.x, value.y)
            elif hasattr(value, "x0"):
                coords = (value.x0, value.y0, value.x1, value.y1)
            elif isinstance(value, (int, float)):
                row.append(float(value))
                continue
            else:
                continue
            for index, coordinate in enumerate(coords):
                if index % 2 == 0:
                    row.append((coordinate - rect.x0) / width)
                else:
                    row.append((coordinate - rect.y0) / height)
        signature.append(row)
    return signature


def signatures_match(left, right, tolerance=0.003):
    if len(left) != len(right):
        return False
    for left_row, right_row in zip(left, right):
        if len(left_row) != len(right_row) or left_row[0] != right_row[0]:
            return False
        if any(abs(a - b) > tolerance for a, b in zip(left_row[1:], right_row[1:])):
            return False
    return True


def spans_for(page, predicate):
    return [
        span
        for block in page.get_text("dict")["blocks"]
        for line in block.get("lines", [])
        for span in line["spans"]
        if predicate(span["text"])
    ]


_OCR_CACHE = {}


def ocr_text_lines(page):
    """PDF 文字轉為向量路徑時，改從圖面辨識英文標籤。"""
    if not shutil.which("tesseract"):
        return []
    cache_key = (page.parent.name, page.number)
    if cache_key in _OCR_CACHE:
        return _OCR_CACHE[cache_key]
    pix = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
    completed = subprocess.run(
        ["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "11", "tsv"],
        input=pix.tobytes("png"),
        capture_output=True,
        check=False,
    )
    if completed.returncode:
        _OCR_CACHE[cache_key] = []
        return []
    rows = list(csv.DictReader(io.StringIO(completed.stdout.decode("utf-8", errors="replace")), delimiter="\t"))
    groups = {}
    for row in rows:
        word = (row.get("text") or "").strip()
        if not word:
            continue
        key = tuple(row.get(k) for k in ("page_num", "block_num", "par_num", "line_num"))
        groups.setdefault(key, []).append(row)
    lines = []
    for words in groups.values():
        text = " ".join((word.get("text") or "").strip() for word in words)
        scale = 2.0
        x0 = min(int(word["left"]) for word in words) / scale
        y0 = min(int(word["top"]) for word in words) / scale
        x1 = max(int(word["left"]) + int(word["width"]) for word in words) / scale
        y1 = max(int(word["top"]) + int(word["height"]) for word in words) / scale
        lines.append({"rect": fitz.Rect(x0, y0, x1, y1), "text": text, "ocr": True})
    _OCR_CACHE[cache_key] = lines
    return lines


def ocr_platform_labels(page):
    return [
        line for line in ocr_text_lines(page)
        if "platform" in line["text"].lower() and "level" in line["text"].lower()
    ]


def overlapping_groups(drawings):
    groups = []
    for drawing in drawings:
        box = fitz.Rect(drawing["rect"])
        touches = [index for index, group in enumerate(groups) if (group[0] & box).get_area() > 0]
        if not touches:
            groups.append([box, [drawing]])
            continue
        first = touches[0]
        groups[first][0] |= box
        groups[first][1].append(drawing)
        for index in reversed(touches[1:]):
            groups[first][0] |= groups[index][0]
            groups[first][1].extend(groups[index][1])
            groups.pop(index)
    return groups


def legend_template(page, phrase, color_test):
    matches = spans_for(page, lambda text: phrase in text)
    if not matches:
        ocr_lines = ocr_text_lines(page)
        if "候車位置" in phrase:
            matches = [line for line in ocr_lines if "waiting" in line["text"].lower() and "wheelchair" in line["text"].lower()]
        else:
            matches = [line for line in ocr_lines if "elevator" in line["text"].lower()]
        if not matches:
            return []
        span = max(matches, key=lambda item: item["rect"].y0)
        x0, y0, _x1, y1 = span["rect"]
    else:
        span = min(matches, key=lambda item: item["bbox"][1])
        x0, y0, _x1, y1 = span["bbox"]
    candidates = []
    for drawing in page.get_drawings():
        box = drawing["rect"]
        if not color_test(drawing.get("fill")):
            continue
        if x0 - 34 <= box.x0 and box.x1 <= x0 + 1.5 and y0 - 4 <= box.y0 <= y1 + 5:
            candidates.append(drawing)
    if not candidates:
        return []
    groups = overlapping_groups(candidates)
    chosen = min(groups, key=lambda group: abs(group[0].x1 - x0) + abs((group[0].y0 + group[0].y1) / 2 - (y0 + y1) / 2))
    return [drawing_signature(drawing) for drawing in chosen[1]]


def vector_templates():
    page = fitz.open(MAPS / f"{TEMPLATE_SID}.pdf")[0]
    return {
        "wheelchair": legend_template(page, "候車位置", blue),
        "elevator": legend_template(page, "無障礙電梯", blue),
    }


def matching_symbols(page, templates):
    drawings = page.get_drawings()
    result = {name: [] for name in templates}
    local_templates = {
        "wheelchair": legend_template(page, "候車位置", blue) or templates.get("wheelchair", []),
        "elevator": legend_template(page, "無障礙電梯", blue) or templates.get("elevator", []),
    }
    for name, template in local_templates.items():
        if not template:
            continue
        candidates = []
        for drawing in drawings:
            if not blue(drawing.get("fill")):
                continue
            signature = drawing_signature(drawing)
            if any(signatures_match(signature, reference) for reference in template):
                candidates.append(drawing)
        for box, members in overlapping_groups(candidates):
            # 圖例通常在頁面底部，不列為月台設施。
            if box.y0 > page.rect.height - 75:
                continue
            result[name].append({"rect": box, "drawings": members})
    return result


def red_dot_candidates(page):
    dots = []
    for drawing in page.get_drawings():
        color = drawing.get("fill")
        if not red(color) or len(drawing["items"]) != 4:
            continue
        box = drawing["rect"]
        if not (2.5 <= box.width <= 10 and 2.5 <= box.height <= 10):
            continue
        if not 0.72 <= box.width / box.height <= 1.38:
            continue
        dots.append({"x": (box.x0 + box.x1) / 2, "y": (box.y0 + box.y1) / 2, "r": max(box.width, box.height) / 2})
    return dots


def yellow_candidates(page):
    output = []
    for drawing in page.get_drawings():
        if not yellow(drawing.get("fill")):
            continue
        box = drawing["rect"]
        if box.width * box.height < 4500 or max(box.width, box.height) < 100:
            continue
        output.append(box)
    return output


def line_name_in(text, line_id):
    return any(name.lower() in text.lower() for name in LINE_NAMES[line_id])


def platform_labels(page, line_id):
    labels = []
    for span in spans_for(page, lambda text: "platform" in text.lower() or "月台層" in text):
        text = span["text"].strip()
        # 略過「To Platforms」等沒有指明行車方向的標籤。
        if "level" not in text.lower() and "月台層" not in text:
            continue
        labels.append({"rect": fitz.Rect(span["bbox"]), "text": text})
    labels.extend(ocr_platform_labels(page))
    specific = [label for label in labels if line_name_in(label["text"], line_id)]
    if specific:
        return specific
    return labels


def distance_between_rects(a, b):
    dx = max(a.x0 - b.x1, b.x0 - a.x1, 0)
    dy = max(a.y0 - b.y1, b.y0 - a.y1, 0)
    return math.hypot(dx, dy)


def text_blocks(page):
    return [
        {"rect": fitz.Rect(block[:4]), "text": " ".join(block[4].split())}
        for block in page.get_text("blocks")
        if len(block) > 4 and block[4].strip()
    ]


def platform_number(text):
    match = re.search(r"platform\s*([1-9])", text, re.IGNORECASE)
    if match:
        return match.group(1)
    match = re.search(r"([1-9])\s*月台", text)
    return match.group(1) if match else None


def block_normal_center(block, axis):
    rect = block["rect"]
    return (rect.y0 + rect.y1) / 2 if axis == "x" else (rect.x0 + rect.x1) / 2


def terminal_for_direction(text, line_id, station_id, routes, names):
    lowered = text.lower().replace("-", " ")
    found = set()
    for route in routes:
        if route["lineId"] != line_id or station_id not in route["stations"]:
            continue
        terminal = route["terminal"]
        aliases = [names.get(terminal, ""), *TERMINAL_ENGLISH.get(terminal, ())]
        for alias in aliases:
            if len(alias) >= 2 and alias.lower().replace("-", " ") in lowered:
                found.add(terminal)
    return next(iter(found)) if len(found) == 1 else None


def neighbors_for_terminal(line_id, station_id, terminal, routes):
    options = []
    for route in routes:
        if route["lineId"] != line_id or route["terminal"] != terminal or station_id not in route["stations"]:
            continue
        i = route["stations"].index(station_id)
        ahead = route["stations"][i + 1] if i + 1 < len(route["stations"]) else None
        behind = route["stations"][i - 1] if i else None
        if ahead is None:
            ahead = behind
        if behind is None:
            behind = ahead
        options.append((ahead, behind))
    unique = set(options)
    return next(iter(unique)) if len(unique) == 1 else None


def nearest_dot_targets(symbols, axis, platform_box, dots):
    targets = []
    for symbol in symbols:
        box = symbol["rect"]
        if box.width * box.height < 300:
            continue
        target = symbol_target(symbol, axis, platform_box, dots)
        if target:
            targets.append((symbol, target))
    return targets


def auto_measure(page, station, station_id, line_id, platform_box, symbols, dots, routes, station_names):
    """所有關鍵圖示都配對成功時，才建立高運量線資料。"""
    if line_id == "BR" or not platform_box:
        return None, "尚無法從該向量頁可靠定位月台範圍或列車門標記"
    axis = axis_for(platform_box)
    bounds = axis_bounds(platform_box, axis)
    span = bounds[1] - bounds[0]
    if span <= 0:
        return None, "月台縱向範圍無效"

    blocks = text_blocks(page)
    platform_rows = []
    for block in blocks:
        number = platform_number(block["text"])
        if number:
            platform_rows.append({**block, "platform": number})
    by_platform = {row["platform"]: row for row in platform_rows}
    if len(by_platform) < 2:
        return None, "圖上未能唯一讀出兩個月台編號"

    head_candidates = []
    for symbol, target in nearest_dot_targets(symbols["wheelchair"], axis, platform_box, dots):
        coord = target[axis]
        edge_distance = min(coord - bounds[0], bounds[1] - coord)
        if edge_distance > span * 0.25:
            continue
        normal = (symbol["rect"].y0 + symbol["rect"].y1) / 2 if axis == "x" else (symbol["rect"].x0 + symbol["rect"].x1) / 2
        row = min(platform_rows, key=lambda candidate: abs(block_normal_center(candidate, axis) - normal))
        head_candidates.append({"platform": row["platform"], "coord": coord, "symbol": symbol, "target": target})
    if len(head_candidates) != 2 or {item["platform"] for item in head_candidates} != {"1", "2"}:
        return None, "兩個月台的頭端候車標記沒有唯一配對"
    if abs(head_candidates[0]["coord"] - head_candidates[1]["coord"]) < span * 0.5:
        return None, "相反方向頭端標記未落在月台兩端，比例尺無法由圖校準"

    platform_data = []
    chosen_directions = {}
    direction_blocks = [b for b in blocks if ("to " in b["text"].lower() or "往" in b["text"]) and "platform" not in b["text"].lower()]
    for item in head_candidates:
        row = by_platform[item["platform"]]
        row_normal = block_normal_center(row, axis)
        matching = sorted(direction_blocks, key=lambda b: abs(block_normal_center(b, axis) - row_normal))
        terminal = None
        label = None
        for block in matching:
            matched_terminal = terminal_for_direction(block["text"], line_id, station_id, routes, station_names)
            if matched_terminal:
                terminal, label = matched_terminal, block["text"]
                break
        if not terminal:
            return None, f'月台 {item["platform"]} 的行車方向文字無法對應 TDX 路線'
        neighbors = neighbors_for_terminal(line_id, station_id, terminal, routes)
        if not neighbors:
            return None, f'月台 {item["platform"]} 的相鄰站在 TDX 路線中不唯一'
        next_id, prev_id = neighbors
        center = sum(bounds) / 2
        travel = 1 if item["coord"] > center else -1
        if (item["coord"] - center) * travel <= 0:
            return None, f'月台 {item["platform"]} 頭端位置方向不合理'
        platform_data.append({
            "platform": item["platform"],
            "towardLabel": "往" + station_names.get(terminal, terminal),
            "next": next_id,
            "prev": prev_id,
            "travel": travel,
            "headZoneX": round(item["coord"], 4),
            "range": [round(bounds[0], 4), round(bounds[1], 4)],
        })
        chosen_directions[item["platform"]] = (terminal, label)

    if platform_data[0]["travel"] == platform_data[1]["travel"]:
        return None, "兩個方向的頭端位置落在月台同一側，需人工確認"
    train_span = TRAIN_SPAN_M[line_id]
    px_per_m = abs(platform_data[0]["headZoneX"] - platform_data[1]["headZoneX"]) / train_span
    if not (0.5 <= px_per_m <= 30):
        return None, "由兩個頭端標記推算的比例尺超出合理範圍"

    elevator_targets = []
    for symbol, target in nearest_dot_targets(symbols["elevator"], axis, platform_box, dots):
        coord = target[axis]
        if not (bounds[0] - 15 <= coord <= bounds[1] + 15):
            continue
        normal = target["y" if axis == "x" else "x"]
        if any(abs(old["coord"] - coord) < 5 and abs(old["normal"] - normal) < 12 for old in elevator_targets):
            continue
        elevator_targets.append({"coord": coord, "normal": normal})
    if not elevator_targets:
        return None, "平台電梯圖示沒有可配對的月台紅色位置點"

    elevators = []
    row_centers = {
        row["platform"]: block_normal_center(row, axis)
        for row in platform_rows if row["platform"] in {"1", "2"}
    }
    for target in elevator_targets:
        distances = {platform: abs(target["normal"] - normal) for platform, normal in row_centers.items()}
        nearest = sorted(distances, key=distances.get)
        serves = [nearest[0]]
        if len(nearest) > 1 and distances[nearest[1]] <= 50:
            serves.append(nearest[1])
        elevators.append({"x": round(target["coord"], 4), "serves": sorted(serves), "label": "月台電梯"})
    covered = {platform for elevator in elevators for platform in elevator["serves"]}
    if not {"1", "2"}.issubset(covered):
        return None, "檢出的電梯沒有證據可服務兩個月台"

    title = re.search(rf'{re.escape(station_id)}-SW\(\d{{2}}\.\d{{2}}\)', page.get_text())
    record = {
        "sid": station["sid"],
        "name": station["name"],
        "map": title.group(0) if title else f"{station_id}-SW",
        "coord": f"pdf-pt p{page.number + 1} {axis}",
        "pxPerM": round(px_per_m, 4),
        "platforms": sorted(platform_data, key=lambda entry: int(entry["platform"])),
        "elevators": elevators,
    }
    return record, None


def choose_platform_box(page, line_id):
    boxes = yellow_candidates(page)
    labels = platform_labels(page, line_id)
    if not boxes or not labels:
        return None, "月台層標籤或長條黃色區域不足，無法定位月台範圍"
    ranked = []
    for box in boxes:
        aspect = max(box.width, box.height) / max(min(box.width, box.height), 1)
        if aspect < 2.2:
            continue
        for label in labels:
            dist = distance_between_rects(box, label["rect"])
            # 優先選擇靠近「月台層」標題的黃色長條區域。
            score = dist - min(math.log(max(box.width * box.height, 1)), 12) * 1.5
            ranked.append((score, box, label))
    if not ranked:
        return None, "未找到長條黃色月台候選"
    ranked.sort(key=lambda row: row[0])
    if len(ranked) > 1 and ranked[1][0] - ranked[0][0] < 5 and ranked[1][1] != ranked[0][1]:
        overlap = (ranked[1][1] & ranked[0][1]).get_area()
        smaller = min(ranked[1][1].get_area(), ranked[0][1].get_area())
        if smaller <= 0 or overlap / smaller < 0.8:
            return None, "多個黃色月台候選分數接近"
    return ranked[0][1], None


def axis_for(box):
    return "x" if box.width >= box.height else "y"


def axis_bounds(box, axis):
    return [box.x0, box.x1] if axis == "x" else [box.y0, box.y1]


def symbol_axis_bounds(symbol, axis):
    box = symbol["rect"]
    return [box.x0, box.x1] if axis == "x" else [box.y0, box.y1]


def symbol_target(symbol, axis, platform_box, dots):
    """沿月台長軸，將圖示配對到紅色引線終點。"""
    axis_lo, axis_hi = symbol_axis_bounds(symbol, axis)
    if axis == "x":
        platform_normal = (platform_box.y0, platform_box.y1)
    else:
        platform_normal = (platform_box.x0, platform_box.x1)
    symbol_box = symbol["rect"]
    symbol_normal_center = (symbol_box.y0 + symbol_box.y1) / 2 if axis == "x" else (symbol_box.x0 + symbol_box.x1) / 2
    ranked = []
    for dot in dots:
        along = dot[axis]
        normal = dot["y" if axis == "x" else "x"]
        along_gap = max(axis_lo - along, along - axis_hi, 0)
        normal_gap = max(platform_normal[0] - normal, normal - platform_normal[1], 0)
        if along_gap > max(8, (axis_hi - axis_lo) * 0.6) or normal_gap > 20:
            continue
        ranked.append((along_gap * 3 + abs(normal - symbol_normal_center), dot))
    if not ranked:
        return None
    ranked.sort(key=lambda row: row[0])
    return ranked[0][1]


def font(size=18):
    for path in ("/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/SFNS.ttf"):
        try:
            return ImageFont.truetype(path, size)
        except OSError:
            pass
    return ImageFont.load_default()


def make_overlay(pdf_path, page_number, sid, platform_box, symbols, dots, destination, measurement=None):
    doc = fitz.open(pdf_path)
    page = doc[page_number - 1]
    pix = page.get_pixmap(matrix=fitz.Matrix(1.35, 1.35), alpha=False)
    image = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    draw = ImageDraw.Draw(image, "RGBA")
    scale = 1.35
    if platform_box:
        box = [round(v * scale) for v in platform_box]
        draw.rectangle(box, outline=(255, 0, 220, 230), width=4)
        draw.text((box[0] + 4, box[1] + 4), "platform candidate", fill=(180, 0, 150, 255), font=font())
    for kind, entries in symbols.items():
        color = (0, 120, 255, 235) if kind == "wheelchair" else (0, 210, 170, 235)
        for symbol in entries:
            box = [round(v * scale) for v in symbol["rect"]]
            draw.rectangle(box, outline=color, width=4)
            dot = symbol.get("target")
            if dot:
                x, y = round(dot["x"] * scale), round(dot["y"] * scale)
                draw.ellipse((x - 8, y - 8, x + 8, y + 8), fill=(255, 40, 40, 240), outline=(255, 255, 255, 255), width=2)
                draw.text((x + 8, y - 18), f'{dot["x"]:.1f},{dot["y"]:.1f}', fill=(160, 0, 0, 255), font=font(15))
    if platform_box and measurement:
        x0, y0, x1, y1 = platform_box
        axis = measurement["coord"].split()[-1]
        normal = (y0 + y1) / 2 if axis == "x" else (x0 + x1) / 2
        def point_at(value):
            return (round(value * scale), round(normal * scale)) if axis == "x" else (round(normal * scale), round(value * scale))
        for platform in measurement["platforms"]:
            head = point_at(platform["headZoneX"])
            draw.ellipse((head[0] - 9, head[1] - 9, head[0] + 9, head[1] + 9), fill=(255, 0, 0, 240), outline=(255, 255, 255, 255), width=2)
            draw.text((head[0] + 8, head[1] - 20), f'P{platform["platform"]} head', fill=(160, 0, 0, 255), font=font(15))
            tail_value = platform.get("tailZoneX")
            if tail_value is None and "lineId" in platform:
                tail_value = platform["headZoneX"] - platform["travel"] * TRAIN_SPAN_M[platform["lineId"]] * measurement["pxPerM"]
            if tail_value is not None:
                tail = point_at(tail_value)
                draw.ellipse((tail[0] - 7, tail[1] - 7, tail[0] + 7, tail[1] + 7), fill=(0, 100, 255, 230), outline=(255, 255, 255, 255), width=2)
                draw.text((tail[0] + 7, tail[1] + 5), f'P{platform["platform"]} tail', fill=(0, 70, 160, 255), font=font(14))
        for elevator in measurement["elevators"]:
            pos = point_at(elevator["x"])
            draw.line((pos[0] - 9, pos[1], pos[0] + 9, pos[1]), fill=(0, 170, 0, 255), width=4)
            draw.line((pos[0], pos[1] - 9, pos[0], pos[1] + 9), fill=(0, 170, 0, 255), width=4)
            draw.text((pos[0] + 8, pos[1] + 8), "elevator", fill=(0, 110, 0, 255), font=font(14))
    destination.parent.mkdir(parents=True, exist_ok=True)
    image.save(destination, optimize=True)


def main():
    inventory = json.loads(INVENTORY.read_text())
    mrt = json.loads((ROOT / "data/taipei-mrt.json").read_text())
    route_data = mrt["routes"]
    station_names = {station_id: station["name"] for station in mrt["stations"] for station_id in station["ids"]}
    templates = vector_templates()
    result = {"stations": {}, "review": {}, "unmapped": []}
    debug = []
    for station in inventory:
        pdf_path = MAPS / f'{station["sid"]}.pdf'
        for station_id, page_number in station["platformPages"].items():
            line_id = next((line for line in sorted(LINE_NAMES, key=len, reverse=True) if station_id.startswith(line)), None)
            if line_id is None:
                result["unmapped"].append({"id": station_id, "reason": "無法由 TDX 站碼辨識路線"})
                continue
            page = fitz.open(pdf_path)[page_number - 1]
            if page.get_images():
                continue
            platform_box, platform_error = choose_platform_box(page, line_id)
            symbols = matching_symbols(page, templates)
            axis = axis_for(platform_box) if platform_box else None
            dots = red_dot_candidates(page)
            selected = {"wheelchair": [], "elevator": []}
            for kind, entries in symbols.items():
                for symbol in entries:
                    min_size = 12 if kind == "wheelchair" else 7
                    if platform_box and symbol["rect"].width >= min_size and symbol["rect"].height >= min_size:
                        symbol = dict(symbol)
                        symbol["target"] = symbol_target(symbol, axis, platform_box, dots)
                        if symbol["target"]:
                            selected[kind].append(symbol)
            # 每個向量月台頁都產生候選疊圖；實際檢視後才能標記 reviewed。
            overlay_rel = f'data/raw/mrt/maps/review/{station_id}.png'
            curated = CURATED.get(station_id)
            automatic = None
            automatic_error = None
            if not curated:
                automatic, automatic_error = auto_measure(page, station, station_id, line_id, platform_box, symbols, dots, route_data, station_names)
            measured = curated or automatic
            if measured:
                overlay_data = json.loads(json.dumps(measured))
                for platform in overlay_data["platforms"]:
                    platform["lineId"] = line_id
                make_overlay(pdf_path, page_number, station["sid"], platform_box, selected, dots, ROOT / overlay_rel, overlay_data)
                result["stations"][station_id] = {key: value for key, value in measured.items() if key != "confidence"}
                review_flags = (["scaleAssumed"] if curated.get("scaleAssumed") else []) if curated else ["自動量測疊圖待人工檢視"]
                confidence = measured.get("confidence", 0.78)
            else:
                make_overlay(pdf_path, page_number, station["sid"], platform_box, selected, dots, ROOT / overlay_rel)
                review_flags = ["未映射：需確認候車標記、電梯服務月台與方向"]
                confidence = 0.2 if platform_box else 0.0
                reason = automatic_error or platform_error or "候車標記或月台電梯尚未能從疊圖唯一配對"
                if line_id == "BR":
                    reason = "需確認該站圖上的頭／尾候車標記與8扇月台門位置；未能穩定配對"
                result["unmapped"].append({"id": station_id, "reason": reason})
            debug.append({
                "id": station_id,
                "sid": station["sid"],
                "name": station["name"],
                "page": page_number,
                "line": line_id,
                "axis": axis,
                "platformBox": list(platform_box) if platform_box else None,
                "platformError": platform_error,
                "wheelchairSymbols": [{"rect": list(s["rect"]), "target": s.get("target")} for s in selected["wheelchair"]],
                "elevatorSymbols": [{"rect": list(s["rect"]), "target": s.get("target")} for s in selected["elevator"]],
                "redDots": len(dots),
            })
            result["review"][station_id] = {
                "method": "manual" if curated else "auto",
                "reviewed": bool(curated),
                "overlay": overlay_rel,
                "flags": review_flags,
                "confidence": confidence,
            }
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(f'vector line pages: {len(debug)}')
    print(f'mapped: {len(result["stations"])}; unmapped: {len(result["unmapped"])}')
    print(f'wheelchair template components: {len(templates["wheelchair"])}, elevator template components: {len(templates["elevator"])}')
    print(f'candidate overlays: {sum(1 for row in debug if row["platformBox"])}')
    print(f'output: {OUTPUT.relative_to(ROOT)}')
    for row in debug:
        print(row["id"], row["axis"], row["platformBox"], "wheel", len(row["wheelchairSymbols"]), "lift", len(row["elevatorSymbols"]), "error", row["platformError"])


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""從臺北捷運點陣資訊圖產生候選疊圖及人工覆核的月台資料。

自動候選只用於定位；正式頭端和電梯座標必須列在人工分類表中。
Vision OCR 結果由本機 macOS Vision 產生，存於 data/raw/mrt/maps/vision-ocr.json。
"""

from __future__ import annotations

import argparse
import copy
import io
import json
from pathlib import Path
from typing import Any

import fitz
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont


ROOT = Path(__file__).resolve().parents[1]
MAP_DIR = ROOT / "data/raw/mrt/maps"
INVENTORY_PATH = MAP_DIR / "inventory.json"
OCR_PATH = MAP_DIR / "vision-ocr.json"
OUTPUT_PATH = ROOT / "data/raw/mrt/platform-parts/raster.json"
REVIEW_DIR = MAP_DIR / "review"
GOLD_PATH = ROOT / "data/mrt-platforms.json"

# 依候選圖上另一端的圖示人工分類；比較值會於候選產生後才從 gold 檔讀取。
GOLD_CLASSIFIED = {
    "R18": {"heads": {"1": 336, "2": 2724}, "elevators": [1518], "excluded": []},
    "R19": {"heads": {"1": 374, "2": 2260}, "elevators": [1321, 2648], "excluded": [{"coord": 2167, "reason": "紅線另一端是公用電話圖示。"}]},
    "R03": {"heads": {"1": 750, "2": 2138}, "elevators": [1470], "excluded": [{"coord": 692, "reason": "紅線另一端是公用電話圖示。"}, {"coord": 1359, "reason": "紅線另一端是公用電話圖示。"}, {"coord": 2196, "reason": "紅線另一端是公用電話圖示。"}]},
}

MAPPED_STATIONS = {
    "R09": {
        "name": "台大醫院",
        "sid": "050",
        "map": "R09-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 12.9645,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R10", "prev": "R08", "travel": 1, "headZoneX": 2126, "range": [225, 2213]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R08", "prev": "R10", "travel": -1, "headZoneX": 298, "range": [225, 2213]},
        ],
        "elevators": [{"x": 1897, "serves": ["1", "2"], "label": "月台電梯（往大廳）"}],
    },
    "R04": {
        "name": "信義安和",
        "sid": "101",
        "map": "R04-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 12.7163,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R05", "prev": "R03", "travel": -1, "headZoneX": 548, "range": [368, 2471]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R03", "prev": "R05", "travel": 1, "headZoneX": 2341, "range": [368, 2471]},
        ],
        "elevators": [{"x": 1274, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "R06": {
        "name": "大安森林公園",
        "sid": "103",
        "map": "R06-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 12.1773,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R07", "prev": "R05", "travel": -1, "headZoneX": 597, "range": [542, 2368]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R05", "prev": "R07", "travel": 1, "headZoneX": 2314, "range": [542, 2368]},
        ],
        "elevators": [{"x": 1455, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "O50": {
        "name": "三重國小",
        "sid": "178",
        "map": "O50-SW(26.09)",
        "coord": "image-px p1",
        "pxPerM": 7.0496,
        "platforms": [
            {"platform": "1", "towardLabel": "往蘆洲", "next": "O51", "prev": "O12", "travel": -1, "headZoneX": 207, "range": [178, 1230]},
            {"platform": "2", "towardLabel": "往南勢角", "next": "O12", "prev": "O51", "travel": 1, "headZoneX": 1201, "range": [178, 1230]},
        ],
        "elevators": [{"x": 703, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "O51": {
        "name": "三和國中",
        "sid": "177",
        "map": "O51-SW(25.08)",
        "coord": "image-px p1",
        "pxPerM": 7.227,
        "platforms": [
            {"platform": "1", "towardLabel": "往蘆洲", "next": "O52", "prev": "O50", "travel": -1, "headZoneX": 373, "range": [277, 1427]},
            {"platform": "2", "towardLabel": "往南勢角", "next": "O50", "prev": "O52", "travel": 1, "headZoneX": 1392, "range": [277, 1427]},
        ],
        "elevators": [{"x": 852, "serves": ["1", "2"], "label": "月台電梯（往大廳）"}],
    },
    "O53": {
        "name": "三民高中",
        "sid": "175",
        "map": "O53-SW(26.09)",
        "coord": "image-px p1",
        "pxPerM": 6.8794,
        "platforms": [
            {"platform": "1", "towardLabel": "往蘆洲", "next": "O54", "prev": "O52", "travel": -1, "headZoneX": 271, "range": [238, 1266]},
            {"platform": "2", "towardLabel": "往南勢角", "next": "O52", "prev": "O54", "travel": 1, "headZoneX": 1241, "range": [238, 1266]},
        ],
        "elevators": [{"x": 732, "serves": ["1", "2"], "label": "月台電梯（往大廳）"}],
    },
    "R12": {
        "name": "雙連",
        "sid": "054",
        "map": "R12-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 14.2128,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R13", "prev": "R11", "travel": -1, "headZoneX": 436, "range": [301, 2523]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R11", "prev": "R13", "travel": 1, "headZoneX": 2440, "range": [301, 2523]},
        ],
        "elevators": [{"x": 1405, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "R14": {
        "name": "圓山",
        "sid": "056",
        "map": "R14-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 12.1986,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R15", "prev": "R13", "travel": 1, "headZoneX": 2364, "range": [548, 2439]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R13", "prev": "R15", "travel": -1, "headZoneX": 644, "range": [548, 2439]},
        ],
        "elevators": [{"x": 1465, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "R15": {
        "name": "劍潭",
        "sid": "057",
        "map": "R15-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 14.0142,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R16", "prev": "R14", "travel": 1, "headZoneX": 2540, "range": [500, 2506]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R14", "prev": "R16", "travel": -1, "headZoneX": 564, "range": [500, 2506]},
        ],
        "elevators": [
            {"x": 1110, "serves": ["1", "2"], "label": "月台電梯（出口 2）"},
            {"x": 2028, "serves": ["1", "2"], "label": "月台電梯（出口 1、3）"},
        ],
    },
    "R16": {
        "name": "士林",
        "sid": "058",
        "map": "R16-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 18.0284,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R17", "prev": "R15", "travel": -1, "headZoneX": 284, "range": [208, 2900]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R15", "prev": "R17", "travel": 1, "headZoneX": 2826, "range": [208, 2900]},
        ],
        "elevators": [{"x": 1229, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "R20": {
        "name": "唭哩岸",
        "sid": "062",
        "map": "R20-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 17.2837,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R21", "prev": "R19", "travel": -1, "headZoneX": 330, "range": [228, 2868]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R19", "prev": "R21", "travel": 1, "headZoneX": 2767, "range": [228, 2868]},
        ],
        "elevators": [{"x": 1547, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
    "R21": {
        "name": "奇岩",
        "sid": "063",
        "map": "R21-SW(26.05)",
        "coord": "image-px p1",
        "pxPerM": 15.6241,
        "platforms": [
            {"platform": "1", "towardLabel": "往淡水", "next": "R22", "prev": "R20", "travel": -1, "headZoneX": 424, "range": [225, 2753]},
            {"platform": "2", "towardLabel": "往廣慈/奉天宮", "next": "R20", "prev": "R22", "travel": 1, "headZoneX": 2627, "range": [225, 2753]},
        ],
        "elevators": [{"x": 1491, "serves": ["1", "2"], "label": "月台中央電梯"}],
    },
}

# 只有檢視過最終資料疊圖的站碼才放進此集合。
REVIEWED_DATA_STATIONS: set[str] = {
    "R03", "R04", "R06", "R09", "R12", "R14", "R15", "R16", "R18", "R19", "R20", "R21",
    "O50", "O51", "O53",
}

LINE_TERMS = {
    "R": ("tamsui-xinyi", "淡水信義", "淡水線", "tamsui"),
    "G": ("songshan-xindian", "松山新店", "新店線", "songshan-xindian"),
    "O": ("zhonghe-xinlu", "中和新蘆", "新蘆線", "中和線"),
    "BL": ("bannan", "板南線", "ban-nan"),
    "BR": ("wenhu", "文湖線", "wen-hu"),
    "Y": ("circular", "環狀線", "環状線"),
}


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def get_native_image(document: fitz.Document, page_number: int) -> tuple[Image.Image, str]:
    page = document[page_number]
    images = page.get_images(full=True)
    if not images:
        raise ValueError(f"page {page_number + 1} has no embedded raster image")
    largest = max(images, key=lambda item: item[2] * item[3])
    if largest[2] < 1000 or largest[3] < 500:
        # 有些 PDF 只有頁首點陣圖，月台圖本身是向量物件；整頁轉圖才有用。
        pixmap = page.get_pixmap(matrix=fitz.Matrix(2, 2), alpha=False)
        return Image.frombytes("RGB", (pixmap.width, pixmap.height), pixmap.samples), f"pdf-render-px p{page_number + 1}"
    payload = document.extract_image(largest[0])["image"]
    return Image.open(io.BytesIO(payload)).convert("RGB"), f"image-px p{page_number + 1}"


def line_matches(text: str, line_id: str) -> bool:
    upper = line_id.rstrip("0123456789A")
    terms = LINE_TERMS.get(upper, ())
    normalized = text.casefold().replace(" ", "")
    return any(term.casefold().replace(" ", "") in normalized for term in terms)


def platform_label(texts: list[dict[str, Any]], line_id: str) -> dict[str, Any] | None:
    candidates = [
        row
        for row in texts
        if "platform level" in row["text"].casefold() or "月台層" in row["text"] or "月台层" in row["text"]
    ]
    if not candidates:
        return None
    matching = [row for row in candidates if line_matches(row["text"], line_id)]
    if matching:
        return max(matching, key=lambda row: row["bbox"][3])

    # 中英文標題通常上下相鄰，先把同一個圖面標題合併，再處理同頁多層。
    clusters: list[list[dict[str, Any]]] = []
    for row in sorted(candidates, key=lambda item: item["bbox"][1]):
        x, y, width, height = row["bbox"]
        cx, cy = x + width / 2, y + height / 2
        match = None
        for cluster in clusters:
            x2, y2, w2, h2 = cluster[0]["bbox"]
            if abs(cx - (x2 + w2 / 2)) < 0.2 and abs(cy - (y2 + h2 / 2)) < 0.06:
                match = cluster
                break
        if match is not None:
            match.append(row)
        else:
            clusters.append([row])
    if not clusters:
        return None
    if len(clusters) == 1:
        return max(clusters[0], key=lambda row: row["bbox"][3])
    # 同頁多線／多月台層而 OCR 無線名時，不替線別猜選哪一層。
    if len(clusters) > 1:
        return None
    return None


def projection_bands(projection: np.ndarray, threshold: int, gap: int = 4) -> list[tuple[int, int]]:
    indices = np.flatnonzero(projection > threshold)
    groups: list[list[int]] = []
    for index in indices.tolist():
        if not groups or index > groups[-1][-1] + gap:
            groups.append([index])
        else:
            groups[-1].append(index)
    return [(group[0], group[-1]) for group in groups if group[-1] - group[0] >= 5]


def choose_platform_band(
    yellow: np.ndarray,
    label: dict[str, Any] | None,
) -> tuple[str, tuple[int, int] | None, tuple[int, int] | None, float]:
    height, width = yellow.shape
    row_projection = yellow.sum(axis=1)
    column_projection = yellow.sum(axis=0)
    horizontal_peak = float(row_projection.max(initial=0)) / max(width, 1)
    vertical_peak = float(column_projection.max(initial=0)) / max(height, 1)
    axis = "x" if horizontal_peak >= vertical_peak else "y"
    strength = max(horizontal_peak, vertical_peak)

    if axis == "x":
        bands = projection_bands(row_projection, max(30, int(width * 0.08)))
        if not bands:
            return axis, None, None, strength
        if label:
            y, h = label["bbox"][1], label["bbox"][3]
            target = 1 - (y + h / 2)
            band = min(bands, key=lambda item: abs((sum(item) / 2) / height - target))
        else:
            band = max(bands, key=lambda item: row_projection[item[0] : item[1] + 1].max())
        mask = yellow[max(0, band[0] - 4) : min(height, band[1] + 5), :]
        indices = np.flatnonzero(mask.sum(axis=0) > 0)
        span = (int(indices[0]), int(indices[-1])) if indices.size else None
    else:
        bands = projection_bands(column_projection, max(30, int(height * 0.08)))
        if not bands:
            return axis, None, None, strength
        if label:
            x, w, _ = label["bbox"][0], label["bbox"][2], label["bbox"][3]
            target = x + w / 2
            band = min(bands, key=lambda item: abs((sum(item) / 2) / width - target))
        else:
            band = max(bands, key=lambda item: column_projection[item[0] : item[1] + 1].max())
        mask = yellow[:, max(0, band[0] - 4) : min(width, band[1] + 5)]
        indices = np.flatnonzero(mask.sum(axis=1) > 0)
        span = (int(indices[0]), int(indices[-1])) if indices.size else None
    return axis, band, span, strength


def local_peaks(values: np.ndarray, minimum: int, separation: int = 18) -> list[tuple[int, int]]:
    if values.size == 0:
        return []
    kernel = np.ones(7, dtype=np.int32)
    smooth = np.convolve(values.astype(np.int32), kernel, mode="same")
    candidates = [
        index
        for index in range(1, len(smooth) - 1)
        if smooth[index] >= minimum and smooth[index] >= smooth[index - 1] and smooth[index] > smooth[index + 1]
    ]
    chosen: list[int] = []
    for index in sorted(candidates, key=lambda item: int(smooth[item]), reverse=True):
        if all(abs(index - other) >= separation for other in chosen):
            chosen.append(index)
    return sorted(((index, int(smooth[index])) for index in chosen), key=lambda item: item[0])


def red_components(mask: np.ndarray) -> list[tuple[int, int, int, int, int, float, float]]:
    """以逐列連通區合併紅色引線；回傳外框、像素數與加權中心。"""
    height, _ = mask.shape
    parent: list[int] = []
    rows: list[tuple[int, int, int, int, int, float]] = []
    previous: list[tuple[int, int, int, int, int, float]] = []

    def root(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(first: int, second: int) -> None:
        first, second = root(first), root(second)
        if first != second:
            parent[second] = first

    for y in range(height):
        xs = np.flatnonzero(mask[y])
        current: list[tuple[int, int, int, int, int, float]] = []
        if xs.size:
            cuts = np.where(np.diff(xs) > 1)[0] + 1
            for segment in np.split(xs, cuts):
                x0, x1 = int(segment[0]), int(segment[-1])
                index = len(parent)
                count = len(segment)
                total_x = float((x0 + x1) * count / 2)
                parent.append(index)
                current.append((x0, x1, index, y, count, total_x))
                for px0, px1, pindex, _py, _count, _sx in previous:
                    if px1 + 1 >= x0 and x1 + 1 >= px0:
                        union(index, pindex)
        rows.extend(current)
        previous = current

    merged: dict[int, list[float]] = {}
    for x0, x1, index, y, count, sum_x in rows:
        label = root(index)
        if label not in merged:
            merged[label] = [x0, y, x1, y, count, sum_x, y * count]
        else:
            item = merged[label]
            item[0] = min(item[0], x0)
            item[1] = min(item[1], y)
            item[2] = max(item[2], x1)
            item[3] = max(item[3], y)
            item[4] += count
            item[5] += sum_x
            item[6] += y * count
    return [
        (int(v[0]), int(v[1]), int(v[2]), int(v[3]), int(v[4]), v[5] / v[4], v[6] / v[4])
        for v in merged.values()
    ]


def candidate_points(
    red: np.ndarray,
    axis: str,
    band: tuple[int, int] | None,
    span: tuple[int, int] | None,
) -> list[dict[str, int]]:
    if band is None or span is None:
        return []
    lo, hi = span
    candidates: list[tuple[int, int]] = []
    for x0, y0, x1, y1, area, center_x, center_y in red_components(red):
        box_width, box_height = x1 - x0 + 1, y1 - y0 + 1
        point_like = box_width <= 18 and box_height <= 18 and area >= 24
        # 轉彎引線的整體外框可能很寬；若端點落在月台帶，直接只取端點附近像素。
        if axis == "x" and y0 <= band[1] + 8 and y1 >= band[0] - 8:
            ry0, ry1 = max(y0, band[0] - 8), min(y1, band[1] + 8)
            local = red[ry0 : ry1 + 1, x0 : x1 + 1]
            local_x = np.flatnonzero(local.sum(axis=0) > 0)
            if local_x.size and int(local_x[-1] - local_x[0]) <= 30:
                candidates.append((round(x0 + float(np.median(local_x))), area))
                continue
        if axis == "y" and x0 <= band[1] + 8 and x1 >= band[0] - 8:
            rx0, rx1 = max(x0, band[0] - 8), min(x1, band[1] + 8)
            local = red[y0 : y1 + 1, rx0 : rx1 + 1]
            local_y = np.flatnonzero(local.sum(axis=1) > 0)
            if local_y.size and int(local_y[-1] - local_y[0]) <= 30:
                candidates.append((round(y0 + float(np.median(local_y))), area))
                continue
        if axis == "x":
            near_band = max(band[0] - y1, y0 - band[1], 0) <= 125
            along = center_x
            leader = box_width <= 28 and box_height >= 20
            if not point_like and not leader:
                continue
        else:
            near_band = max(band[0] - x1, x0 - band[1], 0) <= 125
            along = center_y
            leader = box_height <= 28 and box_width >= 20
            if not point_like and not leader:
                continue
        if near_band and lo - 12 <= along <= hi + 12 and (area >= 16 or point_like):
            coordinate = along
            if not point_like:
                # 折線引線的整體中心會偏離月台端點；只量最靠近月台帶的紅色像素。
                if axis == "x":
                    if y0 <= band[1] and y1 >= band[0]:
                        ry0, ry1 = max(y0, band[0] - 4), min(y1, band[1] + 4)
                    elif y1 < band[0]:
                        ry0, ry1 = max(y0, y1 - 8), y1
                    else:
                        ry0, ry1 = y0, min(y1, y0 + 8)
                    local = red[ry0 : ry1 + 1, x0 : x1 + 1]
                    local_x = np.flatnonzero(local.sum(axis=0) > 0)
                    if local_x.size:
                        coordinate = x0 + float(np.median(local_x))
                else:
                    if x0 <= band[1] and x1 >= band[0]:
                        rx0, rx1 = max(x0, band[0] - 4), min(x1, band[1] + 4)
                    elif x1 < band[0]:
                        rx0, rx1 = max(x0, x1 - 8), x1
                    else:
                        rx0, rx1 = x0, min(x1, x0 + 8)
                    local = red[y0 : y1 + 1, rx0 : rx1 + 1]
                    local_y = np.flatnonzero(local.sum(axis=1) > 0)
                    if local_y.size:
                        coordinate = y0 + float(np.median(local_y))
            candidates.append((round(coordinate), area))

    # 一條引線有時被抗鋸齒切成相鄰元件；合併距離很近的座標。
    merged: list[list[int]] = []
    for coord, strength in sorted(candidates):
        if merged and coord - merged[-1][1] <= 12:
            merged[-1][1] = coord
            merged[-1][2] += strength
        else:
            merged.append([coord, coord, strength])
    return [
        {"coord": (group[0] + group[1]) // 2, "strength": group[2]}
        for group in merged
    ]


def red_dot_candidates(
    rgb: np.ndarray,
    axis: str,
    band: tuple[int, int] | None,
    span: tuple[int, int] | None,
) -> list[dict[str, int]]:
    """以 5×5 侵蝕去除細引線，保留圖上較厚的紅色終點圓點。"""
    if band is None or span is None:
        return []
    red = (rgb[:, :, 0] > 190) & (rgb[:, :, 1] < 95) & (rgb[:, :, 2] < 95)
    binary = Image.fromarray(red.astype(np.uint8) * 255).filter(ImageFilter.MinFilter(5))
    eroded = np.asarray(binary) > 0
    height, width = eroded.shape
    if axis == "x":
        y0, y1 = max(0, band[0] - 80), min(height, band[1] + 20)
        sub = eroded[y0:y1, max(0, span[0]) : min(width, span[1] + 1)]
        ys, xs = np.where(sub)
        coords = xs + max(0, span[0])
        cross = ys + y0
    else:
        x0, x1 = max(0, band[0] - 80), min(width, band[1] + 20)
        sub = eroded[max(0, span[0]) : min(height, span[1] + 1), x0:x1]
        ys, xs = np.where(sub)
        coords = ys + max(0, span[0])
        cross = xs + x0
    if not len(coords):
        return []

    order = np.argsort(coords)
    groups: list[list[int]] = []
    for index in order.tolist():
        coord = int(coords[index])
        if not groups or coord - int(coords[groups[-1][-1]]) > 10:
            groups.append([index])
        else:
            groups[-1].append(index)
    return [
        {
            "coord": int(round(float(np.median(coords[group])))),
            "strength": len(group),
            "crossCoord": int(round(float(np.median(cross[group])))),
            "source": "eroded-red-dot",
        }
        for group in groups
    ]


def combine_candidates(
    line_points: list[dict[str, int]],
    dot_points: list[dict[str, int]],
) -> list[dict[str, int]]:
    merged: list[dict[str, int]] = []
    used_lines: set[int] = set()
    for dot in dot_points:
        nearest = min(
            ((abs(dot["coord"] - line["coord"]), index) for index, line in enumerate(line_points)),
            default=(10_000, -1),
        )
        item = dict(dot)
        if nearest[0] <= 10:
            used_lines.add(nearest[1])
            item["source"] = "eroded-red-dot+line"
            item["lineCoord"] = line_points[nearest[1]]["coord"]
        merged.append(item)
    for index, point in enumerate(line_points):
        if index not in used_lines and all(abs(point["coord"] - other["coord"]) > 10 for other in merged):
            merged.append({**point, "source": "line-endpoint"})
    return sorted(merged, key=lambda point: point["coord"])


def compare_gold(station_candidates: dict[str, Any]) -> dict[str, Any]:
    baseline = load_json(GOLD_PATH)["stations"]
    audits: dict[str, Any] = {}
    for station_id, measured in GOLD_CLASSIFIED.items():
        existing = baseline[station_id]
        candidate_coords = [point["coord"] for point in station_candidates.get(station_id, {}).get("redCandidates", [])]
        platform_expected = {platform["platform"]: platform["headZoneX"] for platform in existing["platforms"]}
        head_rows = []
        for platform_id, coord in measured["heads"].items():
            expected = platform_expected[platform_id]
            delta = coord - expected
            head_rows.append({"platform": platform_id, "measured": coord, "gold": expected, "deltaPx": delta, "within5Px": abs(delta) <= 5})
        elevator_expected = sorted(elevator["x"] for elevator in existing["elevators"])
        elevator_measured = sorted(measured["elevators"])
        elevator_rows = []
        for measured_coord, expected_coord in zip(elevator_measured, elevator_expected):
            delta = measured_coord - expected_coord
            elevator_rows.append({"measured": measured_coord, "gold": expected_coord, "deltaPx": delta, "within5Px": abs(delta) <= 5})
        audits[station_id] = {
            "coord": station_candidates.get(station_id, {}).get("coord"),
            "heads": head_rows,
            "elevators": elevator_rows,
            "excludedByIconReview": measured["excluded"],
            "allWithin5Px": all(row["within5Px"] for row in head_rows + elevator_rows),
            "allRedCandidates": candidate_coords,
            "goldChanged": False,
        }
    return {
        "strictBlind": False,
        "note": "候選偵測沒有把 gold 座標當輸入；但本分支的對話上下文已列出 gold 數字，因此這是獨立量測後的比較，不宣稱是真正盲測。",
        "tolerancePx": 5,
        "stations": audits,
    }


def font(size: int) -> ImageFont.ImageFont:
    for candidate in (
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        try:
            return ImageFont.truetype(candidate, size=size)
        except OSError:
            continue
    return ImageFont.load_default()


def render_overlay(
    image: Image.Image,
    axis: str,
    band: tuple[int, int] | None,
    span: tuple[int, int] | None,
    points: list[dict[str, int]],
    output_path: Path,
    final_station: dict[str, Any] | None = None,
    train_span_m: float = 141,
) -> None:
    canvas = image.convert("RGBA")
    layer = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(layer, "RGBA")
    width, height = image.size
    label_font = font(18)
    if band and span:
        draw.rectangle((12, 12, min(width - 1, 900), 50), fill=(255, 255, 255, 220))
        draw.text((20, 18), f"MRT platform ROI: axis={axis}, band={band}, range={span}", font=label_font, fill=(20, 20, 20, 255))
    dot_points = [point for point in points if point.get("source", "").startswith("eroded-red-dot")]
    line_points = [point for point in points if point not in dot_points]
    if final_station is not None:
        dot_points = []
        line_points = []
    if axis == "x" and band and span:
        draw.rectangle((span[0], band[0], span[1], band[1]), outline=(0, 255, 80, 230), width=4)
        draw.rectangle((span[0], max(0, band[0] - 18), span[1], min(height, band[1] + 18)), fill=(0, 255, 80, 30))
        for n, point in enumerate(line_points, 1):
            x = point["coord"]
            y = (band[0] + band[1]) // 2
            draw.line((x, band[0] - 18, x, band[1] + 18), fill=(0, 180, 255, 220), width=3)
            draw.rectangle((x - 6, y - 6, x + 6, y + 6), outline=(0, 80, 180, 255), width=3)
            draw.text((x + 7, y + 6), f"L{n}:{x}", font=label_font, fill=(0, 65, 170, 255), stroke_width=2, stroke_fill=(255, 255, 255, 240))
        for n, point in enumerate(dot_points, 1):
            x = point["coord"]
            y = point.get("crossCoord", (band[0] + band[1]) // 2)
            draw.ellipse((x - 8, y - 8, x + 8, y + 8), fill=(240, 0, 220, 220), outline=(100, 0, 100, 255), width=2)
            draw.text((x + 8, y + 7), f"D{n}:{x}", font=label_font, fill=(130, 0, 130, 255), stroke_width=2, stroke_fill=(255, 255, 255, 240))
    elif axis == "y" and band and span:
        draw.rectangle((band[0], span[0], band[1], span[1]), outline=(0, 255, 80, 230), width=4)
        draw.rectangle((max(0, band[0] - 18), span[0], min(width, band[1] + 18), span[1]), fill=(0, 255, 80, 30))
        for n, point in enumerate(line_points, 1):
            y = point["coord"]
            x = (band[0] + band[1]) // 2
            draw.line((band[0] - 18, y, band[1] + 18, y), fill=(0, 180, 255, 220), width=3)
            draw.rectangle((x - 6, y - 6, x + 6, y + 6), outline=(0, 80, 180, 255), width=3)
            draw.text((x + 8, y + 6), f"L{n}:{y}", font=label_font, fill=(0, 65, 170, 255), stroke_width=2, stroke_fill=(255, 255, 255, 240))
        for n, point in enumerate(dot_points, 1):
            y = point["coord"]
            x = point.get("crossCoord", (band[0] + band[1]) // 2)
            draw.ellipse((x - 8, y - 8, x + 8, y + 8), fill=(240, 0, 220, 220), outline=(100, 0, 100, 255), width=2)
            draw.text((x + 8, y + 7), f"D{n}:{y}", font=label_font, fill=(130, 0, 130, 255), stroke_width=2, stroke_fill=(255, 255, 255, 240))

    if final_station is not None and band and span:
        for platform_index, platform in enumerate(final_station["platforms"]):
            head = platform["headZoneX"]
            tail = platform.get("tailZoneX", head - platform["travel"] * train_span_m * final_station["pxPerM"])
            direction_end = ((span[0] + span[1]) // 2) + platform["travel"] * max(35, min(120, (span[1] - span[0]) // 6))
            offset = -14 if platform_index % 2 == 0 else 14
            if axis == "x":
                y = (band[0] + band[1]) // 2
                marker_y = y + offset
                for x, color, prefix in ((head, (0, 150, 30, 245), "H"), (tail, (245, 125, 0, 245), "T")):
                    x = int(round(x))
                    draw.line((x, band[0] - 24, x, band[1] + 24), fill=color, width=5)
                    draw.ellipse((x - 11, marker_y - 11, x + 11, marker_y + 11), fill=color, outline=(255, 255, 255, 255), width=2)
                    draw.text((x + 12, marker_y + 10), f"{prefix}{platform['platform']}:{x}", font=label_font, fill=color, stroke_width=2, stroke_fill=(255, 255, 255, 255))
                center = (span[0] + span[1]) // 2
                draw.line((center, marker_y, direction_end, marker_y), fill=(255, 255, 255, 255), width=7)
                draw.line((center, marker_y, direction_end, marker_y), fill=(20, 90, 220, 255), width=4)
                tip = direction_end
                sign = 1 if platform["travel"] > 0 else -1
                draw.polygon([(tip, marker_y), (tip - sign * 18, marker_y - 12), (tip - sign * 18, marker_y + 12)], fill=(20, 90, 220, 255))
                draw.text((center - 40, marker_y - 30), platform["towardLabel"], font=label_font, fill=(20, 60, 150, 255), stroke_width=2, stroke_fill=(255, 255, 255, 255))
            else:
                x = (band[0] + band[1]) // 2
                marker_x = x + offset
                for y, color, prefix in ((head, (0, 150, 30, 245), "H"), (tail, (245, 125, 0, 245), "T")):
                    y = int(round(y))
                    draw.line((band[0] - 24, y, band[1] + 24, y), fill=color, width=5)
                    draw.ellipse((marker_x - 11, y - 11, marker_x + 11, y + 11), fill=color, outline=(255, 255, 255, 255), width=2)
                    draw.text((marker_x + 12, y + 10), f"{prefix}{platform['platform']}:{y}", font=label_font, fill=color, stroke_width=2, stroke_fill=(255, 255, 255, 255))
                center = (span[0] + span[1]) // 2
                draw.line((marker_x, center, marker_x, direction_end), fill=(255, 255, 255, 255), width=7)
                draw.line((marker_x, center, marker_x, direction_end), fill=(20, 90, 220, 255), width=4)
                sign = 1 if platform["travel"] > 0 else -1
                draw.polygon([(marker_x, direction_end), (marker_x - 12, direction_end - sign * 18), (marker_x + 12, direction_end - sign * 18)], fill=(20, 90, 220, 255))
        for elevator in final_station["elevators"]:
            coord = int(round(elevator["x"]))
            if axis == "x":
                y = (band[0] + band[1]) // 2
                draw.line((coord, band[0] - 24, coord, band[1] + 24), fill=(0, 100, 240, 240), width=5)
                draw.rectangle((coord - 12, y - 12, coord + 12, y + 12), fill=(0, 100, 240, 245), outline=(255, 255, 255, 255), width=2)
                draw.text((coord + 13, y + 26), f"E:{coord} {','.join(elevator['serves'])}", font=label_font, fill=(0, 75, 180, 255), stroke_width=2, stroke_fill=(255, 255, 255, 255))
            else:
                x = (band[0] + band[1]) // 2
                draw.line((band[0] - 24, coord, band[1] + 24, coord), fill=(0, 100, 240, 240), width=5)
                draw.rectangle((x - 12, coord - 12, x + 12, coord + 12), fill=(0, 100, 240, 245), outline=(255, 255, 255, 255), width=2)
                draw.text((x + 13, coord - 28), f"E:{coord} {','.join(elevator['serves'])}", font=label_font, fill=(0, 75, 180, 255), stroke_width=2, stroke_fill=(255, 255, 255, 255))
    Image.alpha_composite(canvas, layer).convert("RGB").save(output_path, optimize=True)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ocr-json", type=Path, default=OCR_PATH)
    parser.add_argument("--stations", nargs="*", help="只處理指定的 TDX 站碼，例如 R19 或 G16")
    args = parser.parse_args()

    inventory = load_json(INVENTORY_PATH)
    ocr_rows = load_json(args.ocr_json) if args.ocr_json.exists() else []
    ocr = {row["file"]: row.get("texts", []) for row in ocr_rows}
    wanted = set(args.stations or [])
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REVIEW_DIR.mkdir(parents=True, exist_ok=True)

    station_candidates: dict[str, Any] = {}
    review: dict[str, Any] = {}
    unmapped: list[dict[str, str]] = []
    raster_ids: set[str] = set()

    for station in inventory:
        if not any(page["type"] == "raster" for page in station["pages"]):
            continue
        pdf_path = MAP_DIR / f"{station['sid']}.pdf"
        document = fitz.open(pdf_path)
        for station_id in station["ids"]:
            if wanted and station_id not in wanted:
                continue
            raster_ids.add(station_id)
            page_number = station["platformPages"][station_id] - 1
            image, coord_type = get_native_image(document, page_number)
            rgb = np.asarray(image)
            yellow = (
                (rgb[:, :, 0] > 235)
                & (rgb[:, :, 1] > 160)
                & (rgb[:, :, 1] < 240)
                & (rgb[:, :, 2] < 90)
            )
            red = (rgb[:, :, 0] > 190) & (rgb[:, :, 1] < 80) & (rgb[:, :, 2] < 80)
            line_id = station_id.rstrip("0123456789A")
            label = platform_label(ocr.get(f"{station['sid']}-p{page_number + 1}.jpg", []), line_id)
            axis, band, span, strength = choose_platform_band(yellow, label)
            line_points = candidate_points(red, axis, band, span)
            dot_points = red_dot_candidates(rgb, axis, band, span)
            points = combine_candidates(line_points, dot_points)
            flags: list[str] = []
            if not label:
                flags.append("platform-label-unmatched-or-missing")
            if strength < 0.45:
                flags.append("platform-axis-weak-or-diagonal")
            if len(points) < 2:
                flags.append("fewer-than-two-red-position-candidates")
            if len(station["ids"]) > 1:
                flags.append("transfer-map-needs-line-specific-confirmation")
            overlay = REVIEW_DIR / f"{station_id}.png"
            render_overlay(image, axis, band, span, points, overlay)

            confidence = min(0.65, 0.2 + strength * 0.4 + (0.1 if label else 0) + (0.08 if len(points) >= 2 else 0))
            station_candidates[station_id] = {
                "name": station["name"],
                "sid": station["sid"],
                "lineId": line_id,
                "page": page_number + 1,
                "coord": coord_type,
                "axis": axis,
                "yellowBand": list(band) if band else None,
                "range": list(span) if span else None,
                "redCandidates": points,
                "platformLabel": label["text"] if label else None,
                "flags": flags,
            }
            review[station_id] = {
                "method": "auto",
                "reviewed": False,
                "candidateViewed": station_id in GOLD_CLASSIFIED or station_id in MAPPED_STATIONS,
                "overlay": str(overlay.relative_to(ROOT)),
                "flags": flags,
                "confidence": round(confidence, 2),
            }
            reasons = ["紅色點與直線候選尚未依另一端藍色圖示分出輪椅區、月台電梯及其他設施。"]
            if "platform-label-unmatched-or-missing" in flags:
                reasons.append("OCR 未能唯一配對月台層標籤，黃色範圍僅供定位。")
            if "platform-axis-weak-or-diagonal" in flags:
                reasons.append("月台黃色帶斜向或水平／垂直投影不明顯，座標軸尚未確認。")
            if "transfer-map-needs-line-specific-confirmation" in flags:
                reasons.append("同頁有多條路線，尚未確認此 TDX 站碼對應的月台圖。")
            if "fewer-than-two-red-position-candidates" in flags:
                reasons.append("紅色位置候選少於兩個，無法配對兩個方向的頭端位置。")
            if station_id not in GOLD_CLASSIFIED and station_id not in MAPPED_STATIONS:
                unmapped.append({
                    "id": station_id,
                    "reason": "".join(reasons),
                })
        document.close()

    baseline_stations = load_json(GOLD_PATH)["stations"]
    mrt_data = load_json(ROOT / "data/taipei-mrt.json")
    station_results: dict[str, Any] = {}
    for station_id in GOLD_CLASSIFIED:
        if station_id not in station_candidates:
            continue
        entry = copy.deepcopy(baseline_stations[station_id])
        candidate = station_candidates[station_id]
        entry["coord"] = candidate["coord"]
        for platform in entry["platforms"]:
            platform["range"] = candidate["range"]
        station_results[station_id] = entry
    for station_id, entry in MAPPED_STATIONS.items():
        if station_id in station_candidates:
            station_results[station_id] = copy.deepcopy(entry)

    # 正式資料站改畫頭尾車廂、電梯與方向；其餘站保留候選點疊圖。
    inventory_by_id = {
        station_id: station
        for station in inventory
        if any(page["type"] == "raster" for page in station["pages"])
        for station_id in station["ids"]
    }
    for station_id, entry in station_results.items():
        station = inventory_by_id[station_id]
        page_number = station["platformPages"][station_id] - 1
        document = fitz.open(MAP_DIR / f"{station['sid']}.pdf")
        image, _coord_type = get_native_image(document, page_number)
        candidate = station_candidates[station_id]
        line_id = candidate["lineId"]
        train_span = mrt_data["lines"][line_id]["trainSpanM"]
        render_overlay(
            image,
            candidate["axis"],
            tuple(candidate["yellowBand"]) if candidate["yellowBand"] else None,
            tuple(candidate["range"]) if candidate["range"] else None,
            candidate["redCandidates"],
            REVIEW_DIR / f"{station_id}.png",
            final_station=entry,
            train_span_m=train_span,
        )
        review[station_id].update({
            "method": "manual" if station_id in MAPPED_STATIONS else "manual-gold-preserved",
            "reviewed": station_id in REVIEWED_DATA_STATIONS,
            "candidateViewed": True,
            "flags": [],
            "confidence": 0.9 if station_id in MAPPED_STATIONS else 1.0,
        })
        document.close()

    result = {
        "stations": station_results,
        "candidates": station_candidates,
        "review": review,
        "unmapped": unmapped,
        "goldAudit": compare_gold(station_candidates),
    }
    OUTPUT_PATH.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"raster TDX IDs processed: {len(raster_ids)}")
    print(f"candidate overlays: {len(review)}")
    print(f"reviewed overlays: {sum(item['reviewed'] for item in review.values())}")
    print(f"currently unmapped: {len(unmapped)}")
    print(f"result: {OUTPUT_PATH.relative_to(ROOT)}")
    print(f"review directory: {REVIEW_DIR.relative_to(ROOT)}")
    for station_id, item in station_candidates.items():
        coords = ",".join(str(point["coord"]) for point in item["redCandidates"])
        print(f"{station_id} {item['sid']} p{item['page']} axis={item['axis']} range={item['range']} red=[{coords}] flags={','.join(item['flags']) or '-'}")


if __name__ == "__main__":
    main()

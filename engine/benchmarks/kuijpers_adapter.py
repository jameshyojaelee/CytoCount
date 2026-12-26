"""Adapter for the public Kuijpers et al. (2023) Trypan Blue dataset (CC BY-NC 4.0).

Source: https://doi.org/10.4121/21695819 (4TU.ResearchData article 21695819).
All downloaded archives and extracted images live strictly outside the git repository
under ~/.cache/cytocount-benchmarks/kuijpers2023.

Dataset layout (verified against 4TU archive MD5 57292c6915806613e353ca43a49168e4):
  - Hand-annotated XML subset (60 images total, 1024x768 RGB, Pascal VOC XML boxes):
      * Train set: 46 images + 46 XMLs (Alive, Dead, Aggregate)
      * Validation set: 14 images + 14 XMLs (Alive, Dead, Aggregate)
  - HEK test set (52 images, mostly 2080x1544 RGB, manual counts in S1 Table.xlsx)
  - Insect test set (122 images in Test set matched in S1 Table.xlsx: 66 Hi5 + 56 Sf9,
    2080x1544 RGB; 1 extra unannotated TIFF in folder is excluded from scored manifest)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from PIL import Image
import numpy as np
from scipy.ndimage import gaussian_filter1d, rotate

REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_ROOT = REPO_ROOT / "engine"
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))
BENCH_ROOT = Path(__file__).resolve().parent
if str(BENCH_ROOT) not in sys.path:
    sys.path.insert(0, str(BENCH_ROOT))

from tri_engine_runner import (  # noqa: E402
    DEFAULT_CV_CORE_JS,
    SWIFT_IOS_MAX_DIM,
    aggregate_engine_rows,
    run_tri_engine,
)

ARTICLE_API_URL = "https://data.4tu.nl/v2/articles/21695819"
DEFAULT_CACHE_DIR = Path.home() / ".cache" / "cytocount-benchmarks" / "kuijpers2023"
ZIP_FILENAME = "kuijpers2023_supplemental.zip"
EXPECTED_MD5 = "57292c6915806613e353ca43a49168e4"
MIN_FREE_BYTES = 4 * 1024 * 1024 * 1024  # 4 GiB headroom for zip + extracted files

# Measured directly from the Kuijpers 2023 archive:
# - Ruled 1024x768 10x frames (Burker-Turk / Neubauer 50 um sub-squares = 42.1-44.8 px,
#   250 um major pitch = 210.5-224 px): 0.842 px/um (range 0.84-0.90 px/um).
# - Unruled 1024x768 frames with burned-in 100 um scale bar (90 px): 0.900 px/um.
# - Native 2080x1544 Olympus UC30 10x frames (ruled 250 um major pitch = 426.6 px):
#   1.706 px/um (matches 0.842 * 2080 / 1024 = 1.710 px/um within 0.2%).
BASE_PX_PER_UM_1024 = 0.842
UNRULED_PX_PER_UM_1024 = 0.900
NATIVE_2080_PX_PER_UM = 1.706
IMAGE_EXTS = (".tif", ".tiff", ".jpeg", ".jpg", ".png")
DATE_PREFIX_RE = re.compile(r"^(20\d{2})(\d{2})(\d{2})\b")
XML_NAMESPACE = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


# --------------------------------------------------------------------------- download & verification


def fetch_4tu_file_info(api_url: str = ARTICLE_API_URL) -> Dict[str, Any]:
    req = urllib.request.Request(api_url, headers={"Accept": "application/json", "User-Agent": "CytoCount-Validator/2.8"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        meta = json.loads(resp.read().decode("utf-8"))
    files = meta.get("files") or []
    if not files:
        raise RuntimeError(f"No files returned by 4TU API at {api_url}")
    entry = files[0]
    return {
        "name": entry.get("name"),
        "size": int(entry.get("size") or 0),
        "download_url": entry["download_url"],
        "computed_md5": entry.get("computed_md5") or EXPECTED_MD5,
        "license": (meta.get("license") or {}).get("name", "CC BY-NC 4.0"),
        "citation": meta.get("citation", ""),
    }


def compute_md5(path: Path, chunk_size: int = 1024 * 1024) -> str:
    h = hashlib.md5()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def ensure_not_inside_repo(cache_dir: Path) -> None:
    resolved_cache = cache_dir.resolve()
    resolved_repo = REPO_ROOT.resolve()
    try:
        resolved_cache.relative_to(resolved_repo)
    except ValueError:
        return
    raise ValueError(
        f"Refusing to download or store Kuijpers dataset inside git repo ({resolved_cache} is inside {resolved_repo})"
    )


def download_and_extract(
    cache_dir: Path = DEFAULT_CACHE_DIR,
    force_extract: bool = False,
) -> Dict[str, Any]:
    """Resumable download + MD5 verification + extraction into cache_dir."""
    ensure_not_inside_repo(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    zip_path = cache_dir / ZIP_FILENAME
    extract_dir = cache_dir / "extracted"

    usage = shutil.disk_usage(cache_dir)
    if usage.free < MIN_FREE_BYTES and not zip_path.exists():
        raise RuntimeError(
            f"Insufficient free disk space at {cache_dir}: "
            f"{usage.free / (1024**3):.2f} GiB free, need >= {MIN_FREE_BYTES / (1024**3):.1f} GiB"
        )

    info = fetch_4tu_file_info()
    expected_size = info["size"]
    expected_md5 = info["computed_md5"]

    existing = zip_path.stat().st_size if zip_path.exists() else 0
    if existing > expected_size > 0:
        zip_path.unlink()
        existing = 0

    if existing < expected_size or expected_size == 0:
        headers = {"User-Agent": "CytoCount-Validator/2.8"}
        mode = "wb"
        if existing > 0:
            headers["Range"] = f"bytes={existing}-"
            mode = "ab"
        req = urllib.request.Request(info["download_url"], headers=headers)
        with urllib.request.urlopen(req, timeout=60) as resp:
            status = getattr(resp, "status", 200)
            if existing > 0 and status != 206:
                mode = "wb"
                existing = 0
            with zip_path.open(mode) as out:
                downloaded = existing
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    downloaded += len(chunk)

    actual_md5 = compute_md5(zip_path)
    md5_ok = actual_md5.lower() == expected_md5.lower()
    if not md5_ok:
        raise RuntimeError(f"MD5 mismatch for {zip_path}: got {actual_md5}, expected {expected_md5}")

    repo_dir = find_dataset_root(cache_dir)
    if force_extract or repo_dir is None:
        extract_dir.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(extract_dir)
        repo_dir = find_dataset_root(cache_dir)

    return {
        "cache_dir": str(cache_dir),
        "zip_path": str(zip_path),
        "zip_bytes": zip_path.stat().st_size,
        "md5": actual_md5,
        "md5_verified": md5_ok,
        "dataset_root": str(repo_dir) if repo_dir else None,
        "license": info["license"],
    }


def find_dataset_root(cache_dir: Path) -> Optional[Path]:
    candidates = [
        cache_dir / "extracted" / "4TU repository",
        cache_dir / "4TU repository",
        cache_dir / "extracted",
        cache_dir,
    ]
    for c in candidates:
        if (c / "Train set").is_dir() and (c / "Validation set").is_dir():
            return c
    return None


# --------------------------------------------------------------------------- parsing XML & S1 Table.xlsx


def _extract_date_from_name(name: str) -> Optional[str]:
    m = DATE_PREFIX_RE.match(name)
    if not m:
        return None
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"


def detect_ruling_geometry(img_path: Path) -> Dict[str, Any]:
    """Detect straight chamber rulings at any tilt angle via thin-line rotated median projections.

    Median projection across an axis suppresses circular cells while preserving straight
    hemocytometer rulings; thin-line bandpass filtering + autocorrelation separates periodic
    chamber lines (ac >= 0.35) from dense unruled cell monolayers (ac <= 0.25).
    """
    with Image.open(img_path) as raw:
        im = raw.convert("L")
        w, h = im.size
        scale = 384.0 / max(1, w)
        nw, nh = max(64, int(round(w * scale))), max(64, int(round(h * scale)))
        arr = np.asarray(im.resize((nw, nh), Image.Resampling.BILINEAR), dtype=np.float32)

    s = min(nw, nh)
    y0, x0 = (nh - s) // 2, (nw - s) // 2
    sq = arr[y0 : y0 + s, x0 : x0 + s]
    inner = max(32, int(s * 0.70))
    m0 = (s - inner) // 2

    def eval_angle(ang: float) -> Tuple[float, float, float]:
        rot = sq if ang == 0.0 else rotate(sq, ang, reshape=False, order=1)
        crop = rot[m0 : m0 + inner, m0 : m0 + inner]
        px = np.median(crop, axis=0)
        py = np.median(crop, axis=1)
        hpx = px - gaussian_filter1d(px, sigma=3.0)
        hpy = py - gaussian_filter1d(py, sigma=3.0)

        def axis_ac(hp: np.ndarray) -> Tuple[float, float, float]:
            p99 = float(np.percentile(np.abs(hp), 99))
            if p99 < 1.0:
                return 0.0, p99, 0.0
            p = hp - float(np.mean(hp))
            denom = float(np.dot(p, p))
            if denom < 1e-4:
                return 0.0, p99, 0.0
            ac = np.correlate(p, p, mode="full")[len(p) - 1 :] / denom
            lo, hi = 10, min(len(ac) - 1, int(inner * 0.65))
            if hi <= lo + 1:
                return 0.0, p99, 0.0
            peaks = [(k, float(ac[k])) for k in range(lo, hi) if ac[k] > ac[k - 1] and ac[k] >= ac[k + 1]]
            if not peaks:
                return 0.0, p99, 0.0
            k, v = max(peaks, key=lambda t: t[1])
            return v, p99, k / scale

        acx, ampx, lx = axis_ac(hpx)
        acy, ampy, ly = axis_ac(hpy)
        if acx >= acy:
            return acx, ampx, lx
        return acy, ampy, ly

    best_ac, best_amp, best_lag, best_ang = 0.0, 0.0, 0.0, 0.0
    for ang in range(0, 90, 3):
        ac, amp, lag = eval_angle(float(ang))
        if ac > best_ac:
            best_ac, best_amp, best_lag, best_ang = ac, amp, lag, float(ang)

    for ang in np.arange(best_ang - 2.0, best_ang + 2.5, 1.0):
        a = float(ang) % 90.0
        ac, amp, lag = eval_angle(a)
        if ac > best_ac:
            best_ac, best_amp, best_lag, best_ang = ac, amp, lag, a

    has_rulings = bool(best_ac >= 0.35 and best_amp >= 1.0)
    return {
        "has_rulings": has_rulings,
        "ruling_ac": round(best_ac, 3),
        "ruling_amp": round(best_amp, 2),
        "ruling_lag_px": round(best_lag, 1),
        "ruling_angle_deg": round(best_ang, 1),
    }


def _estimate_px_per_um(
    img_name: str,
    width: int,
    height: int,
    base_1024: float = BASE_PX_PER_UM_1024,
    has_rulings: bool = False,
) -> float:
    lower = img_name.lower()
    if width >= 1800:
        # Native 2080x1544 Olympus UC30 10x capture (ruled pitch = 426.6 px / 250 um = 1.706 px/um)
        scale = (NATIVE_2080_PX_PER_UM if abs(base_1024 - BASE_PX_PER_UM_1024) < 1e-6 else base_1024 * (width / 1024.0))
        if " 4x " in lower or "_4x" in lower:
            return round(scale * 0.4, 4)
        return round(scale, 4)
    if width == 1024 and height == 768:
        if not has_rulings and abs(base_1024 - BASE_PX_PER_UM_1024) < 1e-6:
            # Unruled 1024x768 captures include burned-in 100 um = 90 px scale bar (0.900 px/um)
            return UNRULED_PX_PER_UM_1024
        return round(base_1024, 4)
    # Cropped native UC30 frames in HEK test set (e.g., 1696x898 or 851x697 with "crop" in name)
    if "crop" in lower or width > 1024:
        return round(
            NATIVE_2080_PX_PER_UM if abs(base_1024 - BASE_PX_PER_UM_1024) < 1e-6 else base_1024 * (2080.0 / 1024.0),
            4,
        )
    return round(base_1024, 4)


def parse_voc_xml(xml_path: Path, include_aggregates: bool = False) -> Dict[str, Any]:
    tree = ET.parse(xml_path)
    root = tree.getroot()
    sz = root.find("size")
    width = int(sz.findtext("width", "0")) if sz is not None else 0
    height = int(sz.findtext("height", "0")) if sz is not None else 0

    cells: List[Dict[str, Any]] = []
    class_counts: Counter[str] = Counter()

    for obj in root.findall("object"):
        raw_name = (obj.findtext("name") or "").strip()
        norm = raw_name.lower()
        class_counts[raw_name] += 1

        if norm in ("alive", "live"):
            is_live = True
        elif norm == "dead":
            is_live = False
        elif norm == "aggregate":
            if not include_aggregates:
                continue
            is_live = True
        else:
            continue

        bb = obj.find("bndbox")
        if bb is None:
            continue
        xmin = float(bb.findtext("xmin", "0"))
        ymin = float(bb.findtext("ymin", "0"))
        xmax = float(bb.findtext("xmax", "0"))
        ymax = float(bb.findtext("ymax", "0"))
        cx = 0.5 * (xmin + xmax)
        cy = 0.5 * (ymin + ymax)
        r = 0.25 * (max(1.0, xmax - xmin) + max(1.0, ymax - ymin))
        cells.append(
            {
                "x": round(cx, 2),
                "y": round(cy, 2),
                "radius_px": round(r, 2),
                "is_live": is_live,
                "bbox": [round(xmin, 1), round(ymin, 1), round(xmax, 1), round(ymax, 1)],
                "label": raw_name,
            }
        )

    live = sum(1 for c in cells if c["is_live"])
    dead = sum(1 for c in cells if not c["is_live"])
    total = live + dead
    viab = round(100.0 * live / total, 2) if total > 0 else None

    return {
        "width": width,
        "height": height,
        "total": total,
        "live": live,
        "dead": dead,
        "viability_percent": viab,
        "aggregate_count": int(class_counts.get("Aggregate", 0)),
        "raw_class_counts": dict(class_counts),
        "cells": cells,
    }


def parse_s1_table_xlsx(xlsx_path: Path) -> Dict[str, Dict[str, Dict[str, Any]]]:
    """Parse manual Alive/Dead counts per image from S1 Table.xlsx using stdlib only.

    Returns mapping: subset_key -> filename -> {alive_counts: [...], dead_counts: [...], live, dead, total, viability_percent}.
    """
    out: Dict[str, Dict[str, Dict[str, List[int]]]] = {
        "hek_test": defaultdict(lambda: {"alive": [], "dead": []}),
        "insect_test_hi5": defaultdict(lambda: {"alive": [], "dead": []}),
        "insect_test_sf9": defaultdict(lambda: {"alive": [], "dead": []}),
    }

    with zipfile.ZipFile(xlsx_path, "r") as zf:
        sst: List[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            sroot = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in sroot.findall("m:si", XML_NAMESPACE):
                sst.append("".join(t.text or "" for t in si.findall(".//m:t", XML_NAMESPACE)))

        wb = ET.fromstring(zf.read("xl/workbook.xml"))
        rels = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
        rel_map = {r.attrib["Id"]: r.attrib["Target"] for r in rels}

        for sheet in wb.findall(".//m:sheet", XML_NAMESPACE):
            sname = sheet.attrib["name"]
            rid = sheet.attrib.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
            if not rid or rid not in rel_map:
                continue

            if "HEK" in sname:
                target_key = "hek_test"
            elif "Hi5" in sname:
                target_key = "insect_test_hi5"
            elif "Sf9" in sname:
                target_key = "insect_test_sf9"
            else:
                continue

            target_xml = "xl/" + rel_map[rid].lstrip("/")
            root = ET.fromstring(zf.read(target_xml))
            for row in root.findall(".//m:sheetData/m:row", XML_NAMESPACE):
                vals: Dict[str, str] = {}
                for cell in row.findall("m:c", XML_NAMESPACE):
                    col = "".join(ch for ch in cell.attrib["r"] if ch.isalpha())
                    v = cell.find("m:v", XML_NAMESPACE)
                    if v is None or v.text is None:
                        vals[col] = ""
                    elif cell.attrib.get("t") == "s":
                        vals[col] = sst[int(v.text)]
                    else:
                        vals[col] = v.text
                if not vals.get("B", "").strip().isdigit():
                    continue
                fname = vals.get("C", "").strip()
                if not fname:
                    continue
                # Column H = Alive Total manual count, Column Q = Dead Total manual count
                alive_raw = vals.get("H", "").strip()
                dead_raw = vals.get("Q", "").strip()
                alive_n = int(round(float(alive_raw))) if alive_raw else 0
                dead_n = int(round(float(dead_raw))) if dead_raw else 0
                out[target_key][fname]["alive"].append(alive_n)
                out[target_key][fname]["dead"].append(dead_n)

    resolved: Dict[str, Dict[str, Dict[str, Any]]] = {}
    for subset_key, files_map in out.items():
        resolved[subset_key] = {}
        for fname, counts in files_map.items():
            live = int(round(sum(counts["alive"]) / max(1, len(counts["alive"]))))
            dead = int(round(sum(counts["dead"]) / max(1, len(counts["dead"]))))
            total = live + dead
            viab = round(100.0 * live / total, 2) if total > 0 else None
            resolved[subset_key][fname] = {
                "total": total,
                "live": live,
                "dead": dead,
                "viability_percent": viab,
                "annotator_live_counts": counts["alive"],
                "annotator_dead_counts": counts["dead"],
            }
    return resolved


# --------------------------------------------------------------------------- manifest builder & inspector


def build_kuijpers_manifest(
    cache_dir: Path = DEFAULT_CACHE_DIR,
    subsets: Optional[Sequence[str]] = None,
    base_px_per_um: float = BASE_PX_PER_UM_1024,
    include_aggregates: bool = False,
    detect_rulings: bool = True,
) -> Dict[str, Any]:
    root = find_dataset_root(cache_dir)
    if root is None:
        raise FileNotFoundError(
            f"Kuijpers 2023 dataset not found under {cache_dir}. Run `kuijpers_adapter.py --download` first."
        )

    wanted = set(subsets) if subsets else {
        "hand_annotated_train",
        "hand_annotated_val",
        "hek_test",
        "insect_test_hi5",
        "insect_test_sf9",
    }
    # Expand shorthand subset aliases
    if "hand_annotated" in wanted:
        wanted.update({"hand_annotated_train", "hand_annotated_val"})
    if "insect_test" in wanted:
        wanted.update({"insect_test_hi5", "insect_test_sf9"})

    entries: List[Dict[str, Any]] = []
    stats: Dict[str, Any] = {}

    # 1) 60 hand-annotated Train (46) + Validation (14) images with Pascal VOC XML bounding boxes
    for folder_name, subset_key in (("Train set", "hand_annotated_train"), ("Validation set", "hand_annotated_val")):
        folder = root / folder_name
        xml_files = sorted(folder.glob("*.xml"))
        sub_classes: Counter[str] = Counter()
        sub_dims: Counter[str] = Counter()
        ruled_count = 0
        count_added = 0

        for xp in xml_files:
            img_path: Optional[Path] = None
            for ext in IMAGE_EXTS:
                cand = folder / f"{xp.stem}{ext}"
                if cand.exists():
                    img_path = cand
                    break
            if img_path is None:
                continue

            with Image.open(img_path) as im:
                w, h = im.size
            gt = parse_voc_xml(xp, include_aggregates=include_aggregates)
            for k, v in gt["raw_class_counts"].items():
                sub_classes[k] += v
            sub_dims[f"{w}x{h}"] += 1

            ruling_info = detect_ruling_geometry(img_path) if (detect_rulings and subset_key in wanted) else {
                "has_rulings": False,
                "ruling_ac": 0.0,
                "ruling_amp": 0.0,
                "ruling_lag_px": 0.0,
                "ruling_angle_deg": 0.0,
            }
            has_rulings = bool(ruling_info["has_rulings"])
            if has_rulings:
                ruled_count += 1

            px_um = _estimate_px_per_um(img_path.name, w, h, base_1024=base_px_per_um, has_rulings=has_rulings)
            if subset_key in wanted:
                entry_params: Dict[str, Any] = {
                    "grid_mode": "free_fov",
                    "manual_px_per_micron": px_um,
                    "enable_grid_suppression": has_rulings,
                    "auto_deskew": False,
                    "dilution_factor": 2.0,
                }
                if has_rulings:
                    entry_params["chamber_type"] = "burker_turk"
                entries.append(
                    {
                        "id": f"{subset_key}/{img_path.stem}",
                        "path": str(img_path.resolve()),
                        "subset": subset_key,
                        "group": "hand_annotated",
                        "date": _extract_date_from_name(img_path.name),
                        "width": w,
                        "height": h,
                        "px_per_micron": px_um,
                        "has_rulings": has_rulings,
                        "ruling_geometry": ruling_info,
                        "match_scope": "all",
                        "params": entry_params,
                        "ground_truth": {
                            "total": gt["total"],
                            "live": gt["live"],
                            "dead": gt["dead"],
                            "viability_percent": gt["viability_percent"],
                            "aggregate_count": gt["aggregate_count"],
                            "cells": gt["cells"],
                        },
                    }
                )
                count_added += 1

        stats[subset_key] = {
            "images_on_disk": len(xml_files),
            "images_in_manifest": count_added,
            "ruled_images": ruled_count,
            "annotation_type": "pascal_voc_xml_bboxes",
            "dimensions": dict(sub_dims),
            "raw_xml_classes": dict(sub_classes),
        }

    # 2) 52 HEK test images + 122 Insect test images (66 Hi5 + 56 Sf9) from S1 Table.xlsx
    xlsx_path = root / "S1 Table.xlsx"
    excel_gt = parse_s1_table_xlsx(xlsx_path) if xlsx_path.exists() else {}

    test_mappings = [
        ("HEK test set", "hek_test", "hek_test"),
        ("Test set", "insect_test_hi5", "insect_test"),
        ("Test set", "insect_test_sf9", "insect_test"),
    ]
    for folder_name, subset_key, group_name in test_mappings:
        folder = root / folder_name
        gt_map = excel_gt.get(subset_key, {})
        sub_dims = Counter()
        ruled_count = 0
        count_added = 0
        total_live = 0
        total_dead = 0

        for fname in sorted(gt_map.keys()):
            img_path = folder / fname
            if not img_path.exists():
                continue
            with Image.open(img_path) as im:
                w, h = im.size
            sub_dims[f"{w}x{h}"] += 1
            gt = gt_map[fname]
            total_live += gt["live"]
            total_dead += gt["dead"]

            ruling_info = detect_ruling_geometry(img_path) if (detect_rulings and subset_key in wanted) else {
                "has_rulings": False,
                "ruling_ac": 0.0,
                "ruling_amp": 0.0,
                "ruling_lag_px": 0.0,
                "ruling_angle_deg": 0.0,
            }
            has_rulings = bool(ruling_info["has_rulings"])
            if has_rulings:
                ruled_count += 1

            px_um = _estimate_px_per_um(img_path.name, w, h, base_1024=base_px_per_um, has_rulings=has_rulings)
            if subset_key in wanted:
                entry_params = {
                    "grid_mode": "free_fov",
                    "manual_px_per_micron": px_um,
                    "enable_grid_suppression": has_rulings,
                    "auto_deskew": False,
                    "dilution_factor": 2.0,
                }
                if has_rulings:
                    entry_params["chamber_type"] = "burker_turk"
                entries.append(
                    {
                        "id": f"{subset_key}/{img_path.stem}",
                        "path": str(img_path.resolve()),
                        "subset": subset_key,
                        "group": group_name,
                        "date": _extract_date_from_name(img_path.name),
                        "width": w,
                        "height": h,
                        "px_per_micron": px_um,
                        "has_rulings": has_rulings,
                        "ruling_geometry": ruling_info,
                        "match_scope": "all",
                        "params": entry_params,
                        "ground_truth": {
                            "total": gt["total"],
                            "live": gt["live"],
                            "dead": gt["dead"],
                            "viability_percent": gt["viability_percent"],
                        },
                    }
                )
                count_added += 1

        stats[subset_key] = {
            "images_with_excel_gt": len(gt_map),
            "images_in_manifest": count_added,
            "ruled_images": ruled_count,
            "annotation_type": "s1_table_xlsx_manual_counts",
            "dimensions": dict(sub_dims),
            "manual_live_sum": total_live,
            "manual_dead_sum": total_dead,
        }

    return {
        "dataset": "Kuijpers et al. (2023) Trypan Blue",
        "doi": "https://doi.org/10.4121/21695819",
        "license": "CC BY-NC 4.0",
        "cache_dir": str(cache_dir),
        "dataset_root": str(root),
        "base_px_per_um_1024": base_px_per_um,
        "include_aggregates": include_aggregates,
        "subset_stats": stats,
        "entries": entries,
    }


def summarize_kuijpers_report(tri_report: Dict[str, Any]) -> Dict[str, Any]:
    """Build clean per-subset summary highlighting live recall, dead recall, viability bias/MAE, and F1."""
    out: Dict[str, Any] = {}
    for eng, eng_data in tri_report.get("engines", {}).items():
        rows = eng_data.get("per_image", [])
        groups: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
        for r in rows:
            sub = str(r.get("subset") or "unknown")
            groups[sub].append(r)
            if sub.startswith("hand_annotated_"):
                groups["hand_annotated_all"].append(r)
            elif sub.startswith("insect_test_"):
                groups["insect_test_all"].append(r)

        eng_subsets: Dict[str, Any] = {}
        for gname in sorted(groups.keys()):
            agg = aggregate_engine_rows(groups[gname])
            eng_subsets[gname] = {
                "n_images": agg.get("n_images", 0),
                "macro_f1": agg.get("macro_f1"),
                "micro_f1": agg.get("micro_f1"),
                "macro_live_recall": agg.get("macro_live_recall"),
                "macro_dead_recall": agg.get("macro_dead_recall"),
                "micro_live_recall": agg.get("micro_live_recall"),
                "micro_dead_recall": agg.get("micro_dead_recall"),
                "matched_viability_acc": agg.get("matched_viability_acc"),
                "slide_viability_bias_pp": agg.get("slide_viability_bias_pp"),
                "slide_viability_mae_pp": agg.get("slide_viability_mae_pp"),
                "count_bias_pct_mean": agg.get("count_bias_pct_mean"),
                "mape_pct": agg.get("mape_pct"),
                "silent_failure_rate": agg.get("silent_failure_rate"),
            }
        out[eng] = eng_subsets
    return out


def format_kuijpers_summary(kuijpers_summary: Dict[str, Any]) -> str:
    lines: List[str] = ["Kuijpers 2023 Subset Summary:"]
    for eng, subsets in kuijpers_summary.items():
        lines.append(f"  Engine: {eng}")
        for sname, s in subsets.items():
            f1_s = f"{s['macro_f1'] * 100:.1f}%" if s.get("macro_f1") is not None else "n/a"
            lr_s = f"{s['macro_live_recall'] * 100:.1f}%" if s.get("macro_live_recall") is not None else "n/a"
            dr_s = f"{s['macro_dead_recall'] * 100:.1f}%" if s.get("macro_dead_recall") is not None else "n/a"
            vb_s = f"{s['slide_viability_bias_pp']:+.1f}pp" if s.get("slide_viability_bias_pp") is not None else "n/a"
            vm_s = f"{s['slide_viability_mae_pp']:.1f}pp" if s.get("slide_viability_mae_pp") is not None else "n/a"
            cb_s = f"{s['count_bias_pct_mean']:+.1f}%" if s.get("count_bias_pct_mean") is not None else "n/a"
            mp_s = f"{s['mape_pct']:.1f}%" if s.get("mape_pct") is not None else "n/a"
            lines.append(
                f"    {sname:<22} n={s['n_images']:>3} | F1={f1_s:>6} | LiveRec={lr_s:>6} | "
                f"DeadRec={dr_s:>6} | ViabBias={vb_s:>7} | ViabMAE={vm_s:>6} | CountBias={cb_s:>7} | MAPE={mp_s:>6}"
            )
    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Kuijpers 2023 Trypan Blue dataset adapter for CytoCount.")
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=DEFAULT_CACHE_DIR,
        help=f"External local cache directory (default: {DEFAULT_CACHE_DIR}).",
    )
    parser.add_argument("--download", action="store_true", help="Download (resumable), verify MD5, and extract dataset.")
    parser.add_argument("--inspect", action="store_true", help="Inspect dataset subsets, labels, and dimensions.")
    parser.add_argument("--build-manifest", action="store_true", help="Build and save manifest JSON in cache dir.")
    parser.add_argument("--manifest-out", type=Path, default=None, help="Optional custom output path for manifest JSON.")
    parser.add_argument(
        "--subsets",
        default="hand_annotated,hek_test,insect_test",
        help="Comma-separated subsets: hand_annotated, hand_annotated_train, hand_annotated_val, hek_test, insect_test, insect_test_hi5, insect_test_sf9.",
    )
    parser.add_argument("--limit", type=int, default=None, help="Optional max images per subset for quick runs.")
    parser.add_argument(
        "--base-px-per-um",
        type=float,
        default=BASE_PX_PER_UM_1024,
        help=f"Reference scale (px/um) at 1024 px width (default: {BASE_PX_PER_UM_1024}).",
    )
    parser.add_argument("--include-aggregates", action="store_true", help="Include XML 'Aggregate' boxes in hand-annotated GT.")
    parser.add_argument(
        "--no-detect-rulings",
        action="store_true",
        help="Skip per-image ruling detection (sets enable_grid_suppression=False on all entries).",
    )
    parser.add_argument("--run", action="store_true", help="Run tri_engine_runner.py on the selected subsets.")
    parser.add_argument("--engines", default="python,js,swift", help="Engines for --run (default: python,js,swift).")
    parser.add_argument("--js-both", action="store_true", help="Run both native js and 1600px js_1600.")
    parser.add_argument("--swift-cli", type=Path, default=None, help="Explicit path to CytoCountCLI binary.")
    parser.add_argument("--redact-names", action="store_true", help="Anonymize image IDs in output report.")
    parser.add_argument("--output", "-o", type=Path, default=None, help="Optional path to save full JSON benchmark report.")
    args = parser.parse_args(argv)

    ensure_not_inside_repo(args.cache_dir)

    if args.download:
        dl = download_and_extract(args.cache_dir)
        print(json.dumps(dl, indent=2))

    subset_list = [s.strip() for s in args.subsets.split(",") if s.strip()]
    need_manifest = args.inspect or args.build_manifest or args.run or (not args.download)
    if not need_manifest:
        return 0

    manifest = build_kuijpers_manifest(
        cache_dir=args.cache_dir,
        subsets=subset_list,
        base_px_per_um=args.base_px_per_um,
        include_aggregates=args.include_aggregates,
        detect_rulings=not args.no_detect_rulings,
    )

    if args.inspect or (not args.build_manifest and not args.run):
        summary_view = {
            "dataset": manifest["dataset"],
            "doi": manifest["doi"],
            "license": manifest["license"],
            "dataset_root": manifest["dataset_root"],
            "total_manifest_entries": len(manifest["entries"]),
            "subset_stats": manifest["subset_stats"],
        }
        print(json.dumps(summary_view, indent=2))

    if args.build_manifest or args.manifest_out is not None:
        m_out = args.manifest_out or (args.cache_dir / "manifest.json")
        ensure_not_inside_repo(m_out.parent)
        m_out.parent.mkdir(parents=True, exist_ok=True)
        m_out.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote manifest ({len(manifest['entries'])} entries) to {m_out}")

    if args.run:
        entries = manifest["entries"]
        if args.limit is not None and args.limit > 0:
            limited: List[Dict[str, Any]] = []
            seen_per_sub: Counter[str] = Counter()
            for e in entries:
                sub = str(e.get("subset") or "unknown")
                if seen_per_sub[sub] < args.limit:
                    limited.append(e)
                    seen_per_sub[sub] += 1
            entries = limited

        engines = [e.strip() for e in args.engines.split(",") if e.strip()]
        tri_report = run_tri_engine(
            entries=entries,
            engines=engines,
            js_include_1600=args.js_both,
            swift_cli=args.swift_cli,
            swift_max_dim=SWIFT_IOS_MAX_DIM,
            cv_core_js=DEFAULT_CV_CORE_JS,
            redact_names=args.redact_names,
        )
        k_summary = summarize_kuijpers_report(tri_report)
        print(format_kuijpers_summary(k_summary))

        if args.output is not None:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            full_out = {
                "dataset": manifest["dataset"],
                "doi": manifest["doi"],
                "kuijpers_subset_summary": k_summary,
                "tri_engine_report": tri_report,
            }
            args.output.write_text(json.dumps(full_out, indent=2) + "\n", encoding="utf-8")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

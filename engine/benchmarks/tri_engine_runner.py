"""Tri-engine validation runner for CytoCount (Python, JS native/1600px, Swift CLI).

Accepts a JSON manifest of images with optional ground truth and date/subset metadata,
runs the selected engines, computes bipartite-matched cell accuracy, slide-level count
and viability error, silent failure rate, pairwise engine-to-engine F1, and paired count
difference 90% CIs (including date-clustered and date-equal-weighted aggregation when
date metadata is present).
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageOps
from scipy import stats as sps
from scipy.optimize import linear_sum_assignment
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_ROOT = REPO_ROOT / "engine"
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from cytocount import CellDetector, DetectionParams  # noqa: E402

DEFAULT_CV_CORE_JS = REPO_ROOT / "web" / "engine" / "cv-core.js"
DEFAULT_SWIFT_CLI = REPO_ROOT / "Packages" / "CytoCountCore" / ".build" / "release" / "CytoCountCLI"
JS_BROWSER_MAX_SIDE = 1600
SWIFT_IOS_MAX_DIM = 2048
SILENT_FAILURE_REL_ERR = 0.20

# Inline persistent Node.js ESM worker that imports cv-core.js once and processes
# raw RGBA frames passed via temp files, returning one JSON object per line.
_NODE_WORKER_SCRIPT = r"""
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const cvCorePath = process.argv[1];
const mod = await import(pathToFileURL(cvCorePath).href);
const analyzeRGBA = mod.analyzeRGBA;
if (typeof analyzeRGBA !== "function") {
  throw new Error("analyzeRGBA export not found in " + cvCorePath);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let req;
  try {
    req = JSON.parse(line);
    const raw = fs.readFileSync(req.rgba_path);
    const rgba = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);
    const result = analyzeRGBA(rgba, req.width, req.height, req.params || {}, false);
    delete result.debug_layers;
    process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
  } catch (err) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: err && err.stack ? String(err.stack) : String(err) }) + "\n"
    );
  }
}
"""


# --------------------------------------------------------------------------- helpers


def _to_snake(name: str) -> str:
    out: List[str] = []
    for i, ch in enumerate(name):
        if ch.isupper() and i > 0 and (not name[i - 1].isupper() or (i + 1 < len(name) and name[i + 1].islower())):
            out.append("_")
        out.append(ch.lower())
    return "".join(out)


def _normalize_keys(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {_to_snake(k): _normalize_keys(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_normalize_keys(v) for v in obj]
    return obj


def _safe_float(val: Any, default: Optional[float] = None) -> Optional[float]:
    if val is None:
        return default
    try:
        f = float(val)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None:
        return default
    try:
        return int(round(float(val)))
    except (TypeError, ValueError):
        return default


def load_upright_rgb(image_path: Path) -> Image.Image:
    with Image.open(image_path) as raw:
        img = ImageOps.exif_transpose(raw)
        return img.convert("RGB")


def _downscale_dimensions(w: int, h: int, max_side: int) -> Tuple[int, int, float]:
    long_side = max(w, h)
    if max_side <= 0 or long_side <= max_side:
        return w, h, 1.0
    scale = max_side / float(long_side)
    nw = max(3, int(round(w * scale)))
    nh = max(3, int(round(h * scale)))
    return nw, nh, nw / float(w)


def _prepare_params(entry: Dict[str, Any]) -> Dict[str, Any]:
    params = dict(entry.get("params") or {})
    grid_mode = params.get("grid_mode", "single_square_1mm")
    if (
        grid_mode == "free_fov"
        and params.get("manual_px_per_micron") is None
        and entry.get("px_per_micron") is not None
    ):
        params["manual_px_per_micron"] = float(entry["px_per_micron"])
    return params


def _extract_is_warned(
    qc_status: str,
    warnings: Sequence[str],
    warning_codes: Sequence[str],
    range_status: Optional[str],
) -> bool:
    if qc_status in ("warn", "fail"):
        return True
    if warning_codes:
        return True
    if warnings:
        return True
    if range_status in ("low_severe", "crowded", "saturated"):
        return True
    return False


# --------------------------------------------------------------------------- manifest


def load_manifest(manifest_path: Path) -> List[Dict[str, Any]]:
    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        items = raw
    elif isinstance(raw, dict):
        for key in ("entries", "fixtures", "images", "samples"):
            if isinstance(raw.get(key), list):
                items = raw[key]
                break
        else:
            raise ValueError(f"Unsupported manifest object keys in {manifest_path}: {sorted(raw.keys())}")
    else:
        raise ValueError(f"Manifest must be a JSON list or object, got {type(raw).__name__}")

    base_dir = manifest_path.parent
    entries: List[Dict[str, Any]] = []
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            raise ValueError(f"Manifest entry {idx} is not an object")
        raw_path = item.get("path") or item.get("image") or item.get("filename")
        if not raw_path:
            raise ValueError(f"Manifest entry {idx} missing path/filename")
        p = Path(raw_path)
        if not p.is_absolute():
            p = (base_dir / p).resolve()
        entry_id = str(item.get("id") or p.stem)
        entries.append(
            {
                "id": entry_id,
                "path": str(p),
                "px_per_micron": _safe_float(item.get("px_per_micron")),
                "params": dict(item.get("params") or {}),
                "ground_truth": item.get("ground_truth"),
                "date": item.get("date"),
                "subset": item.get("subset") or item.get("group"),
                "match_scope": item.get("match_scope", "included"),
                "expected": item.get("expected"),
            }
        )
    return entries


# --------------------------------------------------------------------------- engine runners


def _normalize_engine_output(
    engine_name: str,
    raw: Dict[str, Any],
    orig_w: int,
    orig_h: int,
    eff_w: int,
    eff_h: int,
    coord_scale_inv: float,
    elapsed_ms: float,
) -> Dict[str, Any]:
    data = _normalize_keys(raw)
    summary = data.get("summary") or {}
    quality = data.get("quality") or {}
    calibration = data.get("calibration") or {}
    raw_cells = data.get("cells") or []

    # Rescale coordinates back to native image space if the engine operated on a downscaled frame
    # and returned coordinates in the downscaled frame.
    reported_w = _safe_int(data.get("image_width"), eff_w)
    inv = coord_scale_inv
    if reported_w > 0 and orig_w > 0 and abs(reported_w - orig_w) <= 2:
        inv = 1.0
    elif reported_w > 0 and orig_w > 0 and abs(reported_w - eff_w) <= 2:
        inv = orig_w / float(reported_w)

    cells: List[Dict[str, Any]] = []
    for c in raw_cells:
        if not isinstance(c, dict):
            continue
        x = (_safe_float(c.get("x"), 0.0) or 0.0) * inv
        y = (_safe_float(c.get("y"), 0.0) or 0.0) * inv
        r = (_safe_float(c.get("radius_px"), 0.0) or 0.0) * inv
        is_live = bool(c.get("is_live", True))
        is_included = bool(c.get("is_included", True))
        conf = _safe_float(c.get("confidence"), 1.0) or 0.0
        cells.append(
            {
                "x": x,
                "y": y,
                "radius_px": r,
                "is_live": is_live,
                "is_included": is_included,
                "confidence": conf,
            }
        )

    included_cells = [c for c in cells if c["is_included"]]
    inc_live = _safe_int(summary.get("included_live"), sum(1 for c in included_cells if c["is_live"]))
    inc_dead = _safe_int(summary.get("included_dead"), sum(1 for c in included_cells if not c["is_live"]))
    inc_total = _safe_int(summary.get("included_total"), inc_live + inc_dead)

    tot_live = _safe_int(summary.get("live_count"), sum(1 for c in cells if c["is_live"]))
    tot_dead = _safe_int(summary.get("dead_count"), sum(1 for c in cells if not c["is_live"]))
    tot_all = _safe_int(summary.get("total_count"), len(cells))

    viab_avail = bool(summary.get("viability_available", True))
    viab_pct = _safe_float(summary.get("viability_percent"))
    if viab_pct is None and inc_total > 0 and viab_avail:
        viab_pct = 100.0 * inc_live / inc_total

    qc_status = str(quality.get("qc_status") or "pass").lower()
    range_status = summary.get("range_status")
    warnings = list(dict.fromkeys([*(quality.get("warnings") or []), *(summary.get("warnings") or [])]))
    warning_codes = list(
        dict.fromkeys([*(quality.get("warning_codes") or []), *(summary.get("warning_codes") or [])])
    )
    is_warned = _extract_is_warned(qc_status, warnings, warning_codes, range_status)

    px_per_um = _safe_float(calibration.get("px_per_micron"), 0.0) or 0.0
    if inv != 1.0 and px_per_um > 0:
        px_per_um = px_per_um * inv

    timings = data.get("timings_ms") or {}
    t_ms = _safe_float(timings.get("total"), elapsed_ms)
    if t_ms is None or t_ms <= 0:
        t_ms = elapsed_ms

    return {
        "engine": engine_name,
        "image_width": orig_w,
        "image_height": orig_h,
        "effective_width": eff_w,
        "effective_height": eff_h,
        "cells": cells,
        "included_total": inc_total,
        "included_live": inc_live,
        "included_dead": inc_dead,
        "total_count": tot_all,
        "live_count": tot_live,
        "dead_count": tot_dead,
        "viability_percent": round(viab_pct, 3) if viab_pct is not None else None,
        "viability_available": viab_avail,
        "concentration_per_ml": _safe_float(summary.get("concentration_per_ml"), 0.0) or 0.0,
        "px_per_micron": px_per_um,
        "qc_status": qc_status,
        "range_status": range_status,
        "warnings": warnings,
        "warning_codes": warning_codes,
        "is_warned": is_warned,
        "time_ms": round(float(t_ms), 2),
    }


def run_python_engine(image_path: Path, params: Dict[str, Any]) -> Dict[str, Any]:
    img = load_upright_rgb(image_path)
    w, h = img.size
    dp = DetectionParams.from_dict(params)
    t0 = time.perf_counter()
    res = CellDetector.analyze_image(img, params=dp, return_debug_layers=False)
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return _normalize_engine_output("python", res.to_api_dict(), w, h, w, h, 1.0, elapsed_ms)


class JsNodeRunner:
    """Persistent Node.js runner for web/engine/cv-core.js analyzeRGBA."""

    def __init__(self, cv_core_path: Path = DEFAULT_CV_CORE_JS, node_bin: str = "node") -> None:
        self.cv_core_path = cv_core_path
        self.node_bin = node_bin
        self._proc: Optional[subprocess.Popen[str]] = None
        self._tmpdir: Optional[tempfile.TemporaryDirectory[str]] = None

    def __enter__(self) -> "JsNodeRunner":
        if not self.cv_core_path.exists():
            raise FileNotFoundError(f"cv-core.js not found at {self.cv_core_path}")
        if shutil.which(self.node_bin) is None:
            raise FileNotFoundError(f"Node binary '{self.node_bin}' not found in PATH")
        self._tmpdir = tempfile.TemporaryDirectory(prefix="cytocount_js_")
        self._proc = subprocess.Popen(
            [self.node_bin, "--input-type=module", "-e", _NODE_WORKER_SCRIPT, str(self.cv_core_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._proc is not None:
            try:
                if self._proc.stdin:
                    self._proc.stdin.close()
                self._proc.wait(timeout=5)
            except Exception:
                self._proc.kill()
            self._proc = None
        if self._tmpdir is not None:
            self._tmpdir.cleanup()
            self._tmpdir = None

    def run(
        self,
        image_path: Path,
        params: Dict[str, Any],
        max_side: Optional[int] = None,
        engine_label: str = "js",
    ) -> Dict[str, Any]:
        if self._proc is None or self._proc.stdin is None or self._proc.stdout is None or self._tmpdir is None:
            raise RuntimeError("JsNodeRunner must be used inside a context manager")

        img = load_upright_rgb(image_path)
        orig_w, orig_h = img.size
        eff_params = dict(params)
        eff_w, eff_h, scale = _downscale_dimensions(orig_w, orig_h, max_side or 0)
        if scale < 1.0:
            # Match browser canvas drawImage downscaling (web/app.js WORK_SIDE = 1600)
            img = img.resize((eff_w, eff_h), Image.Resampling.BILINEAR)
            if eff_params.get("manual_px_per_micron") is not None:
                eff_params["manual_px_per_micron"] = float(eff_params["manual_px_per_micron"]) * scale

        rgba_bytes = img.convert("RGBA").tobytes()
        rgba_file = Path(self._tmpdir.name) / "frame.rgba"
        rgba_file.write_bytes(rgba_bytes)

        req = {
            "rgba_path": str(rgba_file),
            "width": eff_w,
            "height": eff_h,
            "params": eff_params,
        }
        t0 = time.perf_counter()
        self._proc.stdin.write(json.dumps(req) + "\n")
        self._proc.stdin.flush()
        resp_line = self._proc.stdout.readline()
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        if not resp_line:
            stderr_out = self._proc.stderr.read() if self._proc.stderr else ""
            raise RuntimeError(f"Node JS worker exited unexpectedly: {stderr_out}")

        resp = json.loads(resp_line)
        if not resp.get("ok"):
            raise RuntimeError(f"JS analyzeRGBA failed: {resp.get('error')}")

        coord_scale_inv = (orig_w / float(eff_w)) if eff_w > 0 else 1.0
        return _normalize_engine_output(
            engine_label, resp["result"], orig_w, orig_h, eff_w, eff_h, coord_scale_inv, elapsed_ms
        )


def resolve_swift_cli(explicit_path: Optional[Path] = None) -> Optional[Path]:
    candidates: List[Path] = []
    if explicit_path is not None:
        candidates.append(explicit_path)
    candidates.extend(
        [
            DEFAULT_SWIFT_CLI,
            REPO_ROOT / "Packages" / "CytoCountCore" / ".build" / "arm64-apple-macosx" / "release" / "CytoCountCLI",
            REPO_ROOT / "Packages" / "CytoCountCore" / ".build" / "x86_64-apple-macosx" / "release" / "CytoCountCLI",
            REPO_ROOT / "Packages" / "CytoCountCore" / ".build" / "debug" / "CytoCountCLI",
        ]
    )
    for c in candidates:
        if c.exists() and os.access(c, os.X_OK):
            return c
    return None


def run_swift_engine(
    cli_path: Path,
    image_path: Path,
    params: Dict[str, Any],
    max_dimension: int = SWIFT_IOS_MAX_DIM,
    enforce_input_cap: bool = False,
) -> Dict[str, Any]:
    img = load_upright_rgb(image_path)
    orig_w, orig_h = img.size
    eff_w, eff_h, scale = _downscale_dimensions(orig_w, orig_h, max_dimension)

    with tempfile.TemporaryDirectory(prefix="cytocount_swift_") as td:
        eff_params = dict(params)
        target_path = image_path
        if enforce_input_cap and scale < 1.0:
            scaled = img.resize((eff_w, eff_h), Image.Resampling.BILINEAR)
            target_path = Path(td) / "capped.png"
            scaled.save(target_path, format="PNG")
            if eff_params.get("manual_px_per_micron") is not None:
                eff_params["manual_px_per_micron"] = float(eff_params["manual_px_per_micron"]) * scale

        params_json = json.dumps(eff_params)
        cmd = [str(cli_path), "--image", str(target_path), "--params", params_json]
        if max_dimension > 0 and not enforce_input_cap:
            # Try passing --max-dimension if CytoCountCLI accepts it; fall back transparently if unknown flag.
            cmd_with_cap = [*cmd, "--max-dimension", str(max_dimension)]
        else:
            cmd_with_cap = cmd

        t0 = time.perf_counter()
        proc = subprocess.run(cmd_with_cap, capture_output=True, text=True, check=False)
        if proc.returncode != 0 and cmd_with_cap is not cmd and "max-dimension" in (proc.stderr + proc.stdout).lower():
            t0 = time.perf_counter()
            proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        if proc.returncode != 0:
            raise RuntimeError(
                f"CytoCountCLI exited with code {proc.returncode}: {(proc.stderr or proc.stdout).strip()}"
            )

        stdout = proc.stdout.strip()
        # Handle any diagnostic prefix lines before JSON payload
        json_start = stdout.find("{")
        if json_start < 0:
            raise RuntimeError(f"CytoCountCLI produced non-JSON output: {stdout[:200]}")
        payload = json.loads(stdout[json_start:])

    coord_scale_inv = (orig_w / float(eff_w)) if (enforce_input_cap and scale < 1.0 and eff_w > 0) else 1.0
    return _normalize_engine_output(
        "swift",
        payload,
        orig_w,
        orig_h,
        eff_w if enforce_input_cap else orig_w,
        eff_h if enforce_input_cap else orig_h,
        coord_scale_inv,
        elapsed_ms,
    )


# --------------------------------------------------------------------------- bipartite matching


def _extract_gt_cells(gt: Optional[Dict[str, Any]]) -> Optional[List[Dict[str, Any]]]:
    if not isinstance(gt, dict):
        return None
    raw = gt.get("cells")
    if not isinstance(raw, list):
        return None
    out: List[Dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        bbox = item.get("bbox")
        if bbox and len(bbox) == 4:
            xmin, ymin, xmax, ymax = [float(v) for v in bbox]
            x = 0.5 * (xmin + xmax)
            y = 0.5 * (ymin + ymax)
            r = 0.25 * (max(1.0, xmax - xmin) + max(1.0, ymax - ymin))
        else:
            x = float(item["x"])
            y = float(item["y"])
            r = float(item.get("radius_px", 8.0))
            xmin = x - r
            ymin = y - r
            xmax = x + r
            ymax = y + r
        is_live = bool(item.get("is_live", True))
        out.append(
            {
                "x": x,
                "y": y,
                "radius_px": max(1.0, r),
                "is_live": is_live,
                "bbox": (xmin, ymin, xmax, ymax) if bbox else None,
            }
        )
    return out


def match_cell_sets(
    cells_a: Sequence[Dict[str, Any]],
    cells_b: Sequence[Dict[str, Any]],
    radius_factor: float = 1.25,
    min_match_px: float = 6.0,
) -> Tuple[np.ndarray, np.ndarray]:
    """Max-cardinality, min-distance bipartite matching between two cell lists.

    Uses cKDTree candidate pruning and per-component Hungarian assignment so it stays
    fast even on dense slides with thousands of cells.
    """
    na = len(cells_a)
    nb = len(cells_b)
    if na == 0 or nb == 0:
        return np.empty(0, dtype=int), np.empty(0, dtype=int)

    axy = np.array([(c["x"], c["y"]) for c in cells_a], dtype=np.float64)
    ar = np.array([max(1.0, float(c.get("radius_px", 6.0))) for c in cells_a], dtype=np.float64)
    bxy = np.array([(c["x"], c["y"]) for c in cells_b], dtype=np.float64)
    br = np.array([max(1.0, float(c.get("radius_px", 6.0))) for c in cells_b], dtype=np.float64)

    reach = max(min_match_px, radius_factor * float(max(ar.max(), br.max())))
    # Expand reach slightly if any cell has an elongated bounding box
    for c in cells_a:
        bb = c.get("bbox")
        if bb is not None:
            reach = max(reach, 0.6 * math.hypot(bb[2] - bb[0], bb[3] - bb[1]))

    pairs = cKDTree(axy).query_ball_tree(cKDTree(bxy), reach)
    ai_list: List[int] = []
    bi_list: List[int] = []
    d_list: List[float] = []
    for i, nbrs in enumerate(pairs):
        if not nbrs:
            continue
        bb = cells_a[i].get("bbox")
        ax, ay = axy[i, 0], axy[i, 1]
        ri = ar[i]
        for j in nbrs:
            bx, by = bxy[j, 0], bxy[j, 1]
            dist = math.hypot(ax - bx, ay - by)
            limit = max(min_match_px, radius_factor * max(ri, br[j]))
            inside_box = bb is not None and (bb[0] <= bx <= bb[2] and bb[1] <= by <= bb[3])
            if dist <= limit or inside_box:
                ai_list.append(i)
                bi_list.append(j)
                d_list.append(dist)

    if not ai_list:
        return np.empty(0, dtype=int), np.empty(0, dtype=int)

    ai = np.asarray(ai_list, dtype=int)
    bi = np.asarray(bi_list, dtype=int)
    dists = np.asarray(d_list, dtype=np.float64)

    n_nodes = na + nb
    graph = coo_matrix((np.ones(len(ai)), (ai, bi + na)), shape=(n_nodes, n_nodes))
    _, labels = connected_components(graph, directed=False)
    order = np.argsort(labels[ai], kind="stable")
    splits = np.flatnonzero(np.diff(labels[ai][order])) + 1

    matched_a: List[np.ndarray] = []
    matched_b: List[np.ndarray] = []
    for group in np.split(order, splits):
        ua, inv_a = np.unique(ai[group], return_inverse=True)
        ub, inv_b = np.unique(bi[group], return_inverse=True)
        cost = np.full((len(ua), len(ub)), 1e6, dtype=np.float64)
        cost[inv_a, inv_b] = dists[group]
        r_ind, c_ind = linear_sum_assignment(cost)
        keep = cost[r_ind, c_ind] < 1e5
        if np.any(keep):
            matched_a.append(ua[r_ind[keep]])
            matched_b.append(ub[c_ind[keep]])

    if not matched_a:
        return np.empty(0, dtype=int), np.empty(0, dtype=int)
    return np.concatenate(matched_a), np.concatenate(matched_b)


def prf1(tp: int, n_pred: int, n_gt: int) -> Tuple[float, float, float]:
    if n_gt == 0 and n_pred == 0:
        return 1.0, 1.0, 1.0
    p = tp / n_pred if n_pred > 0 else 0.0
    r = tp / n_gt if n_gt > 0 else 0.0
    f1 = (2.0 * p * r / (p + r)) if (p + r) > 0 else 0.0
    return p, r, f1


# --------------------------------------------------------------------------- per-image & aggregate metrics


def score_against_gt(entry: Dict[str, Any], pred: Dict[str, Any]) -> Dict[str, Any]:
    gt = entry.get("ground_truth")
    scope = entry.get("match_scope", "included")
    pred_cells = [c for c in pred["cells"] if c["is_included"]] if scope == "included" else list(pred["cells"])
    pred_total = pred["included_total"] if scope == "included" else pred["total_count"]
    pred_live = pred["included_live"] if scope == "included" else pred["live_count"]
    pred_dead = pred["included_dead"] if scope == "included" else pred["dead_count"]
    pred_viab = (
        (100.0 * pred_live / pred_total)
        if (pred_total > 0 and pred["viability_available"])
        else pred["viability_percent"]
    )

    row: Dict[str, Any] = {
        "id": entry["id"],
        "date": entry.get("date"),
        "subset": entry.get("subset"),
        "pred_total": pred_total,
        "pred_live": pred_live,
        "pred_dead": pred_dead,
        "pred_viability_pct": round(pred_viab, 2) if pred_viab is not None else None,
        "viability_available": pred["viability_available"],
        "px_per_micron": round(pred["px_per_micron"], 5),
        "qc_status": pred["qc_status"],
        "range_status": pred["range_status"],
        "is_warned": pred["is_warned"],
        "warnings_count": len(pred["warnings"]),
        "time_ms": pred["time_ms"],
    }

    if not isinstance(gt, dict):
        return row

    gt_cells = _extract_gt_cells(gt)
    gt_live = _safe_int(gt.get("live"), sum(1 for c in (gt_cells or []) if c["is_live"]))
    gt_dead = _safe_int(gt.get("dead"), sum(1 for c in (gt_cells or []) if not c["is_live"]))
    gt_total = _safe_int(gt.get("total"), len(gt_cells) if gt_cells is not None else (gt_live + gt_dead))
    gt_viab = _safe_float(gt.get("viability_percent"))
    if gt_viab is None and gt_total > 0:
        gt_viab = 100.0 * gt_live / gt_total

    count_diff = pred_total - gt_total
    rel_err = abs(count_diff) / gt_total if gt_total > 0 else None
    count_bias_pct = (100.0 * count_diff / gt_total) if gt_total > 0 else None
    mape_pct = (100.0 * abs(count_diff) / gt_total) if gt_total > 0 else None
    ba_pct = (200.0 * count_diff / (pred_total + gt_total)) if (pred_total + gt_total) > 0 else 0.0

    viab_bias_pp: Optional[float] = None
    viab_mae_pp: Optional[float] = None
    if gt_total > 0 and gt_viab is not None and pred_viab is not None and pred["viability_available"]:
        viab_bias_pp = pred_viab - gt_viab
        viab_mae_pp = abs(viab_bias_pp)

    silent_failure = bool(rel_err is not None and rel_err > SILENT_FAILURE_REL_ERR and not pred["is_warned"])

    row.update(
        {
            "gt_total": gt_total,
            "gt_live": gt_live,
            "gt_dead": gt_dead,
            "gt_viability_pct": round(gt_viab, 2) if gt_viab is not None else None,
            "count_diff": count_diff,
            "count_bias_pct": round(count_bias_pct, 3) if count_bias_pct is not None else None,
            "mape_pct": round(mape_pct, 3) if mape_pct is not None else None,
            "ba_diff_pct": round(ba_pct, 3),
            "viability_bias_pp": round(viab_bias_pp, 3) if viab_bias_pp is not None else None,
            "viability_mae_pp": round(viab_mae_pp, 3) if viab_mae_pp is not None else None,
            "silent_failure": silent_failure,
        }
    )

    if gt_cells is not None:
        gi, pi = match_cell_sets(gt_cells, pred_cells)
        tp = int(len(gi))
        fp = len(pred_cells) - tp
        fn = len(gt_cells) - tp
        prec, rec, f1 = prf1(tp, len(pred_cells), len(gt_cells))

        live_tp = 0
        dead_tp = 0
        viab_correct = 0
        for g_idx, p_idx in zip(gi, pi):
            g_live = gt_cells[g_idx]["is_live"]
            p_live = pred_cells[p_idx]["is_live"]
            if g_live == p_live:
                viab_correct += 1
                if g_live:
                    live_tp += 1
                else:
                    dead_tp += 1

        # Class-specific bipartite matching for clean per-class precision/recall
        gt_live_cells = [c for c in gt_cells if c["is_live"]]
        gt_dead_cells = [c for c in gt_cells if not c["is_live"]]
        pr_live_cells = [c for c in pred_cells if c["is_live"]]
        pr_dead_cells = [c for c in pred_cells if not c["is_live"]]
        gl_i, _ = match_cell_sets(gt_live_cells, pr_live_cells)
        gd_i, _ = match_cell_sets(gt_dead_cells, pr_dead_cells)

        live_rec = (len(gl_i) / len(gt_live_cells)) if gt_live_cells else None
        dead_rec = (len(gd_i) / len(gt_dead_cells)) if gt_dead_cells else None
        matched_viab_acc = (viab_correct / tp) if tp > 0 else (1.0 if len(gt_cells) == 0 else 0.0)

        row.update(
            {
                "tp": tp,
                "fp": fp,
                "fn": fn,
                "precision": round(prec, 4),
                "recall": round(rec, 4),
                "f1": round(f1, 4),
                "live_matched_tp": int(len(gl_i)),
                "dead_matched_tp": int(len(gd_i)),
                "live_recall": round(live_rec, 4) if live_rec is not None else None,
                "dead_recall": round(dead_rec, 4) if dead_rec is not None else None,
                "matched_viability_acc": round(matched_viab_acc, 4),
            }
        )

    return row


def _ci_interval(
    values: Sequence[float],
    alpha: float = 0.10,
    dates: Optional[Sequence[Optional[str]]] = None,
    n_boot: int = 2000,
    seed: int = 0,
) -> Dict[str, Any]:
    arr = np.asarray(values, dtype=np.float64)
    n = len(arr)
    if n == 0:
        return {"n": 0, "mean": None, "median": None, "ci_low": None, "ci_high": None}
    mean_v = float(np.mean(arr))
    med_v = float(np.median(arr))
    if n == 1:
        return {
            "n": 1,
            "mean": round(mean_v, 4),
            "median": round(med_v, 4),
            "ci_low": round(mean_v, 4),
            "ci_high": round(mean_v, 4),
        }

    lo_q = 100.0 * (alpha / 2.0)
    hi_q = 100.0 * (1.0 - alpha / 2.0)
    rng = np.random.default_rng(seed)

    # Analytical t-based CI
    sd = float(np.std(arr, ddof=1))
    se = sd / math.sqrt(n)
    t_crit = float(sps.t.ppf(1.0 - alpha / 2.0, df=n - 1))
    t_low = mean_v - t_crit * se
    t_high = mean_v + t_crit * se

    # Standard paired bootstrap CI
    idx = rng.integers(0, n, size=(n_boot, n))
    boot_means = arr[idx].mean(axis=1)
    boot_low, boot_high = np.percentile(boot_means, [lo_q, hi_q])

    out: Dict[str, Any] = {
        "n": n,
        "mean": round(mean_v, 4),
        "median": round(med_v, 4),
        "ci_low": round(float(boot_low), 4),
        "ci_high": round(float(boot_high), 4),
        "t_ci_low": round(float(t_low), 4),
        "t_ci_high": round(float(t_high), 4),
    }

    # Date-clustered and date-equal-weighted aggregation when date metadata is present
    if dates is not None and all(d is not None and str(d).strip() != "" for d in dates):
        by_date: Dict[str, List[float]] = defaultdict(list)
        for v, d in zip(arr, dates):
            by_date[str(d)].append(float(v))
        date_keys = sorted(by_date.keys())
        date_means = np.array([float(np.mean(by_date[k])) for k in date_keys], dtype=np.float64)
        out["n_dates"] = len(date_keys)
        out["date_equal_weighted_mean"] = round(float(np.mean(date_means)), 4)
        if len(date_keys) >= 2:
            # Cluster bootstrap (resample dates with replacement)
            c_boot: List[float] = []
            ew_boot: List[float] = []
            date_arrays = [np.asarray(by_date[k], dtype=np.float64) for k in date_keys]
            choices = rng.integers(0, len(date_keys), size=(n_boot, len(date_keys)))
            for row_ch in choices:
                pooled = np.concatenate([date_arrays[c] for c in row_ch])
                c_boot.append(float(np.mean(pooled)))
                ew_boot.append(float(np.mean([date_means[c] for c in row_ch])))
            c_lo, c_hi = np.percentile(c_boot, [lo_q, hi_q])
            ew_lo, ew_hi = np.percentile(ew_boot, [lo_q, hi_q])
            out["date_clustered_ci_low"] = round(float(c_lo), 4)
            out["date_clustered_ci_high"] = round(float(c_hi), 4)
            out["date_equal_weighted_ci_low"] = round(float(ew_lo), 4)
            out["date_equal_weighted_ci_high"] = round(float(ew_hi), 4)
        else:
            out["date_clustered_ci_low"] = out["date_equal_weighted_mean"]
            out["date_clustered_ci_high"] = out["date_equal_weighted_mean"]
            out["date_equal_weighted_ci_low"] = out["date_equal_weighted_mean"]
            out["date_equal_weighted_ci_high"] = out["date_equal_weighted_mean"]

    return out


def aggregate_engine_rows(rows: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    n = len(rows)
    if n == 0:
        return {"n_images": 0}

    times = [r["time_ms"] for r in rows]
    summary: Dict[str, Any] = {
        "n_images": n,
        "mean_time_ms": round(float(np.mean(times)), 2),
        "median_time_ms": round(float(np.median(times)), 2),
        "p95_time_ms": round(float(np.percentile(times, 95)), 2),
        "qc_status_counts": {
            st: sum(1 for r in rows if r["qc_status"] == st) for st in ("pass", "warn", "fail")
        },
    }

    with_gt = [r for r in rows if "gt_total" in r]
    if not with_gt:
        return summary

    pop = [r for r in with_gt if r["gt_total"] > 0]
    blanks = [r for r in with_gt if r["gt_total"] == 0]
    dates_pop = [r.get("date") for r in pop]

    summary["n_with_gt"] = len(with_gt)
    summary["n_populated"] = len(pop)
    summary["n_blank"] = len(blanks)
    if blanks:
        summary["blank_fp_total"] = int(sum(r["pred_total"] for r in blanks))
        summary["blank_max_fp"] = int(max(r["pred_total"] for r in blanks))

    if pop:
        bias_pcts = [r["count_bias_pct"] for r in pop if r["count_bias_pct"] is not None]
        mapes = [r["mape_pct"] for r in pop if r["mape_pct"] is not None]
        diffs = [float(r["count_diff"]) for r in pop]
        ba_diffs = [float(r["ba_diff_pct"]) for r in pop]
        ba_mean = float(np.mean(ba_diffs))
        ba_sd = float(np.std(ba_diffs, ddof=1)) if len(ba_diffs) > 1 else 0.0

        silent_count = sum(1 for r in pop if r.get("silent_failure"))
        summary.update(
            {
                "count_bias_abs_mean": round(float(np.mean(diffs)), 3),
                "count_bias_pct_mean": round(float(np.mean(bias_pcts)), 3),
                "count_bias_pct_median": round(float(np.median(bias_pcts)), 3),
                "mape_pct": round(float(np.mean(mapes)), 3),
                "ba_bias_pct": round(ba_mean, 3),
                "ba_loa95_low_pct": round(ba_mean - 1.96 * ba_sd, 3),
                "ba_loa95_high_pct": round(ba_mean + 1.96 * ba_sd, 3),
                "silent_failure_count": int(silent_count),
                "silent_failure_rate": round(silent_count / len(pop), 4),
            }
        )

        if all(d is not None and str(d).strip() != "" for d in dates_pop):
            summary["date_weighted_count_bias_pct"] = _ci_interval(bias_pcts, alpha=0.10, dates=dates_pop)
            summary["date_weighted_mape_pct"] = _ci_interval(mapes, alpha=0.10, dates=dates_pop)

    viab_rows = [r for r in pop if r.get("viability_mae_pp") is not None]
    if viab_rows:
        vb = [float(r["viability_bias_pp"]) for r in viab_rows]
        vm = [float(r["viability_mae_pp"]) for r in viab_rows]
        summary["slide_viability_bias_pp"] = round(float(np.mean(vb)), 3)
        summary["slide_viability_mae_pp"] = round(float(np.mean(vm)), 3)
        v_dates = [r.get("date") for r in viab_rows]
        if all(d is not None and str(d).strip() != "" for d in v_dates):
            summary["date_weighted_viability_bias_pp"] = _ci_interval(vb, alpha=0.10, dates=v_dates)
            summary["date_weighted_viability_mae_pp"] = _ci_interval(vm, alpha=0.10, dates=v_dates)

    matched_rows = [r for r in with_gt if "tp" in r]
    if matched_rows:
        tp_sum = sum(r["tp"] for r in matched_rows)
        pred_sum = sum(r["tp"] + r["fp"] for r in matched_rows)
        gt_sum = sum(r["tp"] + r["fn"] for r in matched_rows)
        mp, mr, mf1 = prf1(tp_sum, pred_sum, gt_sum)

        pop_m = [r for r in matched_rows if (r["tp"] + r["fn"]) > 0]
        live_recs = [r["live_recall"] for r in pop_m if r.get("live_recall") is not None]
        dead_recs = [r["dead_recall"] for r in pop_m if r.get("dead_recall") is not None]
        gt_live_sum = sum(r["gt_live"] for r in matched_rows)
        gt_dead_sum = sum(r["gt_dead"] for r in matched_rows)
        live_tp_sum = sum(r["live_matched_tp"] for r in matched_rows)
        dead_tp_sum = sum(r["dead_matched_tp"] for r in matched_rows)

        summary.update(
            {
                "micro_precision": round(mp, 4),
                "micro_recall": round(mr, 4),
                "micro_f1": round(mf1, 4),
                "macro_precision": round(float(np.mean([r["precision"] for r in pop_m])), 4) if pop_m else None,
                "macro_recall": round(float(np.mean([r["recall"] for r in pop_m])), 4) if pop_m else None,
                "macro_f1": round(float(np.mean([r["f1"] for r in pop_m])), 4) if pop_m else None,
                "micro_live_recall": round(live_tp_sum / gt_live_sum, 4) if gt_live_sum > 0 else None,
                "micro_dead_recall": round(dead_tp_sum / gt_dead_sum, 4) if gt_dead_sum > 0 else None,
                "macro_live_recall": round(float(np.mean(live_recs)), 4) if live_recs else None,
                "macro_dead_recall": round(float(np.mean(dead_recs)), 4) if dead_recs else None,
                "matched_viability_acc": round(
                    float(np.mean([r["matched_viability_acc"] for r in pop_m])), 4
                )
                if pop_m
                else None,
            }
        )

    return summary


def compute_pairwise_summary(
    entries: Sequence[Dict[str, Any]],
    outputs_a: Dict[str, Dict[str, Any]],
    outputs_b: Dict[str, Dict[str, Any]],
    engine_a: str,
    engine_b: str,
) -> Dict[str, Any]:
    common = [e for e in entries if e["id"] in outputs_a and e["id"] in outputs_b]
    if not common:
        return {"engine_a": engine_a, "engine_b": engine_b, "n_images": 0}

    f1s: List[float] = []
    precs: List[float] = []
    recs: List[float] = []
    tp_tot = 0
    na_tot = 0
    nb_tot = 0

    abs_diffs: List[float] = []
    rel_diffs_pct: List[float] = []
    rel_dates: List[Optional[str]] = []
    all_dates: List[Optional[str]] = []
    viab_diffs: List[float] = []
    viab_dates: List[Optional[str]] = []
    qc_agree = 0

    for e in common:
        eid = e["id"]
        ra = outputs_a[eid]
        rb = outputs_b[eid]
        scope = e.get("match_scope", "included")
        ca = [c for c in ra["cells"] if c["is_included"]] if scope == "included" else list(ra["cells"])
        cb = [c for c in rb["cells"] if c["is_included"]] if scope == "included" else list(rb["cells"])
        cnt_a = ra["included_total"] if scope == "included" else ra["total_count"]
        cnt_b = rb["included_total"] if scope == "included" else rb["total_count"]

        ia, _ = match_cell_sets(ca, cb)
        tp = int(len(ia))
        p, r, f1 = prf1(tp, len(cb), len(ca))
        tp_tot += tp
        na_tot += len(ca)
        nb_tot += len(cb)
        f1s.append(f1)
        precs.append(p)
        recs.append(r)

        diff = float(cnt_b - cnt_a)
        abs_diffs.append(diff)
        all_dates.append(e.get("date"))
        denom = 0.5 * (cnt_a + cnt_b)
        if denom > 0:
            rel_diffs_pct.append(100.0 * diff / denom)
            rel_dates.append(e.get("date"))

        va = ra.get("viability_percent")
        vb = rb.get("viability_percent")
        if va is not None and vb is not None and ra["viability_available"] and rb["viability_available"] and (cnt_a > 0 or cnt_b > 0):
            viab_diffs.append(float(vb - va))
            viab_dates.append(e.get("date"))

        if ra["qc_status"] == rb["qc_status"]:
            qc_agree += 1

    mp, mr, mf1 = prf1(tp_tot, nb_tot, na_tot)
    return {
        "engine_a": engine_a,
        "engine_b": engine_b,
        "n_images": len(common),
        "macro_precision": round(float(np.mean(precs)), 4),
        "macro_recall": round(float(np.mean(recs)), 4),
        "macro_f1": round(float(np.mean(f1s)), 4),
        "micro_precision": round(mp, 4),
        "micro_recall": round(mr, 4),
        "micro_f1": round(mf1, 4),
        "paired_count_diff_abs_ci90": _ci_interval(abs_diffs, alpha=0.10, dates=all_dates),
        "paired_count_diff_pct_ci90": _ci_interval(rel_diffs_pct, alpha=0.10, dates=rel_dates),
        "paired_viability_diff_pp_ci90": _ci_interval(viab_diffs, alpha=0.10, dates=viab_dates),
        "paired_viability_mae_pp": round(float(np.mean(np.abs(viab_diffs))), 3) if viab_diffs else None,
        "qc_status_agreement_rate": round(qc_agree / len(common), 4),
    }


# --------------------------------------------------------------------------- redaction


def _redact_id(orig_id: str, index: int) -> str:
    digest = hashlib.sha256(orig_id.encode("utf-8")).hexdigest()[:8]
    return f"sample_{index:04d}_{digest}"


def redact_report(report: Dict[str, Any], id_map: Dict[str, str]) -> Dict[str, Any]:
    out = json.loads(json.dumps(report))
    for eng_data in out.get("engines", {}).values():
        for row in eng_data.get("per_image", []):
            if row["id"] in id_map:
                row["id"] = id_map[row["id"]]
            row.pop("path", None)
            row.pop("filename", None)
    out["redacted_names"] = True
    return out


# --------------------------------------------------------------------------- runner entrypoint


def run_tri_engine(
    entries: Sequence[Dict[str, Any]],
    engines: Sequence[str] = ("python", "js", "swift"),
    js_max_side: Optional[int] = None,
    js_include_1600: bool = False,
    swift_cli: Optional[Path] = None,
    swift_max_dim: int = SWIFT_IOS_MAX_DIM,
    swift_enforce_input_cap: bool = False,
    cv_core_js: Path = DEFAULT_CV_CORE_JS,
    redact_names: bool = False,
) -> Dict[str, Any]:
    requested: List[str] = []
    for raw_e in engines:
        name = raw_e.strip().lower()
        if not name:
            continue
        if name == "js-browser":
            name = "js_1600"
        if name not in requested:
            requested.append(name)
        if name == "js" and js_include_1600 and "js_1600" not in requested:
            requested.append("js_1600")

    skipped_engines: Dict[str, str] = {}
    active_engines: List[str] = []
    swift_bin: Optional[Path] = None

    for eng in requested:
        if eng == "python":
            active_engines.append(eng)
        elif eng in ("js", "js_1600"):
            if not cv_core_js.exists():
                skipped_engines[eng] = f"cv-core.js not found at {cv_core_js}"
            elif shutil.which("node") is None:
                skipped_engines[eng] = "node executable not found in PATH"
            else:
                active_engines.append(eng)
        elif eng == "swift":
            swift_bin = resolve_swift_cli(swift_cli)
            if swift_bin is None:
                skipped_engines[eng] = (
                    f"CytoCountCLI binary not built yet (expected {swift_cli or DEFAULT_SWIFT_CLI})"
                )
            else:
                active_engines.append(eng)
        else:
            raise ValueError(f"Unknown engine '{eng}'. Choose from: python, js, js_1600, swift")

    raw_outputs: Dict[str, Dict[str, Dict[str, Any]]] = {e: {} for e in active_engines}
    errors: Dict[str, List[Dict[str, str]]] = defaultdict(list)

    need_js = any(e in ("js", "js_1600") for e in active_engines)
    js_ctx = JsNodeRunner(cv_core_path=cv_core_js) if need_js else None

    try:
        if js_ctx is not None:
            js_ctx.__enter__()

        for entry in entries:
            img_path = Path(entry["path"])
            params = _prepare_params(entry)
            eid = entry["id"]

            for eng in active_engines:
                try:
                    if eng == "python":
                        raw_outputs[eng][eid] = run_python_engine(img_path, params)
                    elif eng == "js":
                        assert js_ctx is not None
                        raw_outputs[eng][eid] = js_ctx.run(img_path, params, max_side=js_max_side, engine_label="js")
                    elif eng == "js_1600":
                        assert js_ctx is not None
                        raw_outputs[eng][eid] = js_ctx.run(
                            img_path, params, max_side=JS_BROWSER_MAX_SIDE, engine_label="js_1600"
                        )
                    elif eng == "swift":
                        assert swift_bin is not None
                        raw_outputs[eng][eid] = run_swift_engine(
                            swift_bin,
                            img_path,
                            params,
                            max_dimension=swift_max_dim,
                            enforce_input_cap=swift_enforce_input_cap,
                        )
                except Exception as exc:
                    errors[eng].append({"id": eid, "error": str(exc)})
    finally:
        if js_ctx is not None:
            js_ctx.__exit__(None, None, None)

    engines_report: Dict[str, Any] = {}
    for eng in active_engines:
        rows = [
            score_against_gt(e, raw_outputs[eng][e["id"]])
            for e in entries
            if e["id"] in raw_outputs[eng]
        ]
        by_subset: Dict[str, Any] = {}
        subsets = sorted({str(r["subset"]) for r in rows if r.get("subset")})
        for sub in subsets:
            sub_rows = [r for r in rows if str(r.get("subset")) == sub]
            by_subset[sub] = aggregate_engine_rows(sub_rows)

        engines_report[eng] = {
            "summary": aggregate_engine_rows(rows),
            "by_subset": by_subset,
            "errors": errors.get(eng, []),
            "per_image": rows,
        }

    pairwise_report: Dict[str, Any] = {}
    for i, eng_a in enumerate(active_engines):
        for eng_b in active_engines[i + 1 :]:
            pair_key = f"{eng_a}_vs_{eng_b}"
            pairwise_report[pair_key] = compute_pairwise_summary(
                entries, raw_outputs[eng_a], raw_outputs[eng_b], eng_a, eng_b
            )

    report: Dict[str, Any] = {
        "schema_version": "1.0",
        "n_manifest_entries": len(entries),
        "requested_engines": requested,
        "active_engines": active_engines,
        "skipped_engines": skipped_engines,
        "config": {
            "js_max_side": js_max_side,
            "js_browser_max_side": JS_BROWSER_MAX_SIDE,
            "swift_max_dim": swift_max_dim,
            "swift_cli": str(swift_bin) if swift_bin else None,
            "silent_failure_rel_err_threshold": SILENT_FAILURE_REL_ERR,
        },
        "engines": engines_report,
        "pairwise": pairwise_report,
        "redacted_names": False,
    }

    if redact_names:
        id_map = {e["id"]: _redact_id(e["id"], idx) for idx, e in enumerate(entries)}
        report = redact_report(report, id_map)
        for eng_data in report["engines"].values():
            for err in eng_data.get("errors", []):
                if err["id"] in id_map:
                    err["id"] = id_map[err["id"]]

    return report


def format_console_summary(report: Dict[str, Any]) -> str:
    lines: List[str] = []
    lines.append(
        f"Tri-Engine Runner: {report['n_manifest_entries']} images | "
        f"active={','.join(report['active_engines']) or 'none'}"
    )
    if report["skipped_engines"]:
        for eng, reason in report["skipped_engines"].items():
            lines.append(f"  [skipped] {eng}: {reason}")

    for eng, data in report["engines"].items():
        s = data["summary"]
        parts = [f"n={s.get('n_images', 0)}"]
        if s.get("macro_f1") is not None:
            parts.append(f"F1={s['macro_f1'] * 100:.1f}%")
            parts.append(f"P={s['macro_precision'] * 100:.1f}%")
            parts.append(f"R={s['macro_recall'] * 100:.1f}%")
        if s.get("count_bias_pct_mean") is not None:
            parts.append(f"Bias={s['count_bias_pct_mean']:+.1f}%")
            parts.append(f"MAPE={s['mape_pct']:.1f}%")
        if s.get("slide_viability_mae_pp") is not None:
            parts.append(f"ViabMAE={s['slide_viability_mae_pp']:.1f}pp")
        if s.get("silent_failure_rate") is not None:
            parts.append(f"SilentFail={s['silent_failure_rate'] * 100:.1f}%")
        parts.append(f"Time={s.get('mean_time_ms', 0):.0f}ms")
        lines.append(f"  [{eng}] " + " | ".join(parts))

    for pair_key, p in report["pairwise"].items():
        ci = p.get("paired_count_diff_pct_ci90") or {}
        ci_str = (
            f"{ci['mean']:+.2f}% [{ci['ci_low']:+.2f}%, {ci['ci_high']:+.2f}%]"
            if ci.get("mean") is not None
            else "n/a"
        )
        lines.append(
            f"  [pair {pair_key}] F1={p.get('macro_f1', 0) * 100:.1f}% (micro {p.get('micro_f1', 0) * 100:.1f}%) | "
            f"CountDiff90CI={ci_str} | QCAgree={p.get('qc_status_agreement_rate', 0) * 100:.1f}%"
        )
    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run CytoCount Python, JS, and Swift engines on a manifest.")
    parser.add_argument("--manifest", required=True, type=Path, help="Path to JSON manifest file.")
    parser.add_argument(
        "--engines",
        default="python,js,swift",
        help="Comma-separated engines: python, js, js_1600, swift (default: python,js,swift).",
    )
    parser.add_argument(
        "--js-max-side",
        type=int,
        default=None,
        help="Optional max side (px) for the 'js' engine (omit for native resolution; use js_1600 or --js-both for 1600px).",
    )
    parser.add_argument(
        "--js-both",
        action="store_true",
        help="When 'js' is selected, run both native resolution (js) and the 1600px browser downscale path (js_1600).",
    )
    parser.add_argument("--swift-cli", type=Path, default=None, help="Explicit path to CytoCountCLI binary.")
    parser.add_argument(
        "--swift-max-dim",
        type=int,
        default=SWIFT_IOS_MAX_DIM,
        help=f"iOS load cap for Swift engine (default: {SWIFT_IOS_MAX_DIM}).",
    )
    parser.add_argument(
        "--swift-enforce-input-cap",
        action="store_true",
        help="Pre-scale image inputs above --swift-max-dim before calling CytoCountCLI.",
    )
    parser.add_argument(
        "--redact-names",
        action="store_true",
        help="Anonymize image IDs and omit file paths in JSON output.",
    )
    parser.add_argument("--output", "-o", type=Path, default=None, help="Optional path to write aggregate JSON report.")
    args = parser.parse_args(argv)

    entries = load_manifest(args.manifest)
    engines = [e.strip() for e in args.engines.split(",") if e.strip()]
    report = run_tri_engine(
        entries=entries,
        engines=engines,
        js_max_side=args.js_max_side,
        js_include_1600=args.js_both,
        swift_cli=args.swift_cli,
        swift_max_dim=args.swift_max_dim,
        swift_enforce_input_cap=args.swift_enforce_input_cap,
        redact_names=args.redact_names,
    )

    print(format_console_summary(report))
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

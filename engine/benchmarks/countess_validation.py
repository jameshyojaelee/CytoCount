"""CytoCount vs Thermo Fisher Countess 3 FL: concordance on real brightfield captures.

The Countess call is a reference method, not ground truth: every "precision" and
"recall" below measures agreement with Countess, not accuracy against a human count.

Source data are opened read-only. iCloud-evicted files are detected from their stat
flags and skipped without being opened, so this script never triggers a download.

    for s in tune prototype attribute ablate runtime report; do
        PYTHONPATH=engine .venv/bin/python engine/benchmarks/countess_validation.py $s
    done

Run the stages in that order on a fresh cache; `scan` lists the captures. Output is cached
per engine hash, so `report` alone rebuilds statistics and figures in under a minute.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import tempfile
import time
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from scipy import stats as sps
from scipy.optimize import linear_sum_assignment
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree

import cytocount
from cytocount import CellDetector, DetectionParams
from cytocount.models import GridMode

DEFAULT_DATA = Path(
    "/Users/hyojaelee/Library/Mobile Documents/com~apple~CloudDocs/PhD/"
    "Vickovic lab/009-decoding-behavior/Countess"
)
OUT_DIR = Path(__file__).parent / "countess_results"
SF_DATALESS = 0x40000000  # macOS: file content is evicted, a read would download it
IMG_W, IMG_H = 2592, 1944

# True optical scale: Thermo lists the Countess 3 counting area as 2.26 x 1.69 mm.
# The exact value below follows from Concentration/GatedCount at 0.1 mm depth.
PX_PER_UM_OPTICAL = 1.1481
SINGLE_CELL_RADIUS_CAP_PX = 12.0  # typical Countess single-cell radius, for the strict match

# Density bins reuse the engine's own 20 and 200 cells/mm^2 cut-offs on the Countess count.
FOV_MM2 = (IMG_W / PX_PER_UM_OPTICAL / 1000.0) * (IMG_H / PX_PER_UM_OPTICAL / 1000.0)
LOW_MAX, HIGH_MIN = 20 * FOV_MM2, 200 * FOV_MM2

BASE = dict(enable_grid_suppression=False, auto_deskew=False)
WORKERS = 5


# --------------------------------------------------------------------------- data


def engine_hash() -> str:
    h = hashlib.sha256()
    root = Path(cytocount.__file__).parent
    for name in ("counting.py", "detector.py", "grid.py", "models.py", "preprocessing.py"):
        h.update((root / name).read_bytes())
    return h.hexdigest()[:12]


def is_evicted(p: Path) -> bool:
    return bool(getattr(p.stat(), "st_flags", 0) & SF_DATALESS)


def classify(leaf: str) -> Dict[str, str]:
    """Labels come from the capture's OWN folder; parents can hold misfiled captures."""
    s = leaf.lower()
    line = "HEK293T" if "hek" in s else "N2a" if "n2a" in s else "unspecified"
    if "titer" in s:
        exp = "titer series"
    elif "slc" in s:
        exp = "Slc17a7"
    elif "mch" in s:
        exp = "mCherry pool"
    else:
        exp = "WT / FT / other"
    return {"cell_line": line, "experiment": exp}


def reference_cells(doc: Dict[str, Any]) -> Optional[Tuple[str, List[Dict], int, float]]:
    """Total-cell reference: Brightfield, else Live+Dead. Fluorescence-only captures return None."""
    by = {c["CellType"]: c for c in doc["CellTypeResults"]}
    if "Brightfield" in by:
        groups, kind = [by["Brightfield"]], "Brightfield"
    elif "Live" in by and "Dead" in by:
        groups, kind = [by["Live"], by["Dead"]], "Live+Dead"
    else:
        return None
    cells: List[Dict] = []
    gated = 0
    conc = 0.0
    for g in groups:
        ok = [c for c in g["Cells"] if c["IsValid"] and not c["IsGatedOut"]]
        # In four captures GatedCount includes IsValid=False objects. Follow GatedCount,
        # because it is the number Countess reports and converts to a concentration.
        if len(ok) != g["GatedCount"]:
            ok = [c for c in g["Cells"] if not c["IsGatedOut"]]
        if len(ok) != g["GatedCount"]:
            raise ValueError(f"cannot reproduce GatedCount: {len(ok)} vs {g['GatedCount']}")
        cells += ok
        gated += g["GatedCount"]
        conc += g["Concentration"]
    return kind, cells, gated, conc


def discover(data: Path) -> Tuple[List[Dict], Dict[str, Any]]:
    log: Dict[str, Any] = {"json_total": 0, "skipped": [], "duplicates": []}
    seen: Dict[str, str] = {}
    out: List[Dict] = []
    for jp in sorted(data.rglob("*_Cloud.json")):
        log["json_total"] += 1
        rel = str(jp.parent.relative_to(data))
        bf = jp.with_name(jp.name.replace("_Cloud.json", "_BF.tiff"))
        why = None
        if not bf.exists():
            why = "no matching BF.tiff"
        elif is_evicted(jp) or is_evicted(bf):
            why = "iCloud-evicted"
        if why:
            log["skipped"].append({"capture": rel, "reason": why})
            continue
        try:
            raw = jp.read_bytes()
            ref = reference_cells(json.loads(raw))
        except Exception as e:  # unreadable or inconsistent file: log and carry on
            log["skipped"].append({"capture": rel, "reason": f"unreadable: {e}"})
            continue
        md5 = hashlib.md5(raw).hexdigest()
        if md5 in seen:
            log["duplicates"].append({"capture": rel, "same_as": seen[md5]})
            continue
        seen[md5] = rel
        if ref is None:
            log["skipped"].append({"capture": rel, "reason": "fluorescence-only Countess result (no brightfield call)"})
            continue
        kind, cells, gated, conc = ref
        leaf = jp.parent.name
        out.append({
            "id": rel, "bf": str(bf), "date": leaf[:10], "ref_kind": kind, **classify(leaf),
            "n_ref": gated, "conc_ref": conc, "conc_per_cell": conc / gated if gated else None,
            "xy": np.array([(c["PosX"], c["PosY"]) for c in cells], float).reshape(-1, 2),
            "r": np.array([(c["RadiusMajor"] + c["RadiusMinor"]) / 2 for c in cells], float),
            "size_um": np.array([c["Size"] for c in cells], float),
            "ref_dead": sum(not c["IsAlive"] for c in cells) if kind == "Brightfield" else None,
        })
    dates = sorted({c["date"] for c in out})
    dev = set(dates[::2])  # alternate experiment dates: fixed before any tuning was run
    for c in out:
        c["split"] = "dev" if c["date"] in dev else "test"
        c["density"] = "low" if c["n_ref"] < LOW_MAX else "high" if c["n_ref"] > HIGH_MIN else "optimal"
    log["readable_unique_with_reference"] = len(out)
    return out, log


def radius_scale(caps: List[Dict]) -> float:
    """The brief's scale, 2*mean(radii)/Size, pooled once so clumping cannot shift it per capture."""
    return float(np.median(np.concatenate([2 * c["r"] / c["size_um"] for c in caps])))


# --------------------------------------------------------------------------- detection


def _detect_job(job: Tuple[str, str, Dict]) -> Dict:
    cid, path, kw = job
    res = CellDetector.analyze_image(path, DetectionParams(grid_mode=GridMode.FREE_FOV, **BASE, **kw))
    return {
        "id": cid,
        "cells": [[c.x, c.y, c.radius_px, c.confidence, c.core_contrast, int(c.is_live)] for c in res.cells],
        "engine_conc_dil1": res.summary.concentration_per_ml / res.params.dilution_factor,
        "ms": res.timings_ms["total"], "focus": res.quality.focus_score,
    }


def cache_path(cache: Path, name: str) -> Path:
    d = cache / engine_hash()
    d.mkdir(parents=True, exist_ok=True)
    return d / f"{name}.json"


def detect(caps: List[Dict], kw: Dict, name: str, cache: Path) -> Dict[str, Dict]:
    """Run one configuration, resuming from whatever is already cached."""
    if name == "tuned":
        name = f"tuned_s{kw['sensitivity']}_d{kw['min_cell_diameter_um']}"
    fp = cache_path(cache, name)
    done: Dict[str, Dict] = json.loads(fp.read_text()) if fp.exists() else {}
    todo = sorted((c for c in caps if c["id"] not in done), key=lambda c: -c["n_ref"])
    if todo:
        start = engine_hash()
        with ProcessPoolExecutor(WORKERS) as ex:
            for r in ex.map(_detect_job, [(c["id"], c["bf"], kw) for c in todo]):
                done[r["id"]] = r
        if engine_hash() != start:
            raise RuntimeError("engine source changed during the run; rerun this step")
        fp.write_text(json.dumps(done))
    return done


def arms(caps: List[Dict], cache: Path) -> Dict[str, Dict]:
    a = {
        "as_specified": dict(manual_px_per_micron=round(radius_scale(caps), 4)),
        "optical_scale": dict(manual_px_per_micron=PX_PER_UM_OPTICAL),
    }
    fp = cache_path(cache, "tuned_params")
    if fp.exists():
        a["tuned"] = json.loads(fp.read_text())["best"]
    return a


# --------------------------------------------------------------------------- matching


def match(gxy, gr, dxy, dr, cap_r: Optional[float] = None) -> Tuple[np.ndarray, np.ndarray]:
    """Max-cardinality, then min-distance, one-to-one matching within 1.25*max(r_ref, r_det).

    Hungarian assignment is solved per connected component of the feasible-pair graph,
    which gives the same optimum as the full matrix.
    """
    if not len(gxy) or not len(dxy):
        return np.empty(0, int), np.empty(0, int)
    if cap_r:
        gr, dr = np.minimum(gr, cap_r), np.minimum(dr, cap_r)
    reach = 1.25 * max(gr.max(), dr.max())
    pairs = cKDTree(gxy).query_ball_tree(cKDTree(dxy), reach)
    gi = np.repeat(np.arange(len(gxy)), [len(p) for p in pairs])
    di = np.array([j for p in pairs for j in p], int)
    d = np.linalg.norm(gxy[gi] - dxy[di], axis=1)
    ok = d <= 1.25 * np.maximum(gr[gi], dr[di])
    gi, di, d = gi[ok], di[ok], d[ok]
    n = len(gxy) + len(dxy)
    _, lab = connected_components(coo_matrix((np.ones(len(gi)), (gi, di + len(gxy))), (n, n)), directed=False)
    order = np.argsort(lab[gi], kind="stable")
    mg, md = [], []
    for idx in np.split(order, np.flatnonzero(np.diff(lab[gi][order])) + 1) if len(order) else []:
        ug, a = np.unique(gi[idx], return_inverse=True)
        ud, b = np.unique(di[idx], return_inverse=True)
        cost = np.full((len(ug), len(ud)), 1e6)
        cost[a, b] = d[idx]
        i, j = linear_sum_assignment(cost)
        keep = cost[i, j] < 1e5
        mg.append(ug[i[keep]])
        md.append(ud[j[keep]])
    return (np.concatenate(mg), np.concatenate(md)) if mg else (np.empty(0, int), np.empty(0, int))


def prf(tp: int, n_det: int, n_ref: int) -> Tuple[float, float, float]:
    p = tp / n_det if n_det else 0.0
    r = tp / n_ref if n_ref else 0.0
    return p, r, 2 * p * r / (p + r) if p + r else 0.0


def score(cap: Dict, det: Dict) -> Dict:
    a = np.array(det["cells"], float).reshape(-1, 6)
    gi, di = match(cap["xy"], cap["r"], a[:, :2], a[:, 2])
    si, _ = match(cap["xy"], cap["r"], a[:, :2], a[:, 2], SINGLE_CELL_RADIUS_CAP_PX)
    p, r, f = prf(len(gi), len(a), cap["n_ref"])
    ps, rs, fs = prf(len(si), len(a), cap["n_ref"])
    fp_mask = np.ones(len(a), bool)
    fp_mask[di] = False
    # Where do extra detections sit relative to cells Countess already outlined?
    inside = rim = 0
    for xy in a[fp_mask, :2]:
        rel = float(np.min(np.hypot(*(cap["xy"] - xy).T) / cap["r"]))
        inside += rel < 0.6
        rim += 0.6 <= rel < 1.3
    # Tight rule: detection centre within half a Countess radius of the Countess centre.
    ti, _ = match(cap["xy"], cap["r"] * 0.4, a[:, :2], np.zeros(len(a)))
    # Chance level: same detections, shifted by a quarter field (wrapped), so any match is accidental.
    sh = (a[:, :2] + [IMG_W / 4, IMG_H / 4]) % [IMG_W, IMG_H]
    ni, _ = match(cap["xy"], cap["r"], sh, a[:, 2])
    ratio = a[di, 2] / cap["r"][gi] if len(gi) else np.array([np.nan])
    return {
        "id": cap["id"], "cell_line": cap["cell_line"], "experiment": cap["experiment"], "date": cap["date"],
        "density": cap["density"], "split": cap["split"], "n_ref": cap["n_ref"], "n_det": len(a), "tp": len(gi),
        "fp": len(a) - len(gi), "fn": cap["n_ref"] - len(gi), "precision": p, "recall": r, "f1": f,
        "strict_precision": ps, "strict_recall": rs, "strict_f1": fs, "fp_inside_cell": int(inside), "fp_rim_or_gap": int(rim),
        "tight_f1": prf(len(ti), len(a), cap["n_ref"])[2], "chance_f1": prf(len(ni), len(a), cap["n_ref"])[2],
        "radius_ratio": float(np.median(ratio)), "conc_ref": cap["conc_ref"], "conc_per_cell": cap["conc_per_cell"],
        "conc_det": len(a) * cap["conc_per_cell"], "engine_conc_dil1": det["engine_conc_dil1"],
        "det_dead": int(np.sum(a[:, 5] == 0)), "ref_dead": cap["ref_dead"], "focus": det["focus"],
    }


# --------------------------------------------------------------------------- statistics


def deming(x: np.ndarray, y: np.ndarray, lam: float = 1.0) -> Tuple[float, float]:
    sxx, syy = np.var(x, ddof=1), np.var(y, ddof=1)
    sxy = np.cov(x, y, ddof=1)[0, 1]
    b = (syy - lam * sxx + np.sqrt((syy - lam * sxx) ** 2 + 4 * lam * sxy**2)) / (2 * sxy)
    return float(b), float(y.mean() - b * x.mean())


def lin_ccc(x: np.ndarray, y: np.ndarray) -> float:
    return float(2 * np.cov(x, y, ddof=0)[0, 1] / (np.var(x) + np.var(y) + (x.mean() - y.mean()) ** 2))


def agreement(rows: List[Dict]) -> Dict[str, Any]:
    if len(rows) < 3:
        return {"n": len(rows), "note": "too few captures for regression"}
    x = np.array([r["n_ref"] for r in rows], float)
    y = np.array([r["n_det"] for r in rows], float)
    lx, ly = np.log10(x), np.log10(np.maximum(y, 0.5))
    ols = sps.linregress(x, y)
    b, a = deming(x, y)
    lb, la = deming(lx, ly)
    pct = 100 * (y - x) / ((x + y) / 2)
    bias, sd = pct.mean(), pct.std(ddof=1)
    tp, nd, nr = (sum(r[k] for r in rows) for k in ("tp", "n_det", "n_ref"))
    micro = prf(tp, nd, nr)
    return {
        "n": len(rows), "ref_cells": int(nr), "det_cells": int(nd),
        "pearson_r": float(ols.rvalue), "r2": float(ols.rvalue**2),
        "ols_slope": float(ols.slope), "ols_intercept": float(ols.intercept),
        "deming_slope": b, "deming_intercept": a, "lin_ccc": lin_ccc(x, y),
        "log10_pearson_r": float(np.corrcoef(lx, ly)[0, 1]), "log10_deming_slope": lb,
        "log10_deming_intercept": la, "log10_lin_ccc": lin_ccc(lx, ly),
        "ba_bias_pct": float(bias), "ba_loa_low_pct": float(bias - 1.96 * sd), "ba_loa_high_pct": float(bias + 1.96 * sd),
        "mape_pct": float(np.mean(100 * np.abs(y - x) / x)),
        "mean_precision": float(np.mean([r["precision"] for r in rows])),
        "mean_recall": float(np.mean([r["recall"] for r in rows])),
        "mean_f1": float(np.mean([r["f1"] for r in rows])),
        "micro_precision": micro[0], "micro_recall": micro[1], "micro_f1": micro[2],
        "strict_mean_f1": float(np.mean([r["strict_f1"] for r in rows])),
        "strict_mean_precision": float(np.mean([r["strict_precision"] for r in rows])),
        "strict_mean_recall": float(np.mean([r["strict_recall"] for r in rows])),
        "tight_mean_f1": float(np.mean([r["tight_f1"] for r in rows])),
        "chance_mean_f1": float(np.mean([r["chance_f1"] for r in rows])),
        "fp_total": int(sum(r["fp"] for r in rows)), "fn_total": int(sum(r["fn"] for r in rows)),
        "fp_rim_or_gap_frac": sum(r["fp_rim_or_gap"] for r in rows) / max(sum(r["fp"] for r in rows), 1),
        "fp_inside_cell_frac": sum(r["fp_inside_cell"] for r in rows) / max(sum(r["fp"] for r in rows), 1),
        "median_radius_ratio_det_over_ref": float(np.nanmedian([r["radius_ratio"] for r in rows])),
    }


CI_KEYS = ("pearson_r", "lin_ccc", "ba_bias_pct", "mape_pct", "mean_precision", "mean_recall", "mean_f1", "deming_slope")


def cluster_ci(rows: List[Dict], n_boot: int = 1000) -> Dict[str, List[float]]:
    """95% bootstrap CI resampling experiment dates, since captures from one day are not independent."""
    rng = np.random.default_rng(0)
    by = defaultdict(list)
    for r in rows:
        by[r["date"]].append(r)
    keys = sorted(by)
    acc = defaultdict(list)
    for _ in range(n_boot):
        s = agreement([r for k in rng.choice(keys, len(keys)) for r in by[k]])
        for k in CI_KEYS:
            if k in s:
                acc[k].append(s[k])
    return {k: [float(v) for v in np.percentile(acc[k], [2.5, 97.5])] for k in CI_KEYS}


def paired_f1_gain(a: List[Dict], b: List[Dict]) -> List[float]:
    """Mean per-capture F1 change b - a with a 95% CI, resampling experiment dates."""
    by = defaultdict(list)
    for x, y in zip(a, b):
        assert x["id"] == y["id"]
        by[x["date"]].append(y["f1"] - x["f1"])
    rng, keys = np.random.default_rng(0), sorted(by)
    boot = [np.mean(np.concatenate([by[k] for k in rng.choice(keys, len(keys))])) for _ in range(2000)]
    return [float(np.mean([y["f1"] - x["f1"] for x, y in zip(a, b)])), *map(float, np.percentile(boot, [2.5, 97.5]))]


def cell_level(caps: List[Dict], det: Dict[str, Dict]) -> Dict[str, Any]:
    """Pooled per-cell facts: recall by border/touching status, Countess size of found vs missed cells,
    and the engine-style diameter against Countess Size on matched pairs."""
    cols = defaultdict(list)
    for c in caps:
        a = np.array(det[c["id"]]["cells"], float).reshape(-1, 6)
        gi, di = match(c["xy"], c["r"], a[:, :2], a[:, 2])
        hit = np.zeros(c["n_ref"], bool)
        hit[gi] = True
        edge = np.minimum(c["xy"].min(1), np.minimum(IMG_W - c["xy"][:, 0], IMG_H - c["xy"][:, 1]))
        d, j = cKDTree(c["xy"]).query(c["xy"], k=2)
        cols["hit"].append(hit)
        cols["border"].append(edge < c["r"] + 2)
        cols["touch"].append(d[:, 1] < c["r"] + c["r"][j[:, 1]])
        cols["size"].append(c["size_um"])
        cols["diam"].append(2 * a[di, 2] / PX_PER_UM_OPTICAL)
        cols["diam_size"].append(c["size_um"][gi])
        cols["dev"].append(np.full(len(gi), c["split"] == "dev"))
    v = {k: np.concatenate(x) for k, x in cols.items()}
    rec = lambda m: {"cells": int(m.sum()), "recall": float(v["hit"][m].mean())}
    small = v["size"] < 11
    k = float(np.median((v["diam_size"] / v["diam"])[v["dev"]]))
    err = (k * v["diam"] / v["diam_size"] - 1)[~v["dev"]]
    return {
        "border": rec(v["border"]), "interior": rec(~v["border"]), "touching": rec(v["touch"]), "isolated": rec(~v["touch"]),
        "size_under_11um": rec(small), "size_11um_or_more": rec(~small),
        "median_size_um_found": float(np.median(v["size"][v["hit"]])), "median_size_um_missed": float(np.median(v["size"][~v["hit"]])),
        "median_det_diameter_um": float(np.median(v["diam"])), "median_ref_size_um_matched": float(np.median(v["diam_size"])),
        "diameter_scale_factor_dev": k, "held_out_median_abs_diameter_error_pct_after_scaling": float(100 * np.median(np.abs(err))),
    }


def breakdown(rows: List[Dict], key: str) -> Dict[str, Dict]:
    return {g: agreement([r for r in rows if r[key] == g]) for g in sorted({r[key] for r in rows})}


# --------------------------------------------------------------------------- stages


def tune_subset(caps: List[Dict]) -> List[Dict]:
    """Up to 24 dev captures, evenly spaced in count, below 1500 cells to bound the run time."""
    dev = sorted((c for c in caps if c["split"] == "dev" and c["n_ref"] < 1500), key=lambda c: c["n_ref"])
    return [dev[i] for i in np.unique(np.linspace(0, len(dev) - 1, 24).astype(int))]


GRID = [dict(manual_px_per_micron=PX_PER_UM_OPTICAL, sensitivity=s, min_cell_diameter_um=d)
        for s, d in [(s, d) for s in (0.25, 0.40, 0.55, 0.70) for d in (6.0, 8.0, 10.0, 12.0)]
        # added after the first pass put the optimum in the (0.25, 6.0) corner
        + [(0.10, 6.0), (0.10, 5.0), (0.25, 5.0), (0.40, 5.0)]]


def stage_tune(caps: List[Dict], cache: Path, part: Optional[Tuple[int, int]] = None) -> None:
    sub = tune_subset(caps)
    grid = GRID[part[0]::part[1]] if part else GRID
    for kw in grid:
        detect(sub, kw, f"tune_s{kw['sensitivity']}_d{kw['min_cell_diameter_um']}", cache)
    names = [f"tune_s{kw['sensitivity']}_d{kw['min_cell_diameter_um']}" for kw in GRID]
    if not all(cache_path(cache, n).exists() for n in names):
        print("partial grid done")
        return
    table = []
    for kw, n in zip(GRID, names):
        s = agreement([score(c, detect(sub, kw, n, cache)[c["id"]]) for c in sub])
        table.append({"params": kw, **{k: s[k] for k in ("mean_precision", "mean_recall", "mean_f1", "ba_bias_pct", "mape_pct")}})
    best = max(table, key=lambda t: t["mean_f1"])
    cache_path(cache, "tuned_params").write_text(json.dumps({"best": best["params"], "grid": table, "n_dev": len(sub)}, indent=1))
    for t in table:
        print({k: round(v, 3) for k, v in t["params"].items()}, {k: round(v, 3) for k, v in t.items() if k != "params"})
    print("BEST", best["params"])


def stage_runtime(caps: List[Dict], cache: Path) -> None:
    """Serial, single process. Timing inside the pool would be inflated by contention."""
    s = sorted(caps, key=lambda c: c["n_ref"])
    pick = [s[i] for i in np.linspace(0, len(s) - 1, 11).astype(int)]
    kw = arms(caps, cache)["optical_scale"]
    _detect_job((pick[0]["id"], pick[0]["bf"], kw))  # warm-up
    rows = []
    for c in pick:
        r = _detect_job((c["id"], c["bf"], kw))
        rows.append({"id": c["id"], "n_ref": c["n_ref"], "n_det": len(r["cells"]), "ms": r["ms"]})
        print(rows[-1])
    cache_path(cache, "runtime").write_text(json.dumps({"rows": rows, "load_avg": os.getloadavg()}))


def instrumented_detector(log: List[Tuple[float, float, float, str]]):
    """Copy of CellDetector whose validation step logs why it rejected each candidate.

    Built from the live source at run time, so gate names track detector.py as it changes.
    """
    src = Path(cytocount.detector.__file__).read_text().split("\n")
    a = next(i for i, l in enumerate(src) if "def _validate_candidate" in l)
    b = next(i for i, l in enumerate(src[a + 1:], a + 1) if l.startswith("    @staticmethod"))
    cond = ""
    for i in range(a, b):
        if re.match(r"\s*if .*:\s*$", src[i]):
            cond = src[i].strip()[3:-1]
        if src[i].strip() == "return None":
            src[i] = src[i].replace("return None", f"return _log(cand, {cond!r})")
    for i, l in enumerate(src):  # the size gate that runs before validation drops peaks silently
        if re.match(r"\s*if r_w < min_r", l) and src[i + 1].strip() == "continue":
            src[i + 1] = src[i + 1].replace("continue", f"_log(cand, {'size pre-gate, ' + l.strip()[3:-1]!r}); continue")
    ns: Dict[str, Any] = {"__name__": "cytocount._instrumented", "__package__": "cytocount"}
    ns["_log"] = lambda cand, why: log.append((cand["x"], cand["y"], cand["r"], why))
    exec(compile("\n".join(src), "detector_instrumented", "exec"), ns)
    return ns["CellDetector"]


def _attribute_job(job: Tuple[Dict, Dict]) -> Dict:
    cap, kw = job
    log: List[Tuple[float, float, float, str]] = []
    det = instrumented_detector(log)
    res = det.analyze_image(cap["bf"], DetectionParams(grid_mode=GridMode.FREE_FOV, **BASE, **kw))
    d = np.array([(c.x, c.y, c.radius_px) for c in res.cells], float).reshape(-1, 3)
    gi, _ = match(cap["xy"], cap["r"], d[:, :2], d[:, 2])
    miss = np.setdiff1d(np.arange(cap["n_ref"]), gi)
    scale = min(1.0, 1280 / IMG_W)
    rej = np.array([(x / scale, y / scale) for x, y, _, _ in log], float).reshape(-1, 2)
    why: Counter = Counter()
    for k in miss:
        near_det = len(d) and np.any(np.hypot(*(d[:, :2] - cap["xy"][k]).T) <= max(cap["r"][k], 12))
        near = np.hypot(*(rej - cap["xy"][k]).T) if len(rej) else np.array([])
        if near_det:
            why["detection present but matched to another Countess cell"] += 1
        elif len(near) and near.min() <= max(cap["r"][k], 12) * 0.8:
            why["gate: " + log[int(near.argmin())][3]] += 1
        else:
            why["no candidate reached validation"] += 1
    return {"id": cap["id"], "fn": len(miss), "why": dict(why)}


def stage_attribute(caps: List[Dict], cache: Path) -> None:
    kw = arms(caps, cache)["as_specified"]
    sub = [c for c in caps if c["n_ref"] < 1500]
    sub = sorted(sub, key=lambda c: c["n_ref"])[::2]
    with ProcessPoolExecutor(WORKERS) as ex:
        rows = list(ex.map(_attribute_job, [(c, kw) for c in sub]))
    tot: Counter = Counter()
    for r in rows:
        tot.update(r["why"])
    cache_path(cache, "attribution").write_text(json.dumps({"n_captures": len(rows), "fn_total": sum(r["fn"] for r in rows), "why": tot.most_common()}, indent=1))
    for k, v in tot.most_common():
        print(v, k)


def _ablate_job(job: Tuple[Dict, Dict, bool]) -> Dict:
    """Re-run with only the live-peak size pre-gate relaxed (0.68 -> 0.60), nothing else changed."""
    cap, kw, relax = job
    src = Path(cytocount.detector.__file__).read_text()
    if relax:
        src = src.replace("if r_w < min_r * 0.68", "if r_w < min_r * 0.60")
    ns: Dict[str, Any] = {"__name__": "cytocount._ablated", "__package__": "cytocount"}
    exec(compile(src, "detector_ablated", "exec"), ns)
    res = ns["CellDetector"].analyze_image(cap["bf"], DetectionParams(grid_mode=GridMode.FREE_FOV, **BASE, **kw))
    return score(cap, {"cells": [[c.x, c.y, c.radius_px, c.confidence, c.core_contrast, int(c.is_live)] for c in res.cells],
                       "engine_conc_dil1": 0.0, "focus": 0.0})


def stage_ablate(caps: List[Dict], cache: Path) -> None:
    if Path(cytocount.detector.__file__).read_text().count("if r_w < min_r * 0.68") != 1:
        print("size pre-gate is no longer 0.68 in detector.py; ablation skipped")
        cache_path(cache, "ablation").write_text("null")
        return
    kw = arms(caps, cache)["as_specified"]
    sub = sorted((c for c in caps if c["split"] == "test" and c["n_ref"] < 1500), key=lambda c: c["n_ref"])
    sub = [sub[i] for i in np.unique(np.linspace(0, len(sub) - 1, 24).astype(int))]
    out = {}
    with ProcessPoolExecutor(WORKERS) as ex:
        for name, relax in (("gate_0.68_current", False), ("gate_0.60", True)):
            out[name] = agreement(list(ex.map(_ablate_job, [(c, kw, relax) for c in sub])))
            print(name, {k: round(out[name][k], 3) for k in ("n", "mean_precision", "mean_recall", "mean_f1", "ba_bias_pct")})
    cache_path(cache, "ablation").write_text(json.dumps(out))


# --------------------------------------------------------------------------- prototype fix


def _profile_job(job: Tuple[str, str, List]) -> Dict:
    """Angular-median radial profile of flat-fielded luma around each detection (working pixels)."""
    from scipy import ndimage
    from cytocount.preprocessing import ImagePreprocessor, load_image_rgb

    cid, path, cells = job
    prep = ImagePreprocessor.preprocess(load_image_rgb(path), max_dim=1280)
    a = np.array(cells, float).reshape(-1, 6)
    bg = float(np.median(prep.flat_luma))
    radii = np.arange(0, 20.01, 0.5)
    th = np.linspace(0, 2 * np.pi, 16, endpoint=False)
    xs = a[:, 0, None, None] * prep.scale_factor + radii[None, :, None] * np.cos(th)
    ys = a[:, 1, None, None] * prep.scale_factor + radii[None, :, None] * np.sin(th)
    v = ndimage.map_coordinates(prep.flat_luma, [ys, xs], order=1, mode="nearest") - bg
    prof = np.median(v, axis=2)
    core = prof[:, :3].mean(1)
    feats = []
    for k in range(len(a)):
        q = prof[k]
        lim = q[3:29].min()
        # first dark-ring minimum at least 60% as deep as the deepest one in range
        i = next((i for i in range(3, 29) if q[i] <= 0.6 * lim and q[i] <= q[i - 1] and q[i] <= q[i + 1]), 3 + int(q[3:29].argmin()))
        out = next((j for j in range(i, len(q)) if q[j] >= 0.25 * q[i]), len(q) - 1)
        band = v[k, max(i - 3, 1): i + 4]
        cover = float(np.mean(band.min(0) < -0.05))
        feats.append([float(core[k]), float(-q[i]), float(radii[out] / prep.scale_factor), cover])
    return {"id": cid, "feats": feats}


def refine(det: Dict, feats: List, core_min: float, sep: float, r_min: float) -> Dict:
    """Prototype post-filter: true outer radius, core brighter than the GLOBAL background,
    and greedy suppression of weaker hits within `sep` outer radii of a stronger one."""
    a = np.array(det["cells"], float).reshape(-1, 6)
    f = np.array(feats, float).reshape(-1, 4)
    dark = a[:, 4] < 0
    ok = (dark | (f[:, 0] >= core_min)) & (f[:, 2] >= r_min)
    a, f = a[ok], f[ok]
    if not len(a):
        return {**det, "cells": []}
    strength = np.abs(f[:, 0]) + f[:, 1]
    tree = cKDTree(a[:, :2])
    alive = np.ones(len(a), bool)
    for k in np.argsort(-strength):
        if alive[k]:
            for j in tree.query_ball_point(a[k, :2], sep * min(f[k, 2], 30.0)):
                if j != k and strength[j] <= strength[k]:
                    alive[j] = False
    a[:, 2] = f[:, 2]
    return {**det, "cells": a[alive].tolist()}


def stage_prototype(caps: List[Dict], cache: Path) -> None:
    """Tune the prototype on dev dates only; `report` scores it on the held-out dates."""
    det = detect(caps, arms(caps, cache)["optical_scale"], "optical_scale", cache)
    fp = cache_path(cache, "profiles")
    if not fp.exists():
        with ProcessPoolExecutor(WORKERS) as ex:
            fp.write_text(json.dumps({r["id"]: r["feats"] for r in ex.map(_profile_job, [(c["id"], c["bf"], det[c["id"]]["cells"]) for c in caps])}))
    feats = json.loads(fp.read_text())
    sub, grid = tune_subset(caps), []
    for core_min in (0.0, 0.04, 0.08, 0.12):
        for sep in (0.0, 0.7, 0.9, 1.1, 1.3):
            for r_min in (0.0, 6.0, 8.0, 9.0, 10.0):
                s = agreement([score(c, refine(det[c["id"]], feats[c["id"]], core_min, sep, r_min)) for c in sub])
                grid.append({"params": dict(core_min=core_min, sep=sep, r_min=r_min), **{k: s[k] for k in ("mean_precision", "mean_recall", "mean_f1", "ba_bias_pct")}})
    grid.sort(key=lambda g: -g["mean_f1"])
    cache_path(cache, "prototype_params").write_text(json.dumps({"best": grid[0]["params"], "grid": grid}, indent=1))
    for g in grid[:6] + [g for g in grid if g["params"]["sep"] == 0 and g["params"]["r_min"] == 0]:
        print(g["params"], {k: round(v, 3) for k, v in g.items() if k != "params"})


# --------------------------------------------------------------------------- figures

INK, MUTED, GRIDC = "#191919", "#666666", "#e6e6e6"
LINES = {"HEK293T": ("#257de0", "o"), "N2a": ("#f47230", "s"), "unspecified": ("#8a8a8a", "^")}
TP_C, FP_C, FN_C = "#338ced", "#ff8a3d", "#00d4aa"


def fig_agreement(rows: List[Dict], s: Dict, ci: Dict, path: Path) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams.update({"font.size": 10, "axes.edgecolor": MUTED, "axes.labelcolor": INK, "text.color": INK,
                         "xtick.color": MUTED, "ytick.color": MUTED, "axes.spines.top": False, "axes.spines.right": False})
    x = np.array([r["n_ref"] for r in rows], float)
    y = np.array([r["n_det"] for r in rows], float)
    fig, (a, b) = plt.subplots(1, 2, figsize=(12.5, 5.6), dpi=200)
    lim = np.array([25, 5000])
    a.plot(lim, lim, "--", color=MUTED, lw=1.2, label="identity")
    g = np.geomspace(*lim, 200)
    a.plot(g, s["deming_slope"] * g + s["deming_intercept"], color=INK, lw=1.6, label="Deming fit")
    for ax, yy in ((a, y), (b, 100 * (y - x) / ((x + y) / 2))):
        xx = x if ax is a else (x + y) / 2
        for name, (c, m) in LINES.items():
            k = np.array([r["cell_line"] == name for r in rows])
            ax.scatter(xx[k], yy[k], s=38, c=c, marker=m, edgecolors="white", linewidths=0.8, zorder=3, label=f"{name} (n={k.sum()})")
        ax.set_xscale("log")
        ax.grid(color=GRIDC, lw=0.7)
        ax.set_axisbelow(True)
    a.set_yscale("log")
    a.set(xlim=lim, ylim=lim, xlabel="Countess 3 FL count per field", ylabel="CytoCount count per field")
    a.set_title("Counts agree across two orders of magnitude", loc="left", fontsize=11.5, fontweight="bold")
    a.text(0.97, 0.05, f"n = {s['n']} captures\nPearson r = {s['pearson_r']:.3f}   R² = {s['r2']:.3f}\n"
           f"Lin's ρc = {s['lin_ccc']:.3f}\nDeming: y = {s['deming_slope']:.3f}x {s['deming_intercept']:+.1f}\n"
           f"log–log r = {s['log10_pearson_r']:.3f}", transform=a.transAxes, ha="right", va="bottom", fontsize=9)
    a.legend(frameon=False, fontsize=9, loc="upper left")
    lo, hi, m = s["ba_loa_low_pct"], s["ba_loa_high_pct"], s["ba_bias_pct"]
    b.axhline(0, color=MUTED, lw=1, ls=":")
    b.axhline(m, color=INK, lw=1.6)
    for v in (lo, hi):
        b.axhline(v, color=INK, lw=1.1, ls="--")
    b.set_xlim(25, 9000)
    for v, t in ((m, f"bias {m:+.1f}%"), (hi, f"+1.96 SD {hi:+.1f}%"), (lo, f"−1.96 SD {lo:+.1f}%")):
        below = v == lo
        b.annotate(t, (8800, v), xytext=(0, -4 if below else 3), textcoords="offset points", ha="right", va="top" if below else "bottom", fontsize=9)
    b.set(xlabel="mean of the two counts", ylabel="CytoCount − Countess (% of mean)")
    b.set_title("Per-capture differences reach about ±20%", loc="left", fontsize=11.5, fontweight="bold")
    fig.text(0.01, 0.005, "Default CytoCount settings, scale as specified in the brief. Counts × 2,616 give cells/mL for both methods, so a "
             "concentration plot has the same shape. ‘Unspecified’: folder name gives no cell line.", fontsize=8, color=MUTED)
    fig.tight_layout(rect=(0, 0.03, 1, 1))
    fig.savefig(path)
    plt.close(fig)


def pick_panels(caps: List[Dict], rows: List[Dict]) -> List[Tuple[str, Dict, Dict]]:
    """Panels are chosen by rule, not by eye."""
    R = {r["id"]: r for r in rows}

    def med(sel: List[Dict]) -> Dict:
        o = sorted(sel, key=lambda c: R[c["id"]]["f1"])
        return o[len(o) // 2]

    def touching(c: Dict) -> float:
        d, j = cKDTree(c["xy"]).query(c["xy"], k=2)
        return float(np.mean(d[:, 1] < c["r"] + c["r"][j[:, 1]]))

    mid = [c for c in caps if c["density"] == "optimal"]
    used: List[str] = []
    out = []
    for title, fn in (
        ("Hardest outlier (lowest F1)", lambda: min(caps, key=lambda c: R[c["id"]]["f1"])),
        ("High density (most cells)", lambda: max((c for c in caps if c["id"] not in used), key=lambda c: c["n_ref"])),
        ("Low density (fewest cells)", lambda: min((c for c in caps if c["id"] not in used), key=lambda c: c["n_ref"])),
        ("Clumped (most touching cells)", lambda: max((c for c in mid if c["id"] not in used), key=touching)),
        ("HEK293T, mid density (median F1)", lambda: med([c for c in mid if c["cell_line"] == "HEK293T" and c["id"] not in used])),
        ("N2a, mid density (median F1)", lambda: med([c for c in mid if c["cell_line"] == "N2a" and c["id"] not in used])),
    ):
        c = fn()
        used.append(c["id"])
        out.append((title, c, R[c["id"]]))
    return [out[i] for i in (4, 5, 2, 1, 3, 0)]


def fig_overlays(caps: List[Dict], rows: List[Dict], det: Dict[str, Dict], path: Path) -> List[Dict]:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from matplotlib.lines import Line2D
    from PIL import Image

    W, H = 648, 486  # 1/16 of the field: 4x4 tiles
    fig, axes = plt.subplots(2, 3, figsize=(15, 8.6), dpi=200)
    meta = []
    for ax, (title, c, r) in zip(axes.flat, pick_panels(caps, rows)):
        a = np.array(det[c["id"]]["cells"], float).reshape(-1, 6)
        gi, di = match(c["xy"], c["r"], a[:, :2], a[:, 2])
        fn = np.setdiff1d(np.arange(c["n_ref"]), gi)
        fp = np.setdiff1d(np.arange(len(a)), di)
        tiles = []
        for ty in range(4):
            for tx in range(4):
                o = np.array([tx * W, ty * H])
                inn = lambda q: int(np.sum(np.all((q >= o) & (q < o + [W, H]), axis=1)))
                tp_, fn_, fp_ = inn(c["xy"][gi]), inn(c["xy"][fn]), inn(a[fp, :2])
                tiles.append((tp_ + fn_, 2 * tp_ / max(2 * tp_ + fn_ + fp_, 1), o))
        need = np.median([t[0] for t in tiles])
        # the tile whose local F1 is closest to the whole capture, among tiles with typical cell numbers
        o = min((t for t in tiles if t[0] >= need), key=lambda t: abs(t[1] - r["f1"]))[2]
        im = np.array(Image.open(c["bf"]))
        crop = im[o[1]:o[1] + H, o[0]:o[0] + W]
        ax.imshow(crop, cmap="gray", vmin=np.percentile(crop, 0.2), vmax=np.percentile(crop, 99.8), extent=(o[0], o[0] + W, o[1] + H, o[1]))
        for k in gi:
            ax.add_patch(plt.Circle(c["xy"][k], c["r"][k], fill=False, ec=TP_C, lw=1.3))
        ax.plot(a[di, 0], a[di, 1], ".", color=TP_C, ms=3)
        for k in fn:
            ax.add_patch(plt.Circle(c["xy"][k], c["r"][k], fill=False, ec=FN_C, lw=1.5, ls=(0, (3, 1.5))))
        ax.plot(a[fp, 0], a[fp, 1], "x", color=FP_C, ms=6, mew=1.7)
        ax.set(xlim=(o[0], o[0] + W), ylim=(o[1] + H, o[1]), xticks=[], yticks=[])
        bar = 100 * PX_PER_UM_OPTICAL
        ax.plot([o[0] + 18, o[0] + 18 + bar], [o[1] + H - 18] * 2, color="white", lw=3)
        ax.text(o[0] + 18, o[1] + H - 26, "100 µm", color="white", fontsize=8)
        ax.set_title(f"{title if c['cell_line'] in title else title + ', ' + c['cell_line']}\nwhole field: Countess {r['n_ref']}, CytoCount {r['n_det']}, "
                     f"P {r['precision']:.2f}  R {r['recall']:.2f}  F1 {r['f1']:.2f}", fontsize=9.5, loc="left", color=INK)
        meta.append({"panel": title, "id": c["id"], "f1": r["f1"], "tile_origin_px": [int(v) for v in o]})
    fig.legend(handles=[
        Line2D([], [], marker="o", mfc="none", mec=TP_C, ls="", ms=10, mew=1.6, label="TP: both methods (Countess outline, CytoCount centre dot)"),
        Line2D([], [], marker="x", color=FP_C, ls="", ms=9, mew=2, label="FP: CytoCount only"),
        Line2D([], [], color=FN_C, ls=(0, (3, 1.5)), lw=2, label="FN: Countess only (outline)"),
    ], loc="lower center", ncol=3, frameon=False, fontsize=10)
    fig.tight_layout(rect=(0, 0.04, 1, 1), h_pad=2.5)
    fig.savefig(path)
    plt.close(fig)
    return meta


def fig_sheet(caps: List[Dict], det: Dict[str, Dict], kind: str, path: Path) -> None:
    """60 random disagreements: Countess outlines in cyan, CytoCount hits as yellow +, the case in red."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    from PIL import Image

    pool = []
    for i, c in enumerate(caps):
        a = np.array(det[c["id"]]["cells"], float).reshape(-1, 6)
        gi, di = match(c["xy"], c["r"], a[:, :2], a[:, 2])
        pts = np.delete(a[:, :2], di, 0) if kind == "fp" else np.delete(c["xy"], gi, 0)
        pool += [(i, q) for q in pts]
    pick = [pool[j] for j in np.random.default_rng(1).choice(len(pool), 60, replace=False)]
    fig, ax = plt.subplots(6, 10, figsize=(20, 12.8), dpi=90)
    H = 38
    for n, (x, (i, q0)) in enumerate(zip(ax.flat, pick)):
        c = caps[i]
        a = np.array(det[c["id"]]["cells"], float)
        X, Y = map(int, q0)
        im = np.pad(np.array(Image.open(c["bf"])), 40, constant_values=0)
        x.imshow(im[Y + 40 - H:Y + 40 + H, X + 40 - H:X + 40 + H], cmap="gray", extent=(X - H, X + H, Y + H, Y - H), vmin=40, vmax=220)
        for q, r in zip(c["xy"], c["r"]):
            if abs(q - q0).max() < 90:
                x.add_patch(plt.Circle(q, r, fill=False, ec="cyan", lw=1))
        near = a[np.abs(a[:, :2] - q0).max(1) < H]
        x.plot(near[:, 0], near[:, 1], "y+", ms=8)
        x.plot(*q0, "rx", ms=10, mew=2)
        x.set(xlim=(X - H, X + H), ylim=(Y + H, Y - H))
        x.set_title(f"{n}: {c['cell_line']} n={c['n_ref']}", fontsize=8)
        x.axis("off")
    what = "CytoCount-only detections" if kind == "fp" else "Countess-only cells"
    fig.suptitle(f"60 random {what} (red x). Cyan: Countess outline. Yellow +: CytoCount hit.", fontsize=13)
    fig.tight_layout(rect=(0, 0, 1, 0.98))
    fig.savefig(path)
    plt.close(fig)


# --------------------------------------------------------------------------- report


def rounded(o: Any) -> Any:
    if isinstance(o, dict):
        return {k: rounded(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [rounded(v) for v in o]
    if isinstance(o, np.integer):
        return int(o)
    return round(float(o), 4) if isinstance(o, (float, np.floating)) else o


def md_table(head: List[str], body: List[List[Any]]) -> str:
    return "\n".join("| " + " | ".join(map(str, r)) + " |" for r in [head, ["---"] * len(head)] + body)


REVIEWED_ENGINE = "b60969ba2aea"  # engine version the hand-written findings describe


def write_markdown(o: Dict, rows: List[Dict]) -> None:
    S, T, ci = o["summary"], o["scan"], o["ci95_bootstrap_by_date"]
    m, ho = S["as_specified"]["all"], {n: S[n]["held_out"] for n in S}
    c = ci["all"]
    label = {"as_specified": f"Default, scale {o['scale']['radius_over_size_px_per_um']:.3f} px/µm (as briefed)",
             "optical_scale": "Default, optical scale 1.148 px/µm",
             "tuned": f"Tuned: sensitivity {o['tuning']['best']['sensitivity']}, min diameter {o['tuning']['best']['min_cell_diameter_um']} µm",
             "prototype": "Prototype post-filter (code change needed)"}
    pc = lambda v: f"{100 * v:.1f}%"
    arm_rows = [[label[n], f"{a['pearson_r']:.3f}", f"{a['lin_ccc']:.3f}", f"{a['ba_bias_pct']:+.1f}%", f"{a['ba_loa_low_pct']:+.1f} to {a['ba_loa_high_pct']:+.1f}%",
                 f"{a['mape_pct']:.1f}%", pc(a["mean_precision"]), pc(a["mean_recall"]), pc(a["mean_f1"])] for n, a in ho.items()]

    def group_rows(b: Dict, order: Optional[List[str]] = None) -> List[List[Any]]:
        return [[g, a["n"], a["ref_cells"], f"{a['pearson_r']:.3f}", f"{a['lin_ccc']:.3f}", f"{a['ba_bias_pct']:+.1f}%", f"{a['mape_pct']:.1f}%",
                 pc(a["mean_precision"]), pc(a["mean_recall"]), pc(a["mean_f1"]), pc(a["chance_mean_f1"])]
                for g in (order or b) for a in [b[g]] if "pearson_r" in a]

    gh = ["Group", "n", "Countess cells", "r", "ρc", "Bias", "MAPE", "Precision", "Recall", "F1", "Chance F1"]
    b, bp = o["breakdown_as_specified"], o["breakdown_prototype_held_out"]
    ab, w, rt = o["size_gate_ablation_held_out"], o["fn_attribution"], o["runtime"]
    if ab is None or o["engine_sha256_12"] != REVIEWED_ENGINE:
        print("WARNING: engine changed since the findings text was written. JSON and figures are current; Markdown NOT rewritten.")
        return
    a0, a1 = ab["gate_0.68_current"], ab["gate_0.60"]
    cl, clp, opt = o["cell_level"]["as_specified"], o["cell_level"]["prototype"], S["optical_scale"]["all"]
    step = {(g["params"]["sep"], g["params"]["r_min"]): g["mean_f1"] for g in o["prototype_single_steps_dev"]}
    ratio = o["scale"]["engine_concentration_over_countess_volume"]
    dead_ref = sum(r["ref_dead"] or 0 for r in rows)
    dead_det = sum(r["det_dead"] for r in rows)
    worst = sorted(rows, key=lambda r: r["f1"])[:5]
    lo_c, hi_c = o["density_cutoffs_cells_per_field"]
    P = o["prototype"]["best"]
    gain = {k: f"{100 * v[0]:+.1f} points (95% CI {100 * v[1]:+.1f} to {100 * v[2]:+.1f})" for k, v in o["paired_f1_gain_held_out"].items()}
    text = f"""# CytoCount vs Countess 3 FL on real brightfield captures

[Contains Unverified Content] Items marked [Inference] were not directly tested.

**Total counts agree closely, but individual cells agree less well, and part of the count agreement is cancelling errors.**
Across {m['n']} captures ({m['ref_cells']:,} Countess cells), default CytoCount gave Pearson r = {m['pearson_r']:.3f}, Lin's ρc = {m['lin_ccc']:.3f} and a mean count bias of {m['ba_bias_pct']:+.1f}%.
At cell level, mean precision was {pc(m['mean_precision'])}, recall {pc(m['mean_recall'])} and F1 {pc(m['mean_f1'])}. The {m['fp_total']:,} extra detections nearly offset the {m['fn_total']:,} missed cells.

**The small bias depends on a scale that is physically wrong.** Those figures use the scale derived as the brief asked ({o['scale']['radius_over_size_px_per_um']:.3f} px/µm; the brief expected about 1.59). At the true optical scale of 1.148 px/µm, the same default settings overcount by {opt['ba_bias_pct']:.1f}% (ρc {opt['lin_ccc']:.3f}, F1 {pc(opt['mean_f1'])}).

Countess is a reference method here, not ground truth. Precision and recall measure agreement with Countess, and no human count was available.

## Agreement, all {m['n']} captures, default settings

| Measure | Value | 95% CI (bootstrap over experiment dates) |
| --- | --- | --- |
| Pearson r (R²) | {m['pearson_r']:.4f} ({m['r2']:.4f}) | {c['pearson_r'][0]:.3f} to {c['pearson_r'][1]:.3f} |
| Pearson r, log–log | {m['log10_pearson_r']:.4f} | |
| Lin's ρc | {m['lin_ccc']:.4f} | {c['lin_ccc'][0]:.3f} to {c['lin_ccc'][1]:.3f} |
| OLS | y = {m['ols_slope']:.3f}x {m['ols_intercept']:+.1f} | |
| Deming (λ = 1) | y = {m['deming_slope']:.3f}x {m['deming_intercept']:+.1f} | slope {c['deming_slope'][0]:.3f} to {c['deming_slope'][1]:.3f} |
| Bland–Altman bias | {m['ba_bias_pct']:+.1f}% | {c['ba_bias_pct'][0]:+.1f} to {c['ba_bias_pct'][1]:+.1f}% |
| 95% limits of agreement | {m['ba_loa_low_pct']:+.1f}% to {m['ba_loa_high_pct']:+.1f}% | |
| Mean absolute % error | {m['mape_pct']:.1f}% | {c['mape_pct'][0]:.1f} to {c['mape_pct'][1]:.1f}% |
| Mean precision / recall / F1 | {pc(m['mean_precision'])} / {pc(m['mean_recall'])} / {pc(m['mean_f1'])} | F1 {pc(c['mean_f1'][0])} to {pc(c['mean_f1'][1])} |
| Pooled precision / recall / F1 | {pc(m['micro_precision'])} / {pc(m['micro_recall'])} / {pc(m['micro_f1'])} | |
| F1, centres within half a Countess radius | {pc(m['tight_mean_f1'])} | |
| F1 expected by chance (shifted detections) | {pc(m['chance_mean_f1'])} | |

Matching is one-to-one Hungarian within 1.25 × the larger radius. Capping radii at {SINGLE_CELL_RADIUS_CAP_PX:.0f} px, so a merged Countess blob cannot claim a distant cell, gives F1 {pc(m['strict_mean_f1'])}.

![Regression and Bland–Altman](countess_regression_bland_altman.png)

## Which settings to use

Settings were tuned on alternate experiment dates. This table uses only the {ho['as_specified']['n']} held-out captures.

{md_table(["Configuration", "r", "ρc", "Bias", "Limits of agreement", "MAPE", "Precision", "Recall", "F1"], arm_rows)}

The prototype is a post-filter in the benchmark script, not a change to the engine. Its parameters (core_min {P['core_min']}, separation {P['sep']} radii, minimum outer radius {P['r_min']} px) were chosen on the dev dates. It ran on detections made at 1.148 px/µm.

Paired F1 change on held-out captures: tuned vs default {gain['tuned minus as_specified']}; prototype vs default {gain['prototype minus as_specified']}; prototype vs tuned {gain['prototype minus tuned']}.
The best sensitivity is the lowest value the engine documents (0.1), so the optimum may lie beyond the range tested.

## The 1.5–1.6 px/µm scale is not the optical scale

The brief derived scale from `2 × mean radius / Size`. That gives {o['scale']['radius_over_size_px_per_um']:.3f} px/µm here, but the true scale is **1.148 px/µm**:

- `Concentration / GatedCount` is 2,615.9 per mL per cell, a counting volume of {o['scale']['counting_volume_ul']:.4f} µL. At 0.1 mm depth, a 2592 × 1944 field then needs 1.148 px/µm.
- Thermo lists the counting area as 2.26 × 1.69 mm (3.82 mm²), and 2592 px / 2.26 mm = 1.147. [Countess 3 specifications](https://www.thermofisher.com/ee/en/home/life-science/cell-analysis/cell-analysis-instruments/automated-cell-counters/models/countess-3.html)
- Radii and areas of every cell in the four fluorescence-only captures give 1.1481 exactly.

Brightfield radii appear to include the dark halo while `Size` does not [Inference]. Using the briefed scale in `FREE_FOV` mode inflates CytoCount's own cells/mL by **{ratio['as_specified']:.2f}×**; at 1.148 the factor is {ratio['optical_scale']:.2f}×. The default `dilution_factor = 2.0` doubles it again.

Concentrations in this report use Countess's own cells/mL per counted cell, so they repeat the count comparison and add no independent evidence. Twelve captures carry a 10× larger factor, probably a dilution setting [Inference]. Raw concentrations were therefore not pooled.

## Breakdown, default settings

{md_table(gh, group_rows(b["cell_line"]))}

{md_table(gh, group_rows(b["density"], ["low", "optimal", "high"]))}

{md_table(gh, group_rows(b["experiment"]))}

Density uses the engine's own cut-offs of 20 and 200 cells/mm²: under {lo_c:.0f} and over {hi_c:.0f} cells per field. "Unspecified" means the folder name gives no cell line. "Chance F1" rises with density, so high-density F1 is less informative than it looks.

Prototype on held-out dates:

{md_table(gh, group_rows(bp["cell_line"]) + group_rows(bp["density"], ["low", "optimal", "high"]))}

## What goes wrong

![Overlays](countess_visual_overlays.png)

**1. Ghost hits between and beside cells.** {pc(m['fp_rim_or_gap_frac'])} of extra detections sit on the rim of a cell Countess outlined, or in the gap next to it; {pc(m['fp_inside_cell_frac'])} are second hits inside one. In a [random sample of 60](countess_disagreements_fp.png), I judged about 50 to be rim or gap ghosts, 7 debris and 3 real cells that Countess missed (one unblinded reading).
The gap between dark halos looks like a small bright core with a dark ring. It is also slightly brighter than the global background, so it passes the existing brightness gate (`detector.py:212`). Raising that gate lost real cells as fast as it removed ghosts. Outer size separates the two far better.

**2. The detected radius is the bright core, not the cell.** CytoCount's radius is {m['median_radius_ratio_det_over_ref']:.2f}× the Countess radius (median). Duplicate removal only merges hits closer than 0.72 × that radius, so ghosts survive. At 1.148 px/µm the reported diameter has a median of {cl['median_det_diameter_um']:.1f} µm, against {cl['median_ref_size_um_matched']:.1f} µm for the same cells in Countess. So `min_cell_diameter_um` does not filter on real cell size.

**3. Small cells and border cells are missed, often before validation.** Recall across all captures:

{md_table(["Cells", "Number", "Recall"], [[t, f"{cl[k]['cells']:,}", pc(cl[k]['recall'])] for t, k in (("Countess size under 11 µm", "size_under_11um"), ("Countess size 11 µm or more", "size_11um_or_more"), ("Touching the image border", "border"), ("Interior", "interior"), ("Overlapping a neighbour's outline", "touching"), ("Isolated", "isolated"))])}

Clumping barely changes recall; it mostly creates ghosts. Many missed cells look normal in the [random sample of 60](countess_disagreements_fn.png), and the gate log explains why. In {w['n_captures']} captures with {w['fn_total']:,} misses:

{md_table(["Misses", "Where the cell was lost"], [[n, f"`{k}`"] for k, n in w["why"][:8]])}

One cause is a bug. The smallest scale yields `r = 0.65 × min_r` ([detector.py:152](../../cytocount/detector.py)), but line 241 rejects `r < 0.68 × min_r`, so every peak found at that scale is discarded. At 1.148 px/µm a floor on sigma hides the problem, which is why the two default arms differ so much.
Relaxing only that gate to 0.60 on {a0['n']} held-out captures moved recall from {pc(a0['mean_recall'])} to {pc(a1['mean_recall'])} and precision from {pc(a0['mean_precision'])} to {pc(a1['mean_precision'])}. F1 stayed at {pc(a1['mean_f1'])}, so this fix needs ghost suppression alongside it.

**The hardest capture is partly a Countess failure.** In the lowest-F1 image (56%), many "extra" hits sit on visible cells that Countess missed or merged into large outlines.

**Viability is not measurable on these images.** They are grayscale, and dead calls require blue. CytoCount called {dead_det} cells dead; Countess called {dead_ref:,}. The app should show viability as unavailable for grayscale input, not 100%.

**Speed.** Median {rt['median_ms']:.0f} ms per capture over {len(rt['rows'])} captures spanning the density range, up to {rt['max_ms'] / 1000:.1f} s at {rt['rows'][-1]['n_ref']:,} cells (default settings at 1.148 px/µm, single process, other jobs running, 1-minute load {rt['load_avg'][0]:.0f} on 12 cores).

Lowest-F1 captures:

{md_table(["Capture", "Countess", "CytoCount", "Precision", "Recall", "F1"], [[f"`{r['id'].split('/')[-1]}`", r['n_ref'], r['n_det'], pc(r['precision']), pc(r['recall']), pc(r['f1'])] for r in worst])}

## Recommended changes

Items 1–3 were tested together as the prototype above. Item 4 was tested only on its own, where F1 did not change. Items 5–7 were not tested. Until the code changes, use 1.148 px/µm with sensitivity 0.1 in the **Python engine only**. The web engine drops its smallest scale even at 1.148 px/µm (item 4), so this setting is not validated there.

1. **Measure an outer radius, and keep it separate from the reported diameter.** After a live peak validates (`detector.py`, end of `_validate_candidate`; `validateCandidate` in `cv-core.js`), sample a 16-angle radial profile and take the angular median. Find the first dark-ring minimum, then the radius where it recovers to 25% of that depth. `_profile_job` in the benchmark script is a working version. Store this as a new `outer_radius_px`, for items 2 and 3 only. **Do not report it as the diameter:** it includes the halo and reads {clp['median_det_diameter_um']:.1f} µm where Countess reports {clp['median_ref_size_um_matched']:.1f}. For `diameter_um`, multiply the outer diameter by {clp['diameter_scale_factor_dev']:.3f}. That factor was fitted on dev dates and gave a median error of {clp['held_out_median_abs_diameter_error_pct_after_scaling']:.0f}% on held-out cells.
2. **Gate on the outer radius.** Reject outer radii under about {P['r_min']:.0f} px at 1.148 px/µm ({2 * P['r_min'] / PX_PER_UM_OPTICAL:.0f} µm across, halo included). This gives most of the gain: on dev captures it moved F1 from {step[(0.0, 0.0)]:.3f} to {step[(0.0, 9.0)]:.3f} by itself. The threshold was tuned on these cultures (mainly HEK293T and N2a) and would reject small cells such as lymphocytes, so make it a per-cell-type setting.
3. **Suppress ghosts by distance.** In `_nms_circles` (`detector.py:690`) and `nmsCircles` (`cv-core.js`), order by core brightness plus ring depth, then drop a weaker hit within {P['sep']} outer radii of a stronger one. Alone this reached {step[(P['sep'], 0.0)]:.3f}; on top of item 2 it adds little, so do it second.
4. **Fix the size pre-gate.** Change `0.68` to `0.60` at `detector.py:241`, only together with items 1–2. In `cv-core.js` (`detectCells`), change `rEst < minR * 0.85` to `0.60`, also only with items 1–2: at 1.148 px/µm its smallest scale gives r = 1.20 px against a cut-off of 1.36, so that scale is always discarded. This is from reading the code; this benchmark did not run the web engine.
5. **Add a Countess preset.** 1.148 px/µm, 0.1 mm depth, dilution 1, grid suppression and deskew off, `FREE_FOV`.
6. **Return viability as unavailable** when the image has no colour.
7. **Use a spatial index in NMS and in the live-circle check.** Both compare every pair in Python, the likely cause of the slowdown at high density [Inference: not profiled].

## Data and method

- {T['json_total']} captures found. {len(T['duplicates'])} were exact duplicates and {len(T['skipped'])} had only fluorescence results, leaving {m['n']}. No file was unreadable at run time.
- An earlier scan the same day found only 6 of 123 images on disk, with the rest evicted to iCloud. Something outside this benchmark downloaded them in between. The script skips evicted files, so a later run may see fewer.
- Two captures report Live and Dead instead of Brightfield; their sum was used. In four captures `GatedCount` includes cells marked invalid, and the reference follows `GatedCount`.
- One pooled scale was used instead of one per capture, because `Size` rises with clumping and would build a density-dependent bias into the detector.
- Tuning used {o['tuning']['n_dev']} dev captures under 1,500 cells. Default-setting results on all captures were seen before the split was used, but no parameter was chosen on held-out dates.
- Engine source hash `{o['engine_sha256_12']}`. Per-capture results for every configuration are in [countess_comparison.json](countess_comparison.json).
"""
    (OUT_DIR / "countess_benchmark_report.md").write_text(text)


def stage_report(caps: List[Dict], log: Dict, cache: Path) -> None:
    OUT_DIR.mkdir(exist_ok=True)
    A = arms(caps, cache)
    det = {n: detect(caps, kw, n, cache) for n, kw in A.items()}
    load = lambda n: json.loads(cache_path(cache, n).read_text())
    feats, proto, tuned = load("profiles"), load("prototype_params"), load("tuned_params")
    det["prototype"] = {c["id"]: refine(det["optical_scale"][c["id"]], feats[c["id"]], **proto["best"]) for c in caps}
    rows = {n: [score(c, d[c["id"]]) for c in caps] for n, d in det.items()}
    test = {n: [r for r in v if r["split"] == "test"] for n, v in rows.items()}
    S = {n: {"all": agreement(v), "held_out": agreement(test[n])} for n, v in rows.items()}
    ci = {"all": cluster_ci(rows["as_specified"]), "held_out": {n: cluster_ci(test[n]) for n in rows}}
    by = {k: breakdown(rows["as_specified"], k) for k in ("cell_line", "density", "experiment")}
    by_proto = {k: breakdown(test["prototype"], k) for k in ("cell_line", "density")}
    rt, why, abl = load("runtime"), load("attribution"), load("ablation")
    ms = [r["ms"] for r in rt["rows"]]
    conc_ratio = {n: float(np.median([r["engine_conc_dil1"] / (r["n_det"] * 2615.8878) for r in rows[n] if r["n_det"]])) for n in A}

    figs = {n: OUT_DIR / f"countess_{n}.png" for n in ("regression_bland_altman", "visual_overlays", "disagreements_fp", "disagreements_fn")}
    main_rows, m = rows["as_specified"], S["as_specified"]["all"]
    fig_agreement(main_rows, m, ci["all"], figs["regression_bland_altman"])
    panels = fig_overlays(caps, main_rows, det["as_specified"], figs["visual_overlays"])
    for k in ("fp", "fn"):
        fig_sheet(caps, det["as_specified"], k, figs[f"disagreements_{k}"])

    out = {
        "note": "Countess 3 FL is a reference method, not ground truth. Precision/recall mean agreement with Countess.",
        "engine_sha256_12": engine_hash(), "arms": A, "scan": log,
        "scale": {"radius_over_size_px_per_um": radius_scale(caps), "optical_px_per_um": PX_PER_UM_OPTICAL,
                  "counting_volume_ul": 1000 / 2615.8878, "fov_mm2": FOV_MM2,
                  "engine_concentration_over_countess_volume": conc_ratio},
        "density_cutoffs_cells_per_field": [LOW_MAX, HIGH_MIN],
        "summary": S, "ci95_bootstrap_by_date": ci, "breakdown_as_specified": by, "breakdown_prototype_held_out": by_proto,
        "paired_f1_gain_held_out": {f"{y} minus {x}": paired_f1_gain(test[x], test[y])
                                    for x, y in (("as_specified", "tuned"), ("as_specified", "prototype"), ("tuned", "prototype"))},
        "cell_level": {n: cell_level(caps, det[n]) for n in det},
        "prototype_single_steps_dev": [g for g in proto["grid"] if g["params"]["core_min"] == 0 and
                                       (g["params"]["sep"] == 0 or g["params"]["r_min"] == 0)],
        "tuning": tuned, "prototype": {"best": proto["best"], "top5_dev": proto["grid"][:5]},
        "fn_attribution": why, "size_gate_ablation_held_out": abl,
        "runtime": {"median_ms": float(np.median(ms)), "max_ms": max(ms), **rt}, "overlay_panels": panels,
        "samples": {n: v for n, v in rows.items()},
    }
    (OUT_DIR / "countess_comparison.json").write_text(json.dumps(rounded(out), indent=1))
    write_markdown(out, main_rows)
    for n, v in S.items():
        for w, a in v.items():
            print(n, w, {k: round(a[k], 3) for k in ("n", "pearson_r", "r2", "lin_ccc", "ba_bias_pct", "ba_loa_low_pct", "ba_loa_high_pct", "mape_pct",
                  "mean_precision", "mean_recall", "mean_f1", "micro_f1", "tight_mean_f1", "chance_mean_f1", "fp_rim_or_gap_frac", "fp_inside_cell_frac", "median_radius_ratio_det_over_ref")})


# --------------------------------------------------------------------------- entry point


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("stage", choices=["scan", "detect", "tune", "runtime", "attribute", "prototype", "ablate", "report"])
    ap.add_argument("--arm", default="as_specified")
    ap.add_argument("--part", help="k/n: run one slice of the tuning grid")
    ap.add_argument("--data", type=Path, default=DEFAULT_DATA)
    ap.add_argument("--cache", type=Path, default=Path(tempfile.gettempdir()) / "cytocount_countess_cache")
    args = ap.parse_args()
    t0 = time.time()
    caps, log = discover(args.data)
    print(f"{log['json_total']} captures, {len(log['duplicates'])} duplicates, {len(log['skipped'])} skipped, {len(caps)} analysed")
    if args.stage == "scan":
        for s in log["skipped"]:
            print("  skipped", s)
        print("radius-based scale", round(radius_scale(caps), 4), "| density cut-offs", round(LOW_MAX), round(HIGH_MIN))
        for k in ("cell_line", "experiment", "density", "split", "ref_kind"):
            print(" ", k, dict(Counter(c[k] for c in caps)))
    elif args.stage == "detect":
        s = agreement([score(c, d) for d_ in [detect(caps, arms(caps, args.cache)[args.arm], args.arm, args.cache)] for c in caps for d in [d_[c["id"]]]])
        print(json.dumps({k: round(v, 3) for k, v in s.items()}))
    elif args.stage == "tune":
        k, n = map(int, args.part.split("/")) if args.part else (0, 1)
        stage_tune(caps, args.cache, (k, n) if args.part else None)
    elif args.stage == "runtime":
        stage_runtime(caps, args.cache)
    elif args.stage == "attribute":
        stage_attribute(caps, args.cache)
    elif args.stage == "ablate":
        stage_ablate(caps, args.cache)
    elif args.stage == "report":
        stage_report(caps, log, args.cache)
    elif args.stage == "prototype":
        stage_prototype(caps, args.cache)
    print(f"[{time.time() - t0:.1f}s]")


if __name__ == "__main__":
    main()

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

The primary comparator uses the true optical scale, 1.1481 px/um. `--legacy-scale` adds the older
radius-derived scale (about 1.5 px/um), which is physically wrong, for comparison with past reports.

Every design stage (scale fit, tuning, gate attribution, ablation, prototype, `detect` scores) uses `dev`
dates only. `test` dates are scored by `report` and nowhere else. They are not strictly unseen, though:
versions of this script before 2.6 ran attribution and ablation on them, and that informed engine gates.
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

DEFAULT_DATA = Path(os.environ.get("CYTOCOUNT_COUNTESS_DIR", ""))
# A subfolder, because countess_results/ itself holds the hand-reviewed legacy-scale report and its figures
OUT_DIR = Path(__file__).parent / "countess_results" / "optical_scale"
SF_DATALESS = 0x40000000  # macOS: file content is evicted, a read would download it
IMG_W, IMG_H = 2592, 1944

# True optical scale: Thermo lists the Countess 3 counting area as 2.26 x 1.69 mm.
# The exact value below follows from Concentration/GatedCount at 0.1 mm depth.
PX_PER_UM_OPTICAL = 1.1481
PRIMARY, LEGACY = "optical_scale", "legacy_scale"  # detector configurations; LEGACY only with --legacy-scale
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


def dev_only(caps: List[Dict]) -> List[Dict]:
    """The captures that may inform a parameter or a design decision."""
    dev = [c for c in caps if c["split"] == "dev"]
    if not dev:
        raise ValueError("no captures on dev dates")
    return dev


def radius_scale(caps: List[Dict]) -> float:
    """Legacy scale, 2*mean(radii)/Size, fitted on dev dates only and pooled once so clumping cannot
    shift it per capture. Radii seem to include the dark halo and Size does not, so it is too large."""
    return float(np.median(np.concatenate([2 * c["r"] / c["size_um"] for c in dev_only(caps)])))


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
    elif name == LEGACY:  # the scale is fitted, so a cache from another fit must not be reused
        name = f"{LEGACY}_{kw['manual_px_per_micron']}"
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


def arms(caps: List[Dict], cache: Path, legacy: bool = False) -> Dict[str, Dict]:
    a = {PRIMARY: dict(manual_px_per_micron=PX_PER_UM_OPTICAL)}
    if legacy:
        a[LEGACY] = dict(manual_px_per_micron=round(radius_scale(caps), 4))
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


def ba_diagnostics(rows: List[Dict], n_boot: int = 1000) -> Dict[str, Any]:
    """Checks of the assumptions behind the Bland-Altman limits, on differences in % of the pair mean.

    Proportional bias is the slope against log10(mean count), so its unit is percentage points per
    tenfold count. Captures from one date are correlated, which makes the p-values too small. The slope CI
    resamples dates, so prefer it.
    """
    n = len(rows)
    x = np.array([r["n_ref"] for r in rows], float)
    y = np.array([r["n_det"] for r in rows], float)
    diff, lm = 200 * (y - x) / (x + y), np.log10((x + y) / 2)
    if n < 4 or np.ptp(diff) < 1e-9 or np.ptp(lm) < 1e-9:
        return {"n": n, "note": "too few or constant differences"}
    shapiro, fit = sps.shapiro(diff), sps.linregress(lm, diff)
    resid = diff - fit.intercept - fit.slope * lm
    # Breusch-Pagan in Koenker's form, n * R^2 of squared residuals on the predictor, which tolerates non-normal
    # residuals. Zero residual variance has no spread to test.
    lagrange = float(n * sps.linregress(lm, resid**2).rvalue ** 2) if np.ptp(resid**2) > 1e-12 else 0.0
    spread = sps.linregress(lm, np.abs(resid))
    by = defaultdict(list)
    for i, r in enumerate(rows):
        by[r["date"]].append(i)
    rng, keys, boot = np.random.default_rng(0), sorted(by), []
    for _ in range(n_boot if len(keys) > 2 else 0):
        i = np.concatenate([by[k] for k in rng.choice(keys, len(keys))])
        if np.ptp(lm[i]) > 0:
            boot.append(np.polyfit(lm[i], diff[i], 1)[0])
    ci = [float(v) for v in np.percentile(boot, [2.5, 97.5])] if boot else None
    return {
        "n": n, "n_dates": len(keys),
        "shapiro_w": float(shapiro.statistic), "shapiro_p": float(shapiro.pvalue),
        "loa_empirical_low_pct": float(np.percentile(diff, 2.5)), "loa_empirical_high_pct": float(np.percentile(diff, 97.5)),
        "proportional_bias_slope_pp_per_decade": float(fit.slope), "proportional_bias_p": float(fit.pvalue),
        "proportional_bias_slope_ci95_by_date": ci,
        "breusch_pagan_lm": lagrange, "breusch_pagan_p": float(sps.chi2.sf(lagrange, 1)),
        "abs_residual_slope_pp_per_decade": float(spread.slope),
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
    kw = arms(caps, cache)[PRIMARY]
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
    """Why cells were missed, on dev dates only: this is what decides which gate to change."""
    kw = arms(caps, cache)[PRIMARY]
    sub = [c for c in dev_only(caps) if c["n_ref"] < 1500]
    sub = sorted(sub, key=lambda c: c["n_ref"])[::2]
    with ProcessPoolExecutor(WORKERS) as ex:
        rows = list(ex.map(_attribute_job, [(c, kw) for c in sub]))
    tot: Counter = Counter()
    for r in rows:
        tot.update(r["why"])
    cache_path(cache, "attribution_dev").write_text(json.dumps({"split": "dev", "arm": PRIMARY, "n_captures": len(rows), "fn_total": sum(r["fn"] for r in rows), "why": tot.most_common()}, indent=1))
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
    """Try a gate change on dev dates only. Confirm an adopted change once, with `report`, on test dates."""
    if Path(cytocount.detector.__file__).read_text().count("if r_w < min_r * 0.68") != 1:
        print("size pre-gate is no longer 0.68 in detector.py; ablation skipped")
        cache_path(cache, "ablation_dev").write_text("null")
        return
    kw = arms(caps, cache)[PRIMARY]
    sub = sorted((c for c in dev_only(caps) if c["n_ref"] < 1500), key=lambda c: c["n_ref"])
    sub = [sub[i] for i in np.unique(np.linspace(0, len(sub) - 1, 24).astype(int))]
    out = {}
    with ProcessPoolExecutor(WORKERS) as ex:
        for name, relax in (("gate_0.68_current", False), ("gate_0.60", True)):
            out[name] = agreement(list(ex.map(_ablate_job, [(c, kw, relax) for c in sub])))
            print(name, {k: round(out[name][k], 3) for k in ("n", "mean_precision", "mean_recall", "mean_f1", "ba_bias_pct")})
    cache_path(cache, "ablation_dev").write_text(json.dumps(out))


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
    det = detect(caps, arms(caps, cache)[PRIMARY], PRIMARY, cache)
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


def p_text(p: float) -> str:
    return "p < 0.001" if p < 0.001 else f"p = {p:.3f}"


def fig_agreement(rows: List[Dict], s: Dict, diag: Dict, path: Path) -> None:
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
    a.set_title("Counts per capture", loc="left", fontsize=11.5, fontweight="bold")
    a.text(0.97, 0.05, f"n = {s['n']} captures\nPearson r = {s['pearson_r']:.3f}   R² = {s['r2']:.3f}\n"
           f"Lin's ρc = {s['lin_ccc']:.3f}\nDeming: y = {s['deming_slope']:.3f}x {s['deming_intercept']:+.1f}\n"
           f"log–log r = {s['log10_pearson_r']:.3f}", transform=a.transAxes, ha="right", va="bottom", fontsize=9)
    a.legend(frameon=False, fontsize=9, loc="upper left")
    lo, hi, m = s["ba_loa_low_pct"], s["ba_loa_high_pct"], s["ba_bias_pct"]
    b.axhline(0, color=GRIDC, lw=1.4)
    b.axhline(m, color=INK, lw=1.6)
    if "shapiro_p" in diag:
        for v in (diag["loa_empirical_low_pct"], diag["loa_empirical_high_pct"]):
            b.axhline(v, color=MUTED, lw=1.1, ls=":")
        b.text(0.02, 0.98, f"Shapiro-Wilk {p_text(diag['shapiro_p'])}\nBreusch-Pagan {p_text(diag['breusch_pagan_p'])}\n"
               f"Proportional bias {diag['proportional_bias_slope_pp_per_decade']:+.1f} pp per tenfold count, {p_text(diag['proportional_bias_p'])}\n"
               "Dotted: empirical 2.5–97.5%", transform=b.transAxes, va="top", fontsize=8.5,
               bbox={"facecolor": "white", "edgecolor": "none", "alpha": 0.85, "pad": 2})
        bottom, top = b.get_ylim()
        b.set_ylim(bottom, top + 0.3 * (top - bottom))
    for v in (lo, hi):
        b.axhline(v, color=INK, lw=1.1, ls="--")
    b.set_xlim(25, 9000)
    for v, t in ((m, f"bias {m:+.1f}%"), (hi, f"+1.96 SD {hi:+.1f}%"), (lo, f"−1.96 SD {lo:+.1f}%")):
        below = v == lo
        b.annotate(t, (8800, v), xytext=(0, -4 if below else 3), textcoords="offset points", ha="right", va="top" if below else "bottom", fontsize=9)
    b.set(xlabel="mean of the two counts", ylabel="CytoCount − Countess (% of mean)")
    b.set_title(f"Differences: 95% limits {lo:+.0f}% to {hi:+.0f}%", loc="left", fontsize=11.5, fontweight="bold")
    fig.text(0.01, 0.005, f"Default CytoCount settings at the optical scale, {PX_PER_UM_OPTICAL} px/µm. Counts × 2,616 give cells/mL for both methods, so a "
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
    what = "CytoCount-only detections (dev dates)" if kind == "fp" else "Countess-only cells (dev dates)"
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


def write_markdown(o: Dict) -> None:
    """Numbers only. The hand-written findings in ../countess_benchmark_report.md describe an earlier engine at
    the legacy scale and do not carry over."""
    S, sc = o["summary"], o["scale"]
    legacy = S.get(LEGACY)
    pc = lambda v: f"{100 * v:.1f}%"
    ps = lambda v: p_text(v)
    best = o["tuning"]["best"]
    label = {PRIMARY: f"Default, optical scale {PX_PER_UM_OPTICAL} px/µm (primary)",
             LEGACY: f"Default, legacy scale {sc.get('legacy_radius_over_size_px_per_um', 0):.3f} px/µm",
             "tuned": f"Tuned: sensitivity {best['sensitivity']}, min diameter {best['min_cell_diameter_um']} µm",
             "prototype": "Prototype post-filter"}
    head = ["n", "r", "ρc", "Bias", "Limits of agreement", "MAPE", "Precision", "Recall", "F1", "Chance F1"]
    cells = lambda a: [a["n"], f"{a['pearson_r']:.3f}", f"{a['lin_ccc']:.3f}", f"{a['ba_bias_pct']:+.1f}%",
                       f"{a['ba_loa_low_pct']:+.1f} to {a['ba_loa_high_pct']:+.1f}%", f"{a['mape_pct']:.1f}%",
                       pc(a["mean_precision"]), pc(a["mean_recall"]), pc(a["mean_f1"]), pc(a["chance_mean_f1"])]
    table = lambda first, groups: md_table([first, *head], [[g, *cells(a)] for g, a in groups if "pearson_r" in a])

    def diag_row(name: str, d: Dict) -> List[Any]:
        if "shapiro_p" not in d:
            return [name, d["n"], "n/a", "n/a", "n/a", "n/a"]
        ci = d["proportional_bias_slope_ci95_by_date"]
        slope = f"{d['proportional_bias_slope_pp_per_decade']:+.1f}" + (f" ({ci[0]:+.1f} to {ci[1]:+.1f})" if ci else "")
        return [name, d["n"], ps(d["shapiro_p"]), ps(d["breusch_pagan_p"]), f"{slope}; {ps(d['proportional_bias_p'])}",
                f"{d['loa_empirical_low_pct']:+.1f} to {d['loa_empirical_high_pct']:+.1f}%"]

    why, abl = o["fn_attribution_dev"], o["size_gate_ablation_dev"]
    ablation = table("Size pre-gate", abl.items()) if abl else "Skipped: the 0.68 size pre-gate is no longer in `detector.py`."
    legacy_text = "" if not legacy else f"""
## Legacy scale (requested with `--legacy-scale`)

Earlier reports used `2 × mean radius / Size` = {sc['legacy_radius_over_size_px_per_um']:.3f} px/µm, refitted here on the {sc['legacy_fit_dev_captures']} dev captures only.
It is **not the optical scale**. The Countess counting volume and field size both give {PX_PER_UM_OPTICAL} px/µm. In `FREE_FOV` mode the legacy scale
multiplies cells/mL by {sc['engine_concentration_over_countess_volume'][LEGACY]:.2f}, against {sc['engine_concentration_over_countess_volume'][PRIMARY]:.2f} at the optical scale. Use it only to compare with older numbers.
"""
    text = f"""# CytoCount vs Countess 3 FL: agreement tables

Generated by `countess_validation.py report`, engine `{o['engine_sha256_12']}`. Countess is a reference method, not ground truth: precision and recall measure agreement with it.

## Held-out dates

Nothing fitted or tuned in this run used these dates. They are not strictly unseen: before version 2.6, missed-cell attribution and a gate ablation
ran on them and informed the engine's default gates, and default-setting results on all captures were seen before the split was used.
New captures are needed for a clean test.

{table("Configuration", [(label[n], v["held_out"]) for n, v in S.items()])}

Paired F1 change in points (95% CI over dates): {"; ".join(f"{k} {100 * v[0]:+.1f} ({100 * v[1]:+.1f} to {100 * v[2]:+.1f})" for k, v in o["paired_f1_gain_held_out"].items())}.

## All captures

Includes the dev dates used for tuning, so tuned and prototype rows are optimistic here.

{table("Configuration", [(label[n], v["all"]) for n, v in S.items()])}

![Regression and Bland-Altman](countess_regression_bland_altman.png)

## Bland-Altman assumption checks

{md_table(["Configuration", "n", "Normality (Shapiro-Wilk)", "Constant spread (Breusch-Pagan)", "Proportional bias, pp per tenfold count (95% CI over dates)", "Empirical 2.5-97.5% limits"],
          [diag_row(f"{label[n]}, {w.replace('_', '-')}", d) for n, v in o["bland_altman_diagnostics"].items() for w, d in v.items()])}

A small p means the assumption fails; then rely on the empirical limits. Captures from one date are correlated, so the p-values are too small.
{legacy_text}
## Breakdown, primary configuration

{table("Cell line", o["breakdown_primary"]["cell_line"].items())}

{table("Density", o["breakdown_primary"]["density"].items())}

{table("Experiment", o["breakdown_primary"]["experiment"].items())}

## Design evidence, dev dates only

Where {why['fn_total']:,} missed cells were lost, over {why['n_captures']} captures:

{md_table(["Misses", "Stage"], [[n, f"`{k}`"] for k, n in why["why"][:8]])}

{ablation}
"""
    (OUT_DIR / "countess_agreement_tables.md").write_text(text)


def stage_report(caps: List[Dict], log: Dict, cache: Path, legacy: bool = False) -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    A = arms(caps, cache, legacy)
    det = {n: detect(caps, kw, n, cache) for n, kw in A.items()}
    load = lambda n: json.loads(cache_path(cache, n).read_text())
    feats, proto, tuned = load("profiles"), load("prototype_params"), load("tuned_params")
    det["prototype"] = {c["id"]: refine(det[PRIMARY][c["id"]], feats[c["id"]], **proto["best"]) for c in caps}
    rows = {n: [score(c, d[c["id"]]) for c in caps] for n, d in det.items()}
    test = {n: [r for r in v if r["split"] == "test"] for n, v in rows.items()}
    S = {n: {"all": agreement(v), "held_out": agreement(test[n])} for n, v in rows.items()}
    diag = {n: {"all": ba_diagnostics(v), "held_out": ba_diagnostics(test[n])} for n, v in rows.items()}
    ci = {"all": cluster_ci(rows[PRIMARY]), "held_out": {n: cluster_ci(test[n]) for n in rows}}
    by = {k: breakdown(rows[PRIMARY], k) for k in ("cell_line", "density", "experiment")}
    by_proto = {k: breakdown(test["prototype"], k) for k in ("cell_line", "density")}
    rt, why, abl = load("runtime"), load("attribution_dev"), load("ablation_dev")
    ms = [r["ms"] for r in rt["rows"]]
    conc_ratio = {n: float(np.median([r["engine_conc_dil1"] / (r["n_det"] * 2615.8878) for r in rows[n] if r["n_det"]])) for n in A}

    figs = {n: OUT_DIR / f"countess_{n}.png" for n in ("regression_bland_altman", "visual_overlays", "disagreements_fp", "disagreements_fn")}
    main_rows = rows[PRIMARY]
    fig_agreement(main_rows, S[PRIMARY]["all"], diag[PRIMARY]["all"], figs["regression_bland_altman"])
    panels = fig_overlays(caps, main_rows, det[PRIMARY], figs["visual_overlays"])
    for k in ("fp", "fn"):
        fig_sheet(dev_only(caps), det[PRIMARY], k,  # these sheets guide design, so no test dates
                  figs[f"disagreements_{k}"])

    out = {
        "note": "Countess 3 FL is a reference method, not ground truth. Precision/recall mean agreement with Countess.",
        "engine_sha256_12": engine_hash(), "primary_arm": PRIMARY, "arms": A, "scan": log,
        "scale": {"optical_px_per_um": PX_PER_UM_OPTICAL,
                  **({"legacy_radius_over_size_px_per_um": radius_scale(caps), "legacy_fit_dev_captures": len(dev_only(caps)),
                      "legacy_note": "not the optical scale; reported only for comparison with earlier runs"} if legacy else {}),
                  "counting_volume_ul": 1000 / 2615.8878, "fov_mm2": FOV_MM2,
                  "engine_concentration_over_countess_volume": conc_ratio},
        "density_cutoffs_cells_per_field": [LOW_MAX, HIGH_MIN],
        "summary": S, "bland_altman_diagnostics": diag, "ci95_bootstrap_by_date": ci, "breakdown_primary": by, "breakdown_prototype_held_out": by_proto,
        "paired_f1_gain_held_out": {f"{y} minus {x}": paired_f1_gain(test[x], test[y])
                                    for x, y in ((PRIMARY, "tuned"), (PRIMARY, "prototype"), ("tuned", "prototype"),
                                                 *([(LEGACY, PRIMARY)] if legacy else []))},
        "cell_level": {n: cell_level(caps, det[n]) for n in det},
        "prototype_single_steps_dev": [g for g in proto["grid"] if g["params"]["core_min"] == 0 and
                                       (g["params"]["sep"] == 0 or g["params"]["r_min"] == 0)],
        "tuning": tuned, "prototype": {"best": proto["best"], "top5_dev": proto["grid"][:5]},
        "fn_attribution_dev": why, "size_gate_ablation_dev": abl,
        "runtime": {"median_ms": float(np.median(ms)), "max_ms": max(ms), **rt}, "overlay_panels": panels,
        "samples": {n: v for n, v in rows.items()},
    }
    (OUT_DIR / "countess_comparison.json").write_text(json.dumps(rounded(out), indent=1))
    write_markdown(out)
    for n, v in S.items():
        for w, a in v.items():
            print(n, w, {k: round(a[k], 3) for k in ("n", "pearson_r", "r2", "lin_ccc", "ba_bias_pct", "ba_loa_low_pct", "ba_loa_high_pct", "mape_pct",
                  "mean_precision", "mean_recall", "mean_f1", "micro_f1", "tight_mean_f1", "chance_mean_f1", "fp_rim_or_gap_frac", "fp_inside_cell_frac", "median_radius_ratio_det_over_ref")})


# --------------------------------------------------------------------------- entry point


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("stage", choices=["scan", "detect", "tune", "runtime", "attribute", "prototype", "ablate", "report"])
    ap.add_argument("--arm", default=PRIMARY, choices=[PRIMARY, LEGACY, "tuned"], help="configuration for `detect`")
    ap.add_argument("--legacy-scale", action="store_true", help="`report`: also score the older radius-derived scale")
    ap.add_argument("--part", help="k/n: run one slice of the tuning grid")
    ap.add_argument("--data", type=Path, default=None)
    ap.add_argument("--cache", type=Path, default=Path(tempfile.gettempdir()) / "cytocount_countess_cache")
    args = ap.parse_args()
    data_dir = args.data if args.data is not None else (DEFAULT_DATA if os.environ.get("CYTOCOUNT_COUNTESS_DIR", "").strip() else None)
    if data_dir is None:
        raise SystemExit(
            "Countess data directory not set. Pass --data <path> or set the CYTOCOUNT_COUNTESS_DIR environment variable."
        )
    if not data_dir.is_dir():
        raise SystemExit(f"Countess data directory does not exist: {data_dir}")
    args.data = data_dir
    t0 = time.time()
    caps, log = discover(args.data)
    print(f"{log['json_total']} captures, {len(log['duplicates'])} duplicates, {len(log['skipped'])} skipped, {len(caps)} analysed")
    if args.stage == "scan":
        for s in log["skipped"]:
            print("  skipped", s)
        print("optical scale", PX_PER_UM_OPTICAL, "| legacy radius-based scale (dev dates)", round(radius_scale(caps), 4), "| density cut-offs", round(LOW_MAX), round(HIGH_MIN))
        for k in ("cell_line", "experiment", "density", "split", "ref_kind"):
            print(" ", k, dict(Counter(c[k] for c in caps)))
    elif args.stage == "detect":
        dev = dev_only(caps)  # an interactive score invites iteration, so it never shows test dates
        found = detect(dev, arms(caps, args.cache, args.arm == LEGACY)[args.arm], args.arm, args.cache)
        s = agreement([score(c, found[c["id"]]) for c in dev])
        print("dev dates only", json.dumps({k: round(v, 3) for k, v in s.items()}))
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
        stage_report(caps, log, args.cache, args.legacy_scale)
    elif args.stage == "prototype":
        stage_prototype(caps, args.cache)
    print(f"[{time.time() - t0:.1f}s]")


if __name__ == "__main__":
    main()

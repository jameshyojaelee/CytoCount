"""In-silico ISO 20391-2-style validation and paired counter comparison for CytoCount.

Default mode analyses 80 synthetic slides with known ground truth:
  Study A  serial-dilution proportionality (6 levels x 5 replicates)
  Study B  Trypan Blue viability mixing curve (5 levels x 5 replicates)
  Study C  one-factor-at-a-time robustness sweeps (4 factors x 5 levels + 5 baseline seeds)

    PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py

Paired mode compares real CytoCount / Countess / manual measurements from a CSV:

    PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py --paired-csv my_data.csv

The bundled template holds made-up numbers, so it is refused unless --allow-example is given.

With --check, the default mode exits with 1 if any limit in ISO_GATES is missed.

Synthetic slides test the image-analysis step only. They contain no pipetting, staining or
chamber-loading variance, so nothing here is a claim of ISO conformity or of superiority
over a commercial instrument. See docs/VALIDATION.md.
"""

from __future__ import annotations

import os

# One BLAS thread per worker; set before numpy loads (and inherited by spawned workers).
for _var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "VECLIB_MAXIMUM_THREADS"):
    os.environ.setdefault(_var, "1")

import argparse
import csv
import hashlib
import json
import math
import subprocess
import sys
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy import stats

from cytocount import CellDetector, DetectionParams
from cytocount.synthetic import generate_hemocytometer_image
from run_benchmark import match_detections

HERE = Path(__file__).resolve().parent
ENGINE_DIR = HERE.parent / "cytocount"
DEFAULT_OUT = HERE / "results"

CELLS_PER_SQUARE = (5, 10, 25, 50, 100, 200)
VIABILITY_TARGETS = (0, 25, 50, 75, 100)
REPLICATES = 5
DILUTION = 2.0
CONC_FACTOR = 1.0e4 * DILUTION  # one 1x1x0.1 mm square = 1e-4 mL, then the 1:1 stain dilution
SWEEPS: Dict[str, Tuple[float, ...]] = {
    "blur_sigma": (0.4, 0.75, 1.1, 1.45, 1.8),
    "illumination_gradient": (0.05, 0.15, 0.25, 0.35, 0.45),
    "tilt_deg": (0.0, 1.75, 3.5, 5.25, 7.0),
    "clumped_cells_pct": (0.0, 10.0, 20.0, 30.0, 40.0),
}
SWEEP_CELLS = 60
SWEEP_SEED = 30_000

# Every external number carries where it came from. "target" rows are NOT published specs.
REFERENCES: List[Dict[str, Any]] = [
    {"id": "countess3_cv", "value": "count-to-count CV < 10 % (specification); < 5 % described as routine",
     "status": "vendor", "source": "Thermo Fisher Countess 3 brochure, FAQ"},
    {"id": "countess3_range", "value": "best accuracy and precision 1e5-1e7 cells/mL",
     "status": "vendor", "source": "Thermo Fisher Countess 3 brochure, FAQ"},
    {"id": "manual_cv", "value": "about 20 % CV for density, about 5 % variability for viability",
     "status": "peer_reviewed", "source": "Piccinini et al. 2017, doi:10.1186/s12575-017-0056-3"},
    {"id": "manual_cv_brief_range", "value": "10-20 % CV", "status": "target",
     "source": "Project brief; the upper end agrees with Piccinini et al. 2017"},
    {"id": "linearity_r2", "value": "R2 >= 0.99", "status": "target",
     "source": "Project brief; not located in Countess 3 documentation"},
    {"id": "viability_r2", "value": "R2 >= 0.98", "status": "target",
     "source": "Project brief; not located in Countess 3 documentation"},
]

# Limits enforced by --check: (label, value in the study summaries, lowest allowed, highest allowed)
ISO_GATES = (
    ("dilution R2", lambda a, b, c: a["ols"]["r2"], 0.99, None),
    ("dilution slope", lambda a, b, c: a["ols"]["slope"], 0.95, 1.05),
    ("viability R2", lambda a, b, c: b["ols"]["r2"], 0.99, None),
    ("viability MAE (pp)", lambda a, b, c: b["mae_pp"], None, 2.0),
    ("baseline F1", lambda a, b, c: c["baseline"]["f1_mean"], 0.95, None),
)

BLUE, ORANGE, AQUA = "#257de0", "#f47230", "#00b894"
INK, MUTED, GRID = "#191919", "#666666", "#e4e4e4"


# --------------------------------------------------------------------------- statistics

def wls(x: np.ndarray, y: np.ndarray, w: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Weighted least-squares slope and intercept along the last axis (equal weights give OLS)."""
    x, y, w = np.asarray(x, float), np.asarray(y, float), np.asarray(w, float)
    total = w.sum(-1)
    mx, my = (w * x).sum(-1) / total, (w * y).sum(-1) / total
    cx, cy = x - mx[..., None], y - my[..., None]
    slope = (w * cx * cy).sum(-1) / (w * cx ** 2).sum(-1)
    return slope, my - slope * mx


def ols(x: Sequence[float], y: Sequence[float]) -> Dict[str, float]:
    fit = stats.linregress(x, y)
    return {"slope": float(fit.slope), "intercept": float(fit.intercept), "r2": float(fit.rvalue ** 2)}


def deming(x: np.ndarray, y: np.ndarray, delta: float = 1.0) -> Tuple[np.ndarray, np.ndarray]:
    """Deming slope and intercept along the last axis. delta = var(error_y) / var(error_x).

    Only for two methods that both carry measurement error. Synthetic ground truth has none, so Study A
    uses least squares instead.
    """
    x, y = np.asarray(x, float), np.asarray(y, float)
    mx, my = x.mean(-1, keepdims=True), y.mean(-1, keepdims=True)
    sxx, syy = ((x - mx) ** 2).mean(-1), ((y - my) ** 2).mean(-1)
    sxy = ((x - mx) * (y - my)).mean(-1)
    d = syy - delta * sxx
    with np.errstate(divide="ignore", invalid="ignore"):
        slope = (d + np.sqrt(d ** 2 + 4.0 * delta * sxy ** 2)) / (2.0 * sxy)
    slope = np.where(np.abs(sxy) > 0, slope, np.nan)
    return slope, my[..., 0] - slope * mx[..., 0]


def lin_ccc(x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Lin's concordance correlation coefficient along the last axis, with unbiased (n - 1) moments.

    Lin (1989) used 1/n moments. The choice matters only for small n, where 1/n understates the variances
    relative to the squared mean difference.
    """
    x, y = np.asarray(x, float), np.asarray(y, float)
    mx, my = x.mean(-1, keepdims=True), y.mean(-1, keepdims=True)
    sxy = ((x - mx) * (y - my)).sum(-1) / (x.shape[-1] - 1)
    denom = x.var(-1, ddof=1) + y.var(-1, ddof=1) + (mx - my)[..., 0] ** 2
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(denom > 0, 2.0 * sxy / denom, np.nan)


def loa_standard_error(sd: float, n: int) -> float:
    """SE of a 95 % limit of agreement: sd * sqrt(1/n + 1.96^2 / (2 (n - 1))), not the rounded sqrt(3/n)."""
    return sd * math.sqrt(1.0 / n + 1.96 ** 2 / (2.0 * (n - 1)))


def ba_diagnostics(mean: np.ndarray, diff: np.ndarray) -> Dict[str, Any]:
    """Checks of the assumptions behind bias +/- 1.96 SD. A non-significant p is weak evidence at small n."""
    out: Dict[str, Any] = {"shapiro_wilk": None, "proportional_bias": None}
    if len(diff) < 3 or np.ptp(diff) <= 1e-12 * max(1.0, float(np.abs(diff).max())):
        return out  # undefined for constant differences
    w, p = stats.shapiro(diff)
    out["shapiro_wilk"] = {"w": float(w), "p": float(p), "normality_rejected": bool(p < 0.05)}
    if np.ptp(mean) > 0:
        fit = stats.linregress(mean, diff)
        half = float(stats.t.ppf(0.975, len(diff) - 2)) * float(fit.stderr)
        out["proportional_bias"] = {
            "slope": float(fit.slope), "slope_ci95": [float(fit.slope) - half, float(fit.slope) + half],
            "intercept": float(fit.intercept), "p": float(fit.pvalue), "detected": bool(fit.pvalue < 0.05)}
    return out


def bland_altman(a: np.ndarray, b: np.ndarray, percent: bool = False) -> Dict[str, Any]:
    """Bias and 95 % limits of agreement of a - b, absolute or as % of the pair mean.

    The empirical limits are the 2.5th and 97.5th percentiles. They need no normality, but below about
    40 pairs they sit close to the smallest and largest difference.
    """
    a, b = np.asarray(a, float), np.asarray(b, float)
    mean, diff = (a + b) / 2.0, a - b
    if percent:
        keep = mean > 0
        mean, diff = mean[keep], 100.0 * diff[keep] / mean[keep]
    n = len(diff)
    if n < 2:
        return {"n": n}
    bias, sd = float(diff.mean()), float(diff.std(ddof=1))
    t = float(stats.t.ppf(0.975, n - 1))
    return {
        "n": n, "bias": bias, "sd": sd,
        "loa_low": bias - 1.96 * sd, "loa_high": bias + 1.96 * sd,
        "bias_ci95": [bias - t * sd / math.sqrt(n), bias + t * sd / math.sqrt(n)],
        "loa_ci95_half_width": t * loa_standard_error(sd, n),
        "loa_empirical_low": float(np.percentile(diff, 2.5)), "loa_empirical_high": float(np.percentile(diff, 97.5)),
        **ba_diagnostics(mean, diff),
    }


def cv_ci95(cv: float, n: int) -> List[float]:
    """McKay interval for a coefficient of variation with Vangel's (1996) correction.

    ``cv`` is a fraction, not a percent. Assumes roughly normal data. The upper limit is infinite when
    the sample is too small or too variable to bound the CV.
    """
    if not math.isfinite(cv) or n < 2:
        return [math.nan, math.nan]
    if cv == 0:
        return [0.0, 0.0]
    limits = []
    for u in stats.chi2.ppf([0.975, 0.025], n - 1):
        d = ((u + 2.0) / n - 1.0) * cv ** 2 + u / (n - 1)
        limits.append(float(cv / math.sqrt(d)) if d > 0 else math.inf)
    return limits


def proportionality(x_levels: np.ndarray, y_levels: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Proportional constant and proportionality index from per-level means (last axis).

    Proportional model y = beta * x, weighted least squares with weights 1/x, so
    beta = sum(y) / sum(x). PI = sum(|smoothed - proportional| / proportional), Sarkar et al.
    2017 Eq. 11, with level means as the smoothed observations. 0 is perfect proportionality.
    """
    beta = y_levels.sum(-1) / x_levels.sum(-1)
    pred = beta[..., None] * x_levels
    return beta, (np.abs(y_levels - pred) / pred).sum(-1)


def ci95(samples: np.ndarray) -> List[float]:
    s = np.asarray(samples, float)
    s = s[np.isfinite(s)]
    return [float(v) for v in np.percentile(s, [2.5, 97.5])] if s.size else [math.nan, math.nan]


# --------------------------------------------------------------------------- slides

def analyze_slide(job: Dict[str, Any]) -> Dict[str, Any]:
    """Render one synthetic slide, run the full engine, and score it against ground truth."""
    sc = generate_hemocytometer_image(**job["gen"])
    res = CellDetector.analyze_image(
        sc.image, params=DetectionParams(grid_mode=sc.grid_mode, dilution_factor=DILUTION))
    tp, fp, fn, viab_ok, clump_tp, clump_total, _ = match_detections(sc.ground_truth, res.cells)
    n_true = len(sc.ground_truth)
    true_live = sum(g.is_live for g in sc.ground_truth)
    s = res.summary
    return {
        **{k: v for k, v in job.items() if k != "gen"},
        "generator": job["gen"],
        "true_cells": n_true,
        "true_conc": n_true * CONC_FACTOR,
        "true_viability": 100.0 * true_live / n_true,
        "measured_cells": s.included_total,
        "measured_conc": s.concentration_per_ml,
        "measured_viability": s.viability_percent,
        "tp": tp, "fp": fp, "fn": fn,
        "f1": 2 * tp / (2 * tp + fp + fn),
        "viability_calls_correct": viab_ok,
        "clumped_true": clump_total, "clumped_found": clump_tp,
        "grid_auto_detected": res.calibration.auto_detected,
    }


def _random_optics(rng: np.random.Generator) -> Dict[str, Any]:
    return {"eyepiece_vignette": bool(rng.random() < 0.5),
            "illumination_gradient": round(float(rng.uniform(0.05, 0.30)), 3)}


def build_jobs(seed_offset: int = 0) -> List[Dict[str, Any]]:
    jobs: List[Dict[str, Any]] = []
    for i, n in enumerate(CELLS_PER_SQUARE):
        for r in range(REPLICATES):
            seed = 10_000 + 100 * i + r
            dead = int(round(0.1 * n))
            jobs.append({"study": "A", "level": n, "replicate": r, "nominal_conc": n * CONC_FACTOR, "gen": {
                "num_live": n - dead, "num_dead": dead, "clump_pairs": int(round(0.05 * n)), "seed": seed,
                **_random_optics(np.random.default_rng(seed))}})
    for i, v in enumerate(VIABILITY_TARGETS):
        for r in range(REPLICATES):
            seed = 20_000 + 100 * i + r
            live = int(round(60 * v / 100))
            jobs.append({"study": "B", "level": v, "replicate": r, "gen": {
                "num_live": live, "num_dead": 60 - live, "clump_pairs": 3, "seed": seed,
                **_random_optics(np.random.default_rng(seed))}})

    base = {"num_live": 48, "num_dead": 12, "clump_pairs": 3, "blur_sigma": 0.7,
            "illumination_gradient": 0.16, "rotation_deg": 0.0, "eyepiece_vignette": False}
    for r in range(REPLICATES):
        jobs.append({"study": "C", "factor": "baseline", "level": r, "gen": {**base, "seed": SWEEP_SEED + 1 + r}})
    for factor, values in SWEEPS.items():
        for v in values:
            if factor == "tilt_deg":
                change: Dict[str, Any] = {"rotation_deg": v}
            elif factor == "clumped_cells_pct":
                change = {"clump_pairs": int(round(SWEEP_CELLS * v / 200))}
            else:
                change = {factor: v}
            jobs.append({"study": "C", "factor": factor, "level": v, "gen": {**base, **change, "seed": SWEEP_SEED}})
    for job in jobs:
        job["gen"]["seed"] += seed_offset
    return jobs


# --------------------------------------------------------------------------- studies

def summarize_a(rows: List[Dict], n_boot: int) -> Dict[str, Any]:
    x = np.array([[r["true_conc"] for r in rows if r["level"] == n] for n in CELLS_PER_SQUARE])
    y = np.array([[r["measured_conc"] for r in rows if r["level"] == n] for n in CELLS_PER_SQUARE])
    fit = ols(x.ravel(), y.ravel())
    # x is the exact cell count of each slide, so only y has error. Counting variance grows with the count,
    # hence the 1/x weights, as in proportionality().
    w_slope, w_int = wls(x.ravel(), y.ravel(), 1.0 / x.ravel())
    beta, pi = proportionality(x.mean(1), y.mean(1))

    # Bootstrap slides within each level so every resample keeps the design balanced.
    k, m = x.shape
    idx = np.random.default_rng(1).integers(0, m, size=(n_boot, k, m))
    level = np.arange(k)[None, :, None]
    bx, by = x[level, idx], y[level, idx]
    fx, fy = bx.reshape(n_boot, -1), by.reshape(n_boot, -1)
    cx, cy = fx - fx.mean(1, keepdims=True), fy - fy.mean(1, keepdims=True)
    b_slope = (cx * cy).sum(1) / (cx ** 2).sum(1)
    b_int = fy.mean(1) - b_slope * fx.mean(1)
    b_r2 = (cx * cy).sum(1) ** 2 / ((cx ** 2).sum(1) * (cy ** 2).sum(1))
    bw_slope, bw_int = wls(fx, fy, 1.0 / fx)
    b_beta, b_pi = proportionality(bx.mean(2), by.mean(2))
    line_x = np.geomspace(x.min(), x.max(), 80)
    band = np.percentile(b_slope[:, None] * line_x + b_int[:, None], [2.5, 97.5], axis=0)

    ratio = y / x
    b_ratio = ratio[level, idx]
    b_cv = 100 * b_ratio.std(-1, ddof=1) / b_ratio.mean(-1)
    levels = []
    for i, n in enumerate(CELLS_PER_SQUARE):
        cv_alg = 100 * ratio[i].std(ddof=1) / ratio[i].mean()
        poisson = 100 / math.sqrt(n)
        levels.append({
            "cells_per_square": n, "nominal_conc": n * CONC_FACTOR,
            "mean_true_conc": x[i].mean(), "mean_measured_conc": y[i].mean(),
            "bias_pct": 100 * (y[i].sum() / x[i].sum() - 1),
            "cv_raw_pct": 100 * y[i].std(ddof=1) / y[i].mean(),
            "cv_algorithm_pct": cv_alg, "cv_algorithm_ci95": [100 * v for v in cv_ci95(cv_alg / 100, m)],
            "cv_algorithm_bootstrap_ci95": ci95(b_cv[:, i]),  # too narrow at 5 replicates; for comparison only
            "poisson_floor_pct": poisson,
            "expected_total_cv_one_square_pct": math.hypot(cv_alg, poisson),
        })
    tp, fp, fn = (sum(r[key] for r in rows) for key in ("tp", "fp", "fn"))
    return {
        "n_slides": len(rows),
        "ols": {**fit, "slope_ci95": ci95(b_slope), "intercept_ci95": ci95(b_int), "r2_ci95": ci95(b_r2)},
        "wls": {"slope": float(w_slope), "intercept": float(w_int), "weights": "1/x",
                "slope_ci95": ci95(bw_slope), "intercept_ci95": ci95(bw_int)},
        "cv_ci_method": "McKay interval with Vangel's correction",
        "proportionality": {"beta": float(beta), "beta_ci95": ci95(b_beta), "pi": float(pi), "pi_ci95": ci95(b_pi),
                            "pi_mean_abs_deviation_pct": 100 * float(pi) / k},
        "mean_abs_level_bias_pct": float(np.mean([abs(v["bias_pct"]) for v in levels])),
        "pooled_counts": {"tp": tp, "fp": fp, "fn": fn, "f1": 2 * tp / (2 * tp + fp + fn)},
        "levels": levels,
        "ols_band": {"x": line_x.tolist(), "low": band[0].tolist(), "high": band[1].tolist()},
    }


def summarize_b(rows: List[Dict]) -> Dict[str, Any]:
    x = np.array([r["true_viability"] for r in rows])
    y = np.array([r["measured_viability"] for r in rows])
    err = y - x
    worst = int(np.abs(err).argmax())
    tp, ok = sum(r["tp"] for r in rows), sum(r["viability_calls_correct"] for r in rows)
    return {
        "n_slides": len(rows), "ols": ols(x, y),
        "mae_pp": float(np.abs(err).mean()), "bias_pp": float(err.mean()),
        "max_abs_error_pp": float(np.abs(err).max()),
        "max_error_slide": {k: rows[worst][k] for k in ("level", "replicate", "true_viability", "measured_viability")},
        "live_dead_calls": {"correct": ok, "matched_cells": tp, "accuracy": ok / tp if tp else 0.0},
        "levels": [{
            "target_pct": v,
            "mean_true_pct": float(x[[r["level"] == v for r in rows]].mean()),
            "mean_measured_pct": float(y[[r["level"] == v for r in rows]].mean()),
            "mae_pp": float(np.abs(err[[r["level"] == v for r in rows]]).mean()),
        } for v in VIABILITY_TARGETS],
    }


def summarize_c(rows: List[Dict]) -> Dict[str, Any]:
    def point(r: Dict) -> Dict[str, float]:
        return {"level": r["level"], "f1": r["f1"], "recall": r["tp"] / (r["tp"] + r["fn"]),
                "precision": r["tp"] / max(r["tp"] + r["fp"], 1),
                "count_recovery": r["measured_conc"] / r["true_conc"]}
    base = [point(r) for r in rows if r["factor"] == "baseline"]
    f1 = [p["f1"] for p in base]
    return {
        "n_slides": len(rows),
        "baseline": {"points": base, "f1_mean": float(np.mean(f1)), "f1_min": min(f1), "f1_max": max(f1)},
        "sweeps": {f: [point(r) for r in rows if r["factor"] == f] for f in SWEEPS},
    }


# --------------------------------------------------------------------------- figures

def _style() -> None:
    plt.rcParams.update({
        "font.family": "sans-serif", "font.sans-serif": ["Helvetica Neue", "Arial", "DejaVu Sans"],
        "font.size": 9, "axes.edgecolor": MUTED, "axes.labelcolor": INK, "axes.titlesize": 10.5,
        "axes.titleweight": "bold", "axes.titlelocation": "left", "axes.spines.top": False,
        "axes.spines.right": False, "axes.grid": True, "grid.color": GRID, "grid.linewidth": 0.6,
        "axes.axisbelow": True, "xtick.color": MUTED, "ytick.color": MUTED, "text.color": INK,
        "legend.frameon": False, "legend.fontsize": 8,
    })


def _signed(value: float) -> str:
    text = f"{value:+.1f}"
    return "0.0" if text in ("+0.0", "-0.0") else text.replace("-", "\u2212")


def _note(ax, text: str, loc: str = "upper left") -> None:
    x, ha = (0.03, "left") if "left" in loc else (0.97, "right")
    y, va = (0.97, "top") if "upper" in loc else (0.04, "bottom")
    ax.text(x, y, text, transform=ax.transAxes, ha=ha, va=va, fontsize=8.5, linespacing=1.45,
            bbox={"facecolor": "white", "edgecolor": "none", "alpha": 0.85, "pad": 2})


def plot_validation(rows: List[Dict], a: Dict, b: Dict, c: Dict, path: Path) -> None:
    _style()
    fig = plt.figure(figsize=(12.5, 10), dpi=220, facecolor="white")
    outer = fig.add_gridspec(2, 2, left=0.065, right=0.985, top=0.895, bottom=0.105, wspace=0.18, hspace=0.32)

    # A: dilution series on log axes, so the low levels are visible
    ax = fig.add_subplot(outer[0, 0])
    ra = [r for r in rows if r["study"] == "A"]
    lim = np.array([4e4, 6e6])
    ax.plot(lim, lim, "--", color=MUTED, lw=1, label="Identity")
    band = a["ols_band"]
    bx = np.array(band["x"])
    ax.fill_between(bx, np.maximum(band["low"], lim[0]), band["high"], color=BLUE, alpha=0.18, lw=0,
                    label="OLS 95% bootstrap CI")
    ax.plot(bx, a["ols"]["slope"] * bx + a["ols"]["intercept"], color=BLUE, lw=1.8, label="OLS fit")
    ax.scatter([r["true_conc"] for r in ra], [r["measured_conc"] for r in ra], s=30, color=BLUE,
               edgecolor="white", lw=0.8, zorder=3, label="Slide (n = 30)")
    ax.set(xscale="log", yscale="log", xlim=lim, ylim=lim, xlabel="True concentration (cells/mL)",
           ylabel="CytoCount concentration (cells/mL)", title="A  Serial dilution")
    p = a["proportionality"]
    _note(ax, f"R² = {a['ols']['r2']:.4f}\nSlope = {a['ols']['slope']:.3f} "
              f"[{a['ols']['slope_ci95'][0]:.3f}, {a['ols']['slope_ci95'][1]:.3f}]\n"
              f"PI = {p['pi']:.3f} [{p['pi_ci95'][0]:.3f}, {p['pi_ci95'][1]:.3f}]")
    ax.legend(loc="lower right")

    # B: viability
    ax = fig.add_subplot(outer[0, 1])
    rb = [r for r in rows if r["study"] == "B"]
    ax.plot([0, 100], [0, 100], "--", color=MUTED, lw=1, label="Identity")
    t = np.array([0, 100])
    ax.plot(t, b["ols"]["slope"] * t + b["ols"]["intercept"], color=BLUE, lw=1.8, label="OLS fit")
    ax.scatter([r["true_viability"] for r in rb], [r["measured_viability"] for r in rb], s=30, color=BLUE,
               edgecolor="white", lw=0.8, zorder=3, label="Slide (n = 25)")
    ax.set(xlim=(-4, 104), ylim=(-4, 104), xlabel="True viability (%)", ylabel="CytoCount viability (%)",
           title="B  Trypan Blue viability mixing")
    _note(ax, f"R² = {b['ols']['r2']:.4f}\nSlope = {b['ols']['slope']:.3f}\nMAE = {b['mae_pp']:.2f} pp\n"
              f"Max error = {b['max_abs_error_pp']:.2f} pp")
    ax.legend(loc="lower right")

    # C: precision
    ax = fig.add_subplot(outer[1, 0])
    lv = a["levels"]
    n = np.array([v["cells_per_square"] for v in lv])
    cv = np.array([v["cv_algorithm_pct"] for v in lv])
    ci = np.array([v["cv_algorithm_ci95"] for v in lv]).T
    # No instrument or manual-count reference here: those CVs include pipetting and loading, these do not.
    top = 1.05 * max([50.0 / 1.05, *ci[1][np.isfinite(ci[1])]])
    ax.plot(n, [v["expected_total_cv_one_square_pct"] for v in lv], "-s", color=ORANGE, lw=1.8, ms=6,
            mec="white", label="Expected total, one square (algorithm + Poisson)")
    ax.errorbar(n, cv, yerr=[cv - ci[0], np.minimum(ci[1], 10 * top) - cv], fmt="-o", color=BLUE, lw=1.8, ms=6, mec="white",
                elinewidth=1, capsize=2, label="Algorithm only (95% CI, n = 5)")
    ax.set(xscale="log", xlim=(4.2, 240), ylim=(0, top), xlabel="Cells per 1 × 1 mm square",
           ylabel="Replicate CV (%)", title="C  Replicate precision, image analysis only")
    ax.set_xticks(n, [str(v) for v in n])
    ax.minorticks_off()
    ax.legend(loc="upper right")

    # D: one small panel per factor, because the factors have different units
    inner = outer[1, 1].subgridspec(2, 2, wspace=0.1, hspace=0.55)
    labels = {"blur_sigma": "Focus blur, σ (px)", "illumination_gradient": "Illumination gradient",
              "tilt_deg": "Camera tilt (°)", "clumped_cells_pct": "Cells in doublets (%)"}
    points = [p for s in c["sweeps"].values() for p in s]
    low = min(min(p["f1"], p["count_recovery"]) for p in points)
    high = max(max(p["f1"], p["count_recovery"]) for p in points)
    for i, (factor, pts) in enumerate(c["sweeps"].items()):
        ax = fig.add_subplot(inner[i // 2, i % 2])
        xs = [p["level"] for p in pts]
        ax.axhspan(100 * c["baseline"]["f1_min"], 100 * c["baseline"]["f1_max"], color="#e6e6e6", lw=0,
                   label="Baseline F1 range, 5 seeds")
        ax.plot(xs, [100 * p["count_recovery"] for p in pts], "-s", color=ORANGE, lw=1.6, ms=5, mec="white",
                label="Count recovery")
        ax.plot(xs, [100 * p["f1"] for p in pts], "-o", color=BLUE, lw=1.6, ms=5, mec="white", label="Detection F1")
        ax.set(ylim=(math.floor(20 * low) * 5 - 2, math.ceil(20 * high) * 5 + 2), xlabel=labels[factor])
        ax.set_xticks(xs, [f"{v:g}" for v in xs])
        if i % 2:
            ax.tick_params(labelleft=False)
        else:
            ax.set_ylabel("%")
        if i == 0:
            ax.set_title("D  Robustness sweeps (one slide per point)")
            fig.legend(*ax.get_legend_handles_labels(), loc="lower right", bbox_to_anchor=(0.985, 0.018), ncol=3)

    fig.suptitle("CytoCount in-silico validation, ISO 20391-2-style analysis", x=0.065, y=0.975, ha="left",
                 fontsize=13.5, fontweight="bold")
    fig.text(0.065, 0.937, "80 synthetic slides with known ground truth. They contain no pipetting, staining or loading "
             "variance, so the CVs in C cannot be compared with instrument or manual-count CVs.",
             fontsize=9, color=MUTED)
    fig.savefig(path, facecolor="white")
    plt.close(fig)


# --------------------------------------------------------------------------- paired mode

PAIRS = (("cytocount", "countess"), ("cytocount", "manual"), ("countess", "manual"))
NAMES = {"cytocount": "CytoCount", "countess": "Countess 3", "manual": "Manual"}
MIN_PAIRS = 10  # below this, intervals and assumption checks say very little
COLUMNS = ["sample_id", "cell_line"] + [f"{m}_{q}" for q in ("conc", "viab") for m in NAMES]


def read_paired(path: Path) -> List[Dict[str, Any]]:
    with open(path, newline="", encoding="utf-8-sig") as fh:
        reader = csv.DictReader(fh)
        missing = [c for c in COLUMNS if c not in (reader.fieldnames or [])]
        if missing:
            raise ValueError(f"{path}: missing column(s): {', '.join(missing)}")
        rows, seen = [], set()
        for line, raw in enumerate(reader, start=2):
            sid = (raw["sample_id"] or "").strip()
            if not sid:
                raise ValueError(f"{path}, line {line}: empty sample_id")
            if sid in seen:
                raise ValueError(f"{path}, line {line}: duplicate sample_id {sid!r}; average technical replicates first")
            seen.add(sid)
            row: Dict[str, Any] = {"sample_id": sid, "cell_line": (raw["cell_line"] or "").strip()}
            for col in COLUMNS[2:]:
                text = (raw[col] or "").strip()
                try:
                    value = float(text) if text else math.nan
                except ValueError:
                    raise ValueError(f"{path}, line {line}: {col} is not a number: {text!r}") from None
                if text and (not math.isfinite(value) or value < 0 or (col.endswith("viab") and value > 100)):
                    raise ValueError(f"{path}, line {line}: {col} out of range: {text!r}")
                row[col] = value
            rows.append(row)
    return rows


# Made-up rows shipped in paired_comparison_template.csv, by value, so that renaming the sample IDs,
# reordering rows or re-saving the file does not turn them into "measurements".
EXAMPLE_ROW_DIGESTS = frozenset((
    "1ef605e0e1780264", "32640fe5ea86097e", "883922c6e4bf529c", "62ab4ce1ece3e871",
    "914caac11e948230", "dc6502dabfeaaed9", "f1ac5f92c1e77d97", "2d6ba88b8107ec7c",
))


def row_digest(row: Dict[str, Any]) -> str:
    text = "|".join("" if math.isnan(row[c]) else repr(float(row[c])) for c in COLUMNS[2:])
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def example_ids(rows: List[Dict[str, Any]]) -> List[str]:
    """Sample IDs of made-up rows: labelled EXAMPLE, or numerically identical to a template row."""
    return [r["sample_id"] for r in rows
            if r["sample_id"].upper().startswith("EXAMPLE") or row_digest(r) in EXAMPLE_ROW_DIGESTS]


def parse_deltas(specs: Sequence[str]) -> Dict[str, float]:
    """``["2", "cytocount_vs_manual=0.25"]`` -> Deming delta per method pair (default 1)."""
    out = {f"{t}_vs_{r}": 1.0 for t, r in PAIRS}
    # Plain values first, so a pair-specific one wins whatever the order
    for spec in sorted(specs, key=lambda v: "=" in v):
        name, _, text = spec.rpartition("=")
        try:
            value = float(text)
        except ValueError:
            raise ValueError(f"--deming-delta: not a number: {spec!r}") from None
        if not math.isfinite(value) or value <= 0:
            raise ValueError(f"--deming-delta must be finite and positive: {spec!r}")
        if name and name not in out:
            raise ValueError(f"--deming-delta: unknown pair {name!r}; use one of {', '.join(out)}")
        out.update({name: value} if name else dict.fromkeys(out, value))
    return out


def compare(test: np.ndarray, ref: np.ndarray, n_boot: int, percent: bool, delta: float = 1.0) -> Dict[str, Any]:
    n = len(test)
    if n < 3:
        return {"n": n, "note": "fewer than 3 complete pairs"}
    idx = np.random.default_rng(2).integers(0, n, size=(n_boot, n))
    slope, intercept = deming(ref, test, delta)
    b_slope, b_int = deming(ref[idx], test[idx], delta)
    out = {
        "n": n,
        "deming": {"slope": float(slope), "intercept": float(intercept), "delta": delta,
                   "slope_ci95": ci95(b_slope), "intercept_ci95": ci95(b_int)},
        "lin_ccc": float(lin_ccc(ref, test)), "lin_ccc_ci95": ci95(lin_ccc(ref[idx], test[idx])),
        "bland_altman": bland_altman(test, ref),
    }
    if percent:
        out["bland_altman_percent"] = bland_altman(test, ref, percent=True)
    return out


def run_paired(csv_path: Path, out_dir: Path, n_boot: int, deltas: Optional[Dict[str, float]] = None,
               allow_example: bool = False) -> int:
    deltas = deltas or parse_deltas([])
    try:
        rows = read_paired(csv_path)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    made_up = example_ids(rows)
    if made_up and not allow_example:
        print(f"error: {csv_path}: {len(made_up)} row(s) are made-up template data ({', '.join(made_up)}). "
              "Delete them, or pass --allow-example for a watermarked demo report.", file=sys.stderr)
        return 2
    example = bool(made_up)
    data: Dict[Tuple[str, str, str], Tuple[np.ndarray, np.ndarray]] = {}
    results: Dict[str, Dict[str, Any]] = {"concentration": {}, "viability": {}}
    for q, label in (("conc", "concentration"), ("viab", "viability")):
        for test, ref in PAIRS:
            pair = np.array([(r[f"{test}_{q}"], r[f"{ref}_{q}"]) for r in rows], float).reshape(-1, 2)
            pair = pair[np.isfinite(pair).all(1)]
            data[q, test, ref] = pair[:, 0], pair[:, 1]
            results[label][f"{test}_vs_{ref}"] = compare(pair[:, 0], pair[:, 1], n_boot, percent=q == "conc",
                                                              delta=deltas[f"{test}_vs_{ref}"])
    if all(r["n"] < 3 for group in results.values() for r in group.values()):
        print(f"error: {csv_path}: no method pair has 3 or more complete samples", file=sys.stderr)
        return 2

    warnings = [f"{label}, {name}: only {r['n']} pairs (fewer than {MIN_PAIRS}). Exploratory only: do not use this to "
                "claim agreement, interchangeability or superiority."
                for label, group in results.items() for name, r in group.items() if r["n"] < MIN_PAIRS]
    out_dir.mkdir(parents=True, exist_ok=True)
    stem = out_dir / f"{csv_path.stem}_report"
    payload = {"source_csv": str(csv_path), "illustrative_example_data": example, "example_sample_ids": made_up,
               "n_samples": len(rows), "warnings": warnings, "deming_delta_is": "var(error, first method) / var(error, second method)",
               "bootstrap_resamples": n_boot, "differences_are": "first method minus second", **results}
    _write_json(Path(f"{stem}.json"), payload)
    _plot_paired(data, results, example, Path(f"{stem}.png"))

    if example:
        print("ILLUSTRATIVE EXAMPLE DATA: these rows are made up, not measurements.")
    for label, group in results.items():
        print(f"\n{label.upper()}")
        for name, r in group.items():
            if "deming" not in r:
                print(f"  {name:<24} n={r['n']}: {r['note']}")
                continue
            ba, unit = (r["bland_altman_percent"], "%") if label == "concentration" else (r["bland_altman"], " pp")
            if "bias" not in ba:
                print(f"  {name:<24} n={r['n']}: too few non-zero pairs for Bland-Altman")
                continue
            d = r["deming"]
            print(f"  {name:<24} n={r['n']:<3} bias {ba['bias']:+.2f}{unit} LoA [{ba['loa_low']:+.2f}, {ba['loa_high']:+.2f}]  "
                  f"Deming slope {d['slope']:.3f} [{d['slope_ci95'][0]:.3f}, {d['slope_ci95'][1]:.3f}]  "
                  f"CCC {r['lin_ccc']:.4f} [{r['lin_ccc_ci95'][0]:.4f}, {r['lin_ccc_ci95'][1]:.4f}]")
            print(f"  {'':<24} empirical 2.5-97.5% LoA [{ba['loa_empirical_low']:+.2f}, {ba['loa_empirical_high']:+.2f}]  "
                  f"{_diagnostic_text(ba, '  ')}  Deming delta {d['delta']:g}")
    for text in warnings:
        print(f"WARNING: {text}", file=sys.stderr)
    print(f"\nWrote {stem}.png\nWrote {stem}.json")
    return 0


def _diagnostic_text(ba: Dict[str, Any], sep: str) -> str:
    def p_of(key: str) -> str:
        test = ba.get(key)
        return "n/a" if not test else "p < 0.001" if test["p"] < 0.001 else f"p = {test['p']:.3f}"
    return f"Shapiro-Wilk {p_of('shapiro_wilk')}{sep}Proportional bias {p_of('proportional_bias')}"


def _plot_paired(data: Dict, results: Dict, example: bool, path: Path) -> None:
    _style()
    fig, axes = plt.subplots(len(PAIRS), 4, figsize=(16, 4.1 * len(PAIRS)), dpi=200, facecolor="white")
    for row, (test, ref) in enumerate(PAIRS):
        for k, (q, label) in enumerate((("conc", "concentration"), ("viab", "viability"))):
            y, x = data[q, test, ref]
            r = results[label][f"{test}_vs_{ref}"]
            reg, ba_ax = axes[row, 2 * k], axes[row, 2 * k + 1]
            letter = 4 * row + 2 * k
            reg.set_title(f"{'ABCDEFGHIJKL'[letter]}  {label.capitalize()}: {NAMES[test]} vs {NAMES[ref]}")
            ba_ax.set_title(f"{'ABCDEFGHIJKL'[letter + 1]}  Bland–Altman: {NAMES[test]} vs {NAMES[ref]}")
            if "deming" not in r:
                for ax in (reg, ba_ax):
                    ax.text(0.5, 0.5, "Fewer than 3 complete pairs", transform=ax.transAxes, ha="center", color=MUTED)
                continue
            scale, unit = (1e6, "10⁶ cells/mL") if q == "conc" else (1.0, "%")
            d, lo, hi = r["deming"], min(x.min(), y.min()) / scale, max(x.max(), y.max()) / scale
            pad = 0.07 * (hi - lo or 1.0)
            line = np.array([lo - pad, hi + pad])
            reg.plot(line, line, "--", color=MUTED, lw=1, label="Identity")
            reg.plot(line, d["slope"] * line + d["intercept"] / scale, color=BLUE, lw=1.8, label="Deming fit")
            reg.scatter(x / scale, y / scale, s=30, color=BLUE, edgecolor="white", lw=0.8, zorder=3)
            reg.set(xlim=line, ylim=line, xlabel=f"{NAMES[ref]} ({unit})", ylabel=f"{NAMES[test]} ({unit})")
            _note(reg, f"n = {r['n']}\nSlope {d['slope']:.3f} [{d['slope_ci95'][0]:.3f}, {d['slope_ci95'][1]:.3f}]\n"
                       f"ρc = {r['lin_ccc']:.3f}")
            reg.legend(loc="lower right")
            if r["n"] < MIN_PAIRS:
                reg.text(0.03, 0.70, f"n < {MIN_PAIRS}: exploratory only", transform=reg.transAxes, color="#c0392b",
                         fontsize=8.5, fontweight="bold", va="top")

            percent = q == "conc"
            ba = r["bland_altman_percent" if percent else "bland_altman"]
            mean, diff = (x + y) / 2, y - x
            if percent:
                keep = mean > 0
                mean, diff = mean[keep], 100 * diff[keep] / mean[keep]
            ba_ax.axhline(0, color=GRID, lw=1.2)
            ba_ax.scatter(mean / scale, diff, s=30, color=BLUE, edgecolor="white", lw=0.8, zorder=3)
            suffix = "%" if percent else " pp"
            if "bias" in ba:
                span = 1.7 * max(abs(ba["loa_low"]), abs(ba["loa_high"]), np.abs(diff).max(), 1e-6)
                ba_ax.set_ylim(-span, span)
                for value in (ba["loa_empirical_low"], ba["loa_empirical_high"]):
                    ba_ax.axhline(value, color=MUTED, lw=1.1, ls=":", label="Empirical 2.5–97.5%")
                ba_ax.legend(*(v[:1] for v in ba_ax.get_legend_handles_labels()), loc="lower left")
                _note(ba_ax, _diagnostic_text(ba, "\n"))
                for value, style, name in ((ba["bias"], "-", "Bias"), (ba["loa_high"], "--", "+1.96 SD"),
                                           (ba["loa_low"], "--", "−1.96 SD")):
                    ba_ax.axhline(value, color=ORANGE, lw=1.4, ls=style)
                    ba_ax.annotate(f"{name}: {_signed(value)}{suffix}", (0.99, value), xycoords=("axes fraction", "data"),
                                   xytext=(0, 3), textcoords="offset points", ha="right", va="bottom", fontsize=8)
            ba_ax.set(xlabel=f"Mean of methods ({unit})", ylabel=f"{NAMES[test]} − {NAMES[ref]} ({suffix.strip()})")
    title = "Paired counter comparison"
    if example:
        title += "  |  ILLUSTRATIVE EXAMPLE DATA, NOT MEASURED"
        fig.text(0.5, 0.48, "EXAMPLE DATA", fontsize=90, color="#999999", alpha=0.16, rotation=22,
                 ha="center", va="center", fontweight="bold")
    fig.suptitle(title, x=0.012, ha="left", fontsize=13.5, fontweight="bold")
    fig.tight_layout(rect=(0, 0, 1, 0.97), h_pad=2)
    fig.savefig(path, facecolor="white")
    plt.close(fig)


# --------------------------------------------------------------------------- run

def _write_json(path: Path, payload: Any) -> None:
    def clean(v: Any) -> Any:
        if isinstance(v, dict):
            return {str(k): clean(x) for k, x in v.items()}
        if isinstance(v, (list, tuple)):
            return [clean(x) for x in v]
        if isinstance(v, np.generic):
            v = v.item()
        if isinstance(v, float):
            return float(f"{v:.8g}") if math.isfinite(v) else None  # significant digits: p-values can be tiny
        return v
    path.write_text(json.dumps(clean(payload), indent=2, allow_nan=False) + "\n", encoding="utf-8")


def engine_hash() -> str:
    h = hashlib.sha256()
    for f in sorted(ENGINE_DIR.glob("*.py")):
        h.update(f.name.encode() + f.read_bytes())
    return h.hexdigest()


def _git_commit() -> Optional[str]:
    try:
        return subprocess.run(["git", "rev-parse", "HEAD"], cwd=HERE, capture_output=True, text=True,
                              check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def gate_failures(a: Dict, b: Dict, c: Dict) -> List[str]:
    """One line per limit in ISO_GATES that is missed. A value that is not a number misses it."""
    failures = []
    for label, value_of, low, high in ISO_GATES:
        value = value_of(a, b, c)
        if not ((low is None or value >= low) and (high is None or value <= high)):
            limits = " and ".join(t for t in (low is not None and f">= {low:g}", high is not None and f"<= {high:g}") if t)
            failures.append(f"{label} is {value:.4f}, must be {limits}")
    return failures


def run_validation(out_dir: Path, workers: int, n_boot: int, seed_offset: int = 0, check: bool = False) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    before, started = engine_hash(), time.perf_counter()
    jobs = build_jobs(seed_offset)
    print(f"Analysing {len(jobs)} synthetic slides with {workers} workers ...", flush=True)
    with ProcessPoolExecutor(max_workers=workers) as pool:
        rows = list(pool.map(analyze_slide, jobs))
    changed = engine_hash() != before

    a = summarize_a([r for r in rows if r["study"] == "A"], n_boot)
    b = summarize_b([r for r in rows if r["study"] == "B"])
    c = summarize_c([r for r in rows if r["study"] == "C"])
    targets = {
        "linearity_r2_ge_0.99": a["ols"]["r2"] >= 0.99,
        "viability_r2_ge_0.98": b["ols"]["r2"] >= 0.98,
        "algorithm_cv_lt_10pct_all_levels": all(v["cv_algorithm_pct"] < 10 for v in a["levels"]),
    }
    json_path, png_path = out_dir / "iso20391_results.json", out_dir / "iso20391_validation.png"
    _write_json(json_path, {
        "scope": "In-silico ISO 20391-2-style analysis of synthetic slides; not evidence of ISO conformity.",
        "provenance": {"git_commit": _git_commit(), "engine_sha256": before, "engine_changed_during_run": changed,
                       "bootstrap_resamples": n_boot, "seed_offset": seed_offset},
        "study_a_dilution": a, "study_b_viability": b, "study_c_robustness": c,
        "project_targets_met": targets, "external_references": REFERENCES, "slides": rows,
    })
    plot_validation(rows, a, b, c, png_path)

    o, d, p = a["ols"], a["wls"], a["proportionality"]
    print(f"\nSTUDY A  dilution series, {a['n_slides']} slides")
    print(f"  OLS     R2 {o['r2']:.5f} [{o['r2_ci95'][0]:.5f}, {o['r2_ci95'][1]:.5f}]  slope {o['slope']:.4f} "
          f"[{o['slope_ci95'][0]:.4f}, {o['slope_ci95'][1]:.4f}]  intercept {o['intercept']:+,.0f} "
          f"[{o['intercept_ci95'][0]:+,.0f}, {o['intercept_ci95'][1]:+,.0f}] cells/mL")
    print(f"  WLS 1/x slope {d['slope']:.4f}  intercept {d['intercept']:+,.0f} cells/mL")
    print(f"  PI {p['pi']:.4f} [{p['pi_ci95'][0]:.4f}, {p['pi_ci95'][1]:.4f}]  beta {p['beta']:.4f}")
    print("  cells/sq   nominal/mL   bias %   CV raw %   CV algorithm %   Poisson %   expected total %")
    for v in a["levels"]:
        print(f"  {v['cells_per_square']:>8} {v['nominal_conc']:>12,.0f} {v['bias_pct']:>+8.2f} {v['cv_raw_pct']:>10.2f} "
              f"{v['cv_algorithm_pct']:>16.2f} {v['poisson_floor_pct']:>11.1f} {v['expected_total_cv_one_square_pct']:>18.1f}")
    print(f"\nSTUDY B  viability, {b['n_slides']} slides\n  R2 {b['ols']['r2']:.5f}  slope {b['ols']['slope']:.4f}  "
          f"intercept {b['ols']['intercept']:+.2f} pp  MAE {b['mae_pp']:.2f} pp  max error {b['max_abs_error_pp']:.2f} pp  "
          f"live/dead calls {b['live_dead_calls']['correct']}/{b['live_dead_calls']['matched_cells']}")
    print(f"\nSTUDY C  robustness, {c['n_slides']} slides\n  baseline F1 {100 * c['baseline']['f1_mean']:.1f}% "
          f"({100 * c['baseline']['f1_min']:.1f}-{100 * c['baseline']['f1_max']:.1f})")
    for factor, pts in c["sweeps"].items():
        print(f"  {factor:<22} " + "  ".join(
            f"{q['level']:g}: F1 {100 * q['f1']:.1f} rec {100 * q['count_recovery']:.0f}%" for q in pts))
    print("\nProject targets: " + ", ".join(f"{k}={'met' if v else 'NOT met'}" for k, v in targets.items()))
    print(f"Wrote {png_path}\nWrote {json_path}  ({time.perf_counter() - started:.0f} s)")
    if changed:
        print("error: engine/cytocount changed during the run; results mix engine versions, rerun", file=sys.stderr)
        return 1
    if check:
        failures = gate_failures(a, b, c)
        if failures:
            print("\nISO GATE: FAIL\n" + "\n".join(f"  - {line}" for line in failures), file=sys.stderr)
            return 1
        print(f"\nISO GATE: PASS ({len(ISO_GATES)} limits met)")
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--paired-csv", type=Path, help="compare methods in a paired lab CSV instead of running the slides")
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--workers", type=int, default=min(5, max(1, (os.cpu_count() or 2) // 2)))
    parser.add_argument("--bootstrap", type=int, default=2000, help="bootstrap resamples (default 2000)")
    parser.add_argument("--seed-offset", type=int, default=0, help="shift every slide's seed to check seed sensitivity")
    parser.add_argument("--check", action="store_true", help="exit with 1 if any limit in ISO_GATES is missed")
    parser.add_argument("--deming-delta", action="append", default=[], metavar="[PAIR=]VALUE",
                        help="paired mode: error-variance ratio, first method over second (default 1). Estimate it from "
                             "replicates. Repeat for single pairs, e.g. cytocount_vs_manual=0.25")
    parser.add_argument("--allow-example", action="store_true",
                        help="paired mode: accept made-up template rows and watermark the report")
    args = parser.parse_args(argv)
    try:
        deltas = parse_deltas(args.deming_delta)
    except ValueError as exc:
        parser.error(str(exc))
    if args.workers < 1 or args.bootstrap < 100 or args.seed_offset < 0:
        parser.error("--workers must be >= 1, --bootstrap >= 100 and --seed-offset >= 0")
    if args.check and args.paired_csv:
        parser.error("--check applies to the synthetic slides, not to --paired-csv")
    if args.paired_csv:
        return run_paired(args.paired_csv, args.output_dir, args.bootstrap, deltas, args.allow_example)
    return run_validation(args.output_dir, args.workers, args.bootstrap, args.seed_offset, args.check)


if __name__ == "__main__":
    sys.exit(main())

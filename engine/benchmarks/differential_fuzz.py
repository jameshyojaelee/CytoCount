"""Differential fuzzer and warning-calibration harness using angular-spectrum wave optics.

Generates realistic brightfield + Trypan Blue slides across a Latin Hypercube
parameter space (defocus -25..+25 um, oblique condenser tilt, cell diameter
6..24 um, bimodal PBMC 7.5/15 um mix, density 50..2500/mm^2, 2-slice stacked
clumps 1..8, warm/cool lamp, JPEG q70..95) via ``wave_simulator.py`` and runs
Python, JS (``web/engine/cv-core.js``), and Swift (``CytoCountCLI`` when built)
on identical pixels.

Outputs:
  - Largest cross-engine count, viability, and QC disagreements (reproducible by seed)
  - Through-focus Python vs JS (vs Swift) sensitivity profile (-25..+25 um)
  - Warning calibration curve per engine and Gate G6 check (<= 2% unwarned with >20% count error)

Usage:
    PYTHONPATH=engine .venv/bin/python engine/benchmarks/differential_fuzz.py --smoke
    PYTHONPATH=engine .venv/bin/python engine/benchmarks/differential_fuzz.py --n-slides 12 --through-focus
    PYTHONPATH=engine .venv/bin/python engine/benchmarks/differential_fuzz.py --n-slides 200 --output /tmp/fuzz_200.json
"""

from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image
from scipy.optimize import linear_sum_assignment

REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_ROOT = REPO_ROOT / "engine"
BENCH_ROOT = Path(__file__).resolve().parent
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))
if str(BENCH_ROOT) not in sys.path:
    sys.path.insert(0, str(BENCH_ROOT))

from cytocount import CellDetector, DetectionParams  # noqa: E402
from wave_simulator import WaveCell, WaveSimConfig, WaveSimResult, simulate_wave_slide  # noqa: E402

DEFAULT_CV_CORE_JS = REPO_ROOT / "web" / "engine" / "cv-core.js"
DEFAULT_SWIFT_CLI = REPO_ROOT / "Packages" / "CytoCountCore" / ".build" / "release" / "CytoCountCLI"
ERROR_THRESHOLDS: Tuple[float, ...] = (0.05, 0.10, 0.15, 0.20, 0.30, 0.50)
GATE_G6_MAX_UNWARNED_RATE = 0.02

_NODE_WORKER_ESM = r"""
import fs from "node:fs";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(process.argv[1]).href);
const analyzeRGBA = mod.analyzeRGBA;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  const raw = fs.readFileSync(req.rgba_path);
  const rgba = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);
  const t0 = performance.now();
  const res = analyzeRGBA(rgba, req.width, req.height, req.params || {}, false);
  const dt = performance.now() - t0;
  const cells = (res.cells || []).map((c) => ({
    x: c.x,
    y: c.y,
    radius_px: c.radius_px,
    is_live: !!c.is_live,
    is_included: c.is_included !== false,
  }));
  const summary = res.summary || {};
  const quality = res.quality || {};
  process.stdout.write(JSON.stringify({
    cells,
    total_count: cells.length,
    included_total: summary.included_total ?? cells.length,
    viability_percent: summary.viability_percent ?? null,
    viability_available: summary.viability_available !== false,
    qc_status: quality.qc_status || "pass",
    focus_score: quality.focus_score ?? 0.0,
    range_status: summary.range_status || summary.density_status || "optimal",
    warnings: [...new Set([...(quality.warnings || []), ...(summary.warnings || [])])],
    elapsed_ms: Math.round(dt * 10) / 10,
  }) + "\n");
}
"""


class PersistentNodeJSRunner:
    """Runs web/engine/cv-core.js analyzeRGBA in one long-lived Node process."""

    def __init__(self, cv_core_path: Path = DEFAULT_CV_CORE_JS) -> None:
        self.cv_core_path = cv_core_path
        self._proc: Optional[subprocess.Popen[str]] = None

    def __enter__(self) -> "PersistentNodeJSRunner":
        self._proc = subprocess.Popen(
            ["node", "--input-type=module", "-e", _NODE_WORKER_ESM, str(self.cv_core_path)],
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

    def analyze(self, img: Image.Image, params: Dict[str, Any]) -> Dict[str, Any]:
        if self._proc is None or self._proc.stdin is None or self._proc.stdout is None:
            raise RuntimeError("PersistentNodeJSRunner must be used inside a context manager")
        rgba = img.convert("RGBA")
        fd, tmp_path = tempfile.mkstemp(prefix="cc_fuzz_", suffix=".rgba")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(rgba.tobytes())
            payload = {
                "rgba_path": tmp_path,
                "width": rgba.width,
                "height": rgba.height,
                "params": params,
            }
            self._proc.stdin.write(json.dumps(payload) + "\n")
            self._proc.stdin.flush()
            out_line = self._proc.stdout.readline()
            if not out_line:
                err = self._proc.stderr.read() if self._proc.stderr else ""
                raise RuntimeError(f"Node JS worker terminated unexpectedly: {err}")
            return json.loads(out_line)
        finally:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _run_python_engine(img: Image.Image, params: Dict[str, Any]) -> Dict[str, Any]:
    t0 = time.perf_counter()
    p = DetectionParams.from_dict(params)
    res = CellDetector.analyze_image(img, params=p, return_debug_layers=False)
    dt_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    cells = [
        {
            "x": c.x,
            "y": c.y,
            "radius_px": c.radius_px,
            "is_live": c.is_live,
            "is_included": c.is_included,
        }
        for c in res.cells
    ]
    warnings = list(dict.fromkeys(list(res.quality.warnings) + list(res.summary.warnings)))
    return {
        "cells": cells,
        "total_count": len(cells),
        "included_total": res.summary.included_total,
        "viability_percent": res.summary.viability_percent,
        "viability_available": res.summary.viability_available,
        "qc_status": res.quality.qc_status,
        "focus_score": res.quality.focus_score,
        "range_status": getattr(res.summary, "range_status", res.summary.density_status),
        "warnings": warnings,
        "elapsed_ms": dt_ms,
    }


def _run_swift_engine(
    jpeg_bytes: bytes,
    params: Dict[str, Any],
    swift_cli: Path = DEFAULT_SWIFT_CLI,
) -> Optional[Dict[str, Any]]:
    if not swift_cli.exists():
        return None
    fd_img, img_path = tempfile.mkstemp(prefix="cc_fuzz_", suffix=".jpg")
    try:
        with os.fdopen(fd_img, "wb") as f:
            f.write(jpeg_bytes)
        t0 = time.perf_counter()
        proc = subprocess.run(
            [str(swift_cli), "--image", img_path, "--params", json.dumps(params)],
            capture_output=True,
            text=True,
            check=True,
        )
        dt_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        data = json.loads(proc.stdout)
        cells = data.get("cells", [])
        summary = data.get("summary", {})
        quality = data.get("quality", {})
        return {
            "cells": [
                {
                    "x": c["x"],
                    "y": c["y"],
                    "radius_px": c.get("radius_px", 5.0),
                    "is_live": bool(c.get("is_live", True)),
                    "is_included": bool(c.get("is_included", True)),
                }
                for c in cells
            ],
            "total_count": len(cells),
            "included_total": summary.get("included_total", len(cells)),
            "viability_percent": summary.get("viability_percent"),
            "viability_available": summary.get("viability_available", True),
            "qc_status": quality.get("qc_status", "pass"),
            "focus_score": quality.get("focus_score", 0.0),
            "range_status": summary.get("range_status", summary.get("density_status", "optimal")),
            "warnings": list(dict.fromkeys(quality.get("warnings", []) + summary.get("warnings", []))),
            "elapsed_ms": dt_ms,
        }
    finally:
        try:
            os.unlink(img_path)
        except OSError:
            pass


def _bipartite_f1(gt: Sequence[WaveCell], preds: Sequence[Dict[str, Any]]) -> Dict[str, float]:
    n_gt, n_pr = len(gt), len(preds)
    if n_gt == 0:
        return {"precision": 1.0 if n_pr == 0 else 0.0, "recall": 1.0, "f1": 1.0 if n_pr == 0 else 0.0}
    if n_pr == 0:
        return {"precision": 0.0, "recall": 0.0, "f1": 0.0}
    cost = np.full((n_gt, n_pr), 1e6, dtype=np.float64)
    for i, g in enumerate(gt):
        for j, p in enumerate(preds):
            d = math.hypot(g.x - p["x"], g.y - p["y"])
            if d <= max(6.5, max(g.radius_px, float(p.get("radius_px", 5.0))) * 1.25):
                cost[i, j] = d
    rows, cols = linear_sum_assignment(cost)
    tp = int(sum(1 for r, c in zip(rows, cols) if cost[r, c] < 1e5))
    prec = tp / n_pr
    rec = tp / n_gt
    f1 = (2.0 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
    return {"precision": round(prec, 4), "recall": round(rec, 4), "f1": round(f1, 4)}


def _is_warned(engine_out: Dict[str, Any]) -> bool:
    """True if the engine surfaced a QC, range, or textual warning to the user."""
    if engine_out.get("qc_status") in ("warn", "fail"):
        return True
    if engine_out.get("range_status") in ("crowded", "saturated", "low_severe"):
        return True
    return bool(engine_out.get("warnings"))


def _latin_hypercube(n_samples: int, n_dims: int, rng: np.random.Generator) -> np.ndarray:
    """Stratified Latin Hypercube samples in [0, 1)^n_dims."""
    u = np.zeros((n_samples, n_dims), dtype=np.float64)
    for d in range(n_dims):
        perm = rng.permutation(n_samples)
        u[:, d] = (perm + rng.uniform(0.0, 1.0, size=n_samples)) / float(n_samples)
    return u


def build_lhs_configs(n_slides: int, seed: int = 2800) -> List[WaveSimConfig]:
    """Sample diverse wave-optics configurations across a stratified Latin Hypercube."""
    rng = np.random.default_rng(seed)
    u = _latin_hypercube(n_slides, 10, rng)
    configs: List[WaveSimConfig] = []

    for i in range(n_slides):
        defocus_um = float(-25.0 + 50.0 * u[i, 0])
        oblique_tilt_na = float(0.10 * u[i, 1])
        # Log-uniform cell density from 50 to 2500 cells/mm^2
        density_per_mm2 = float(50.0 * ((2500.0 / 50.0) ** u[i, 2]))
        bimodal_pbmc = bool(u[i, 3] < 0.22)
        mean_diam_um = float(6.8 + (22.0 - 6.8) * u[i, 4])
        d_lo = max(6.0, round(mean_diam_um * 0.88, 2))
        d_hi = min(24.0, round(mean_diam_um * 1.12, 2))
        clump_size = int(1 + min(7, int(math.floor(8.0 * u[i, 5]))))
        lamp_temp_k = float(3200.0 + (6800.0 - 3200.0) * u[i, 6])
        jpeg_quality = int(round(70.0 + 25.0 * u[i, 7]))
        viability_fraction = float(0.25 + 0.70 * u[i, 8])
        ruled = bool(u[i, 9] < 0.35 and density_per_mm2 < 1200.0 and mean_diam_um >= 10.0)

        # Pick pixel scale so small 6-8 um cells have >= 1.0 px/um and ruled 1mm fits nicely
        if ruled:
            grid_mode = "single_square_1mm"
            width = height = 640
            px_per_um = (640.0 * 0.72) / 1000.0
        else:
            grid_mode = "free_fov"
            width = height = 512
            px_per_um = 1.0 if (bimodal_pbmc or mean_diam_um < 10.0 or density_per_mm2 > 1000.0) else 0.85

        configs.append(
            WaveSimConfig(
                width=width,
                height=height,
                px_per_micron=px_per_um,
                grid_mode=grid_mode,
                defocus_um=round(defocus_um, 2),
                z_jitter_um=round(float(rng.uniform(1.0, 3.5)), 2),
                oblique_tilt_na=round(oblique_tilt_na, 4),
                oblique_tilt_angle_deg=round(float(rng.uniform(0.0, 360.0)), 1),
                density_per_mm2=round(density_per_mm2, 1),
                viability_fraction=round(viability_fraction, 3),
                cell_diameter_um_range=(d_lo, d_hi),
                bimodal_pbmc=bimodal_pbmc,
                clump_size=clump_size,
                clump_fraction=0.28 if clump_size >= 2 else 0.0,
                num_bubbles=int(rng.integers(0, 2)),
                num_debris=int(rng.integers(1, 4)),
                phase_rulings=ruled,
                lamp_temp_k=round(lamp_temp_k, 0),
                illumination_gradient=round(float(rng.uniform(0.06, 0.24)), 3),
                eyepiece_vignette=ruled and bool(rng.random() < 0.5),
                jpeg_quality=jpeg_quality,
                seed=seed + 100 + i,
            )
        )
    return configs


def _params_for_sim(res: WaveSimResult) -> Dict[str, Any]:
    cfg = res.config
    min_d = 4.5 if (cfg.bimodal_pbmc or cfg.cell_diameter_um_range[0] < 8.0) else 6.0
    max_d = max(30.0, cfg.cell_diameter_um_range[1] * 1.4)
    params: Dict[str, Any] = {
        "chamber_type": "neubauer_improved",
        "grid_mode": cfg.grid_mode,
        "dilution_factor": 2.0,
        "min_cell_diameter_um": round(min_d, 1),
        "max_cell_diameter_um": round(max_d, 1),
        "sensitivity": 0.55,
    }
    if cfg.grid_mode == "free_fov":
        params["manual_px_per_micron"] = round(res.px_per_micron, 6)
    return params


def compute_warning_calibration(
    records: Sequence[Dict[str, Any]],
    engine_name: str,
) -> Dict[str, Any]:
    """Compute warning calibration curve and Gate G6 status for one engine."""
    valid = [r for r in records if engine_name in r["engines"]]
    n_total = len(valid)
    if n_total == 0:
        return {"n_total": 0, "gate_g6_pass": True, "curve": []}

    n_warned = sum(1 for r in valid if r["engines"][engine_name]["warned"])
    curve: List[Dict[str, Any]] = []
    unwarned_gt_20 = 0.0

    for tau in ERROR_THRESHOLDS:
        above = [r for r in valid if r["engines"][engine_name]["rel_count_err"] > tau]
        unwarned_above = [r for r in above if not r["engines"][engine_name]["warned"]]
        unwarned_rate = len(unwarned_above) / float(n_total)
        warn_recall = (
            (len(above) - len(unwarned_above)) / float(len(above)) if above else 1.0
        )
        if abs(tau - 0.20) < 1e-6:
            unwarned_gt_20 = unwarned_rate
        curve.append(
            {
                "error_threshold": tau,
                "n_above_threshold": len(above),
                "n_unwarned_above_threshold": len(unwarned_above),
                "unwarned_share_of_all": round(unwarned_rate, 4),
                "warning_recall": round(warn_recall, 4),
            }
        )

    return {
        "n_total": n_total,
        "n_warned": n_warned,
        "warn_rate": round(n_warned / float(n_total), 4),
        "unwarned_gt_20pct_rate": round(unwarned_gt_20, 4),
        "gate_g6_threshold": GATE_G6_MAX_UNWARNED_RATE,
        "gate_g6_pass": unwarned_gt_20 <= GATE_G6_MAX_UNWARNED_RATE,
        "curve": curve,
    }


def evaluate_slide(
    res: WaveSimResult,
    engines: Sequence[str],
    js_runner: Optional[PersistentNodeJSRunner],
    swift_cli: Path,
) -> Dict[str, Any]:
    """Run requested engines on one simulated slide and collect accuracy + disagreement metrics."""
    params = _params_for_sim(res)
    gt_total = len(res.cells)
    gt_live = sum(1 for c in res.cells if c.is_live)
    gt_viab = (100.0 * gt_live / gt_total) if gt_total > 0 else 0.0

    eng_outputs: Dict[str, Dict[str, Any]] = {}
    if "python" in engines:
        eng_outputs["python"] = _run_python_engine(res.image, params)
    if "js" in engines and js_runner is not None:
        eng_outputs["js"] = js_runner.analyze(res.image, params)
    if "swift" in engines:
        sw = _run_swift_engine(res.jpeg_bytes, params, swift_cli=swift_cli)
        if sw is not None:
            eng_outputs["swift"] = sw

    eng_metrics: Dict[str, Any] = {}
    for name, out in eng_outputs.items():
        match = _bipartite_f1(res.cells, out["cells"])
        pred_total = int(out["total_count"])
        rel_err = abs(pred_total - gt_total) / float(max(gt_total, 1))
        raw_viab = out.get("viability_percent")
        viab_pct = round(float(raw_viab), 2) if raw_viab is not None else None
        viab_err = round(abs(float(raw_viab) - gt_viab), 2) if (raw_viab is not None and gt_total > 0) else None
        eng_metrics[name] = {
            "total_count": pred_total,
            "included_total": int(out["included_total"]),
            "viability_percent": viab_pct,
            "viability_err_pp": viab_err,
            "rel_count_err": round(rel_err, 4),
            "f1": match["f1"],
            "precision": match["precision"],
            "recall": match["recall"],
            "qc_status": out["qc_status"],
            "focus_score": round(float(out["focus_score"]), 2),
            "range_status": out["range_status"],
            "warned": _is_warned(out),
            "n_warnings": len(out["warnings"]),
            "elapsed_ms": out["elapsed_ms"],
        }

    # Pairwise cross-engine disagreements
    disagreements: Dict[str, Any] = {}
    active = list(eng_metrics.keys())
    for idx_a in range(len(active)):
        for idx_b in range(idx_a + 1, len(active)):
            a, b = active[idx_a], active[idx_b]
            ma, mb = eng_metrics[a], eng_metrics[b]
            abs_diff = abs(ma["total_count"] - mb["total_count"])
            denom = max(1, ma["total_count"], mb["total_count"], gt_total)
            rel_diff = abs_diff / float(denom)
            va, vb = ma["viability_percent"], mb["viability_percent"]
            viab_diff = round(abs(va - vb), 2) if (va is not None and vb is not None) else None
            disagreements[f"{a}_vs_{b}"] = {
                "abs_count_diff": abs_diff,
                "rel_count_diff": round(rel_diff, 4),
                "viability_diff_pp": viab_diff,
                "qc_mismatch": ma["qc_status"] != mb["qc_status"],
            }

    return {
        "seed": res.config.seed,
        "sim_elapsed_sec": round(res.elapsed_sec, 3),
        "config": res.config.to_dict(),
        "ground_truth": {
            "total": gt_total,
            "live": gt_live,
            "dead": gt_total - gt_live,
            "viability_percent": round(gt_viab, 2),
        },
        "engines": eng_metrics,
        "disagreements": disagreements,
    }


def run_through_focus_sweep(
    defocus_values_um: Sequence[float],
    engines: Sequence[str],
    js_runner: Optional[PersistentNodeJSRunner],
    swift_cli: Path,
    seed: int = 2899,
) -> List[Dict[str, Any]]:
    """Evaluate Python vs JS (vs Swift) across negative to positive defocus on identical cells."""
    rows: List[Dict[str, Any]] = []
    for z_um in defocus_values_um:
        cfg = WaveSimConfig(
            width=512,
            height=512,
            px_per_micron=1.0,
            grid_mode="free_fov",
            defocus_um=float(z_um),
            z_jitter_um=1.0,
            density_per_mm2=260.0,
            viability_fraction=0.78,
            cell_diameter_um_range=(12.0, 16.0),
            clump_size=3,
            clump_fraction=0.20,
            jpeg_quality=88,
            seed=seed,
        )
        res = simulate_wave_slide(cfg)
        rows.append(evaluate_slide(res, engines, js_runner, swift_cli))
    return rows


def main() -> None:
    parser = argparse.ArgumentParser(description="Wave-optics differential fuzzer and warning calibrator")
    parser.add_argument("--n-slides", type=int, default=12, help="Number of Latin Hypercube slides (default: 12)")
    parser.add_argument("--engines", type=str, default="python,js,swift", help="Comma-separated engines")
    parser.add_argument("--seed", type=int, default=2800, help="Base random seed")
    parser.add_argument("--through-focus", action="store_true", help="Also run through-focus sweep (-20..+20 um)")
    parser.add_argument("--smoke", action="store_true", help="Fast 2-slide LHS + 5-point through-focus smoke run")
    parser.add_argument("--top-k", type=int, default=5, help="Number of largest disagreements to report")
    parser.add_argument("--swift-cli", type=Path, default=DEFAULT_SWIFT_CLI, help="Path to CytoCountCLI binary")
    parser.add_argument("--output", type=Path, default=None, help="Optional JSON report output path")
    args = parser.parse_args()

    t_start = time.perf_counter()
    req_engines = [e.strip().lower() for e in args.engines.split(",") if e.strip()]
    swift_available = ("swift" in req_engines) and args.swift_cli.exists()
    active_engines = [e for e in req_engines if e != "swift" or swift_available]
    if "swift" in req_engines and not swift_available:
        print(f"Note: Swift CLI not found at {args.swift_cli}; skipping swift engine.")

    n_slides = 2 if args.smoke else max(1, args.n_slides)
    run_tf = args.through_focus or args.smoke
    tf_grid = (-16.0, -8.0, 0.0, 8.0, 16.0) if args.smoke else (-20.0, -12.0, -6.0, 0.0, 4.0, 8.0, 14.0, 20.0)

    configs = build_lhs_configs(n_slides, seed=args.seed)
    lhs_records: List[Dict[str, Any]] = []
    tf_records: List[Dict[str, Any]] = []

    use_js = "js" in active_engines
    js_ctx = PersistentNodeJSRunner() if use_js else None

    if js_ctx is not None:
        js_ctx.__enter__()
    try:
        for cfg in configs:
            sim_res = simulate_wave_slide(cfg)
            lhs_records.append(evaluate_slide(sim_res, active_engines, js_ctx, args.swift_cli))

        if run_tf:
            tf_records = run_through_focus_sweep(tf_grid, active_engines, js_ctx, args.swift_cli, seed=args.seed + 99)
    finally:
        if js_ctx is not None:
            js_ctx.__exit__(None, None, None)

    # Surface top-K largest cross-engine disagreements
    ranked_disagreements: List[Dict[str, Any]] = []
    for rec in lhs_records:
        for pair_key, d in rec["disagreements"].items():
            ranked_disagreements.append(
                {
                    "seed": rec["seed"],
                    "pair": pair_key,
                    "abs_count_diff": d["abs_count_diff"],
                    "rel_count_diff": d["rel_count_diff"],
                    "viability_diff_pp": d["viability_diff_pp"],
                    "qc_mismatch": d["qc_mismatch"],
                    "defocus_um": rec["config"]["defocus_um"],
                    "density_per_mm2": rec["config"]["density_per_mm2"],
                    "clump_size": rec["config"]["clump_size"],
                    "bimodal_pbmc": rec["config"]["bimodal_pbmc"],
                    "gt_total": rec["ground_truth"]["total"],
                    "counts": {k: v["total_count"] for k, v in rec["engines"].items()},
                }
            )
    ranked_disagreements.sort(
        key=lambda x: (x["rel_count_diff"], x["abs_count_diff"], x["viability_diff_pp"] or 0.0),
        reverse=True,
    )

    calibration = {e: compute_warning_calibration(lhs_records, e) for e in active_engines}
    total_sec = round(time.perf_counter() - t_start, 2)

    report: Dict[str, Any] = {
        "n_lhs_slides": len(lhs_records),
        "active_engines": active_engines,
        "total_elapsed_sec": total_sec,
        "mean_sim_sec": round(float(np.mean([r["sim_elapsed_sec"] for r in lhs_records])), 3) if lhs_records else 0.0,
        "warning_calibration": calibration,
        "top_disagreements": ranked_disagreements[: args.top_k],
        "lhs_records": lhs_records,
        "through_focus": tf_records,
    }

    # Print concise human-readable summary
    print(
        f"Differential fuzz complete: {len(lhs_records)} LHS slides "
        f"(avg sim {report['mean_sim_sec']:.2f}s/slide) + {len(tf_records)} through-focus points "
        f"in {total_sec:.2f}s across {active_engines}"
    )
    has_sw = "swift" in active_engines
    sw_hdr = " | {'SwDet':>5} {'SwF1':>6} {'SwQC':>5}" if has_sw else ""
    print("\nLHS Slide Summary:")
    print(f"{'Seed':>6} {'Defoc':>6} {'Dens':>6} {'Clmp':>4} {'GT':>4} | {'PyDet':>5} {'PyF1':>6} {'PyQC':>5} | {'JsDet':>5} {'JsF1':>6} {'JsQC':>5}" + (" |  SwDet   SwF1  SwQC" if has_sw else ""))
    for rec in lhs_records:
        py = rec["engines"].get("python", {})
        js = rec["engines"].get("js", {})
        sw = rec["engines"].get("swift", {})
        sw_col = (
            f" | {sw.get('total_count', '-'):>5} {sw.get('f1', 0.0)*100:>5.1f}% {sw.get('qc_status', '-'):>5}"
            if has_sw
            else ""
        )
        print(
            f"{rec['seed']:>6} {rec['config']['defocus_um']:>+6.1f} {rec['config']['density_per_mm2']:>6.0f} "
            f"{rec['config']['clump_size']:>4} {rec['ground_truth']['total']:>4} | "
            f"{py.get('total_count', '-'):>5} {py.get('f1', 0.0)*100:>5.1f}% {py.get('qc_status', '-'):>5} | "
            f"{js.get('total_count', '-'):>5} {js.get('f1', 0.0)*100:>5.1f}% {js.get('qc_status', '-'):>5}{sw_col}"
        )

    if tf_records:
        print("\nThrough-Focus Sweep (identical wave-optics pixels across active engines):")
        print(
            f"{'Defocus(um)':>11} {'GT':>4} | {'PyDet':>5} {'PyF1':>6} {'PyViab':>6} {'PyFoc':>6} {'PyQC':>5} | "
            f"{'JsDet':>5} {'JsF1':>6} {'JsViab':>6} {'JsFoc':>6} {'JsQC':>5}"
            + (" |  SwDet   SwF1 SwViab  SwFoc  SwQC" if has_sw else "")
        )
        def _fmt_viab(rec_eng: Dict[str, Any]) -> str:
            v = rec_eng.get("viability_percent")
            return f"{v:>5.1f}%" if isinstance(v, (int, float)) else "  n/a "

        for rec in tf_records:
            py = rec["engines"].get("python", {})
            js = rec["engines"].get("js", {})
            sw = rec["engines"].get("swift", {})
            sw_col = (
                f" | {sw.get('total_count', '-'):>5} {sw.get('f1', 0.0)*100:>5.1f}% {_fmt_viab(sw)} {sw.get('focus_score', 0.0):>6.1f} {sw.get('qc_status', '-'):>5}"
                if has_sw
                else ""
            )
            print(
                f"{rec['config']['defocus_um']:>+11.1f} {rec['ground_truth']['total']:>4} | "
                f"{py.get('total_count', '-'):>5} {py.get('f1', 0.0)*100:>5.1f}% {_fmt_viab(py)} {py.get('focus_score', 0.0):>6.1f} {py.get('qc_status', '-'):>5} | "
                f"{js.get('total_count', '-'):>5} {js.get('f1', 0.0)*100:>5.1f}% {_fmt_viab(js)} {js.get('focus_score', 0.0):>6.1f} {js.get('qc_status', '-'):>5}{sw_col}"
            )

    print("\nWarning Calibration (Gate G6 <= 2.0% unwarned with >20% count error):")
    for eng, cal in calibration.items():
        status = "PASS" if cal["gate_g6_pass"] else "FAIL"
        print(
            f"  {eng:<8} n={cal['n_total']} warn_rate={cal['warn_rate']*100:>5.1f}% "
            f"unwarned_gt20%={cal['unwarned_gt_20pct_rate']*100:>5.1f}%  Gate G6={status}"
        )

    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"\nSaved full report to {args.output}")


if __name__ == "__main__":
    main()

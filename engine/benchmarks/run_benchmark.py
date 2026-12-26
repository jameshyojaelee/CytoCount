"""End-to-end quantitative + visual benchmark suite for CytoCount 2.7.

Two viability metrics are reported because they answer different questions. ViabAcc is the share of matched
cells with the right live/dead label. ViabErr is the slide-level error, |measured - true viability| in
percentage points, which also counts missed cells and false detections. Its mean over slides is the MAE.

As a regression gate (exit code 1 if any scenario got worse than the baseline allows):

    PYTHONPATH=engine .venv/bin/python engine/benchmarks/run_benchmark.py --check contract/benchmark_baseline.json

After a reviewed, intended change of the engine, record the new scores with --write-baseline and the same path.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from scipy.optimize import linear_sum_assignment

import cytocount
from cytocount import CellDetector, DetectionParams
from cytocount.synthetic import GroundTruthCell, SyntheticScenario, build_benchmark_suite

DEFAULT_OUT = Path(__file__).resolve().parent / "results"

# What --check accepts, relative to the baseline. These live here so that a new baseline cannot loosen them.
MAX_F1_DROP = 0.02
MAX_COUNT_CHANGE_REL = 0.05
MAX_COUNT_CHANGE_CELLS = 2       # used where 5 % is less than this many cells
MAX_VIAB_ACC_DROP = 0.05         # share of matched cells with the right live/dead label
MAX_VIAB_ERR_RISE_PP = 2.0
MAX_SCALE_ERR_RISE_PCT = 1.0     # 1 % of scale is 2 % of counted area
_EPS = 1e-9
# Baseline key -> key in the benchmark summary
BASELINE_FIELDS = {
    "gt_count": "gt_count", "count": "pred_count", "precision": "precision", "recall": "recall", "f1": "f1",
    "blank_fp": "blank_fp", "viability_cell_acc": "viability_cell_acc", "slide_viab_err": "viability_mae_pp",
    "scale_err_pct": "scale_err_pct",
}


def match_detections(
    gt: List[GroundTruthCell],
    preds: List,
) -> Tuple[int, int, int, int, int, int, int]:
    """Optimal bipartite matching between ground truth and predicted cells.

    Returns: (tp, fp, fn, live_dead_correct, clump_tp, clump_total, pred_count)
    """
    n_gt = len(gt)
    n_pr = len(preds)
    clump_total = sum(1 for g in gt if g.is_clumped)

    if n_gt == 0:
        return 0, n_pr, 0, 0, 0, 0, n_pr
    if n_pr == 0:
        return 0, 0, n_gt, 0, 0, clump_total, 0

    cost = np.full((n_gt, n_pr), 1e6, dtype=np.float64)
    for i, g in enumerate(gt):
        for j, p in enumerate(preds):
            d = float(np.hypot(g.x - p.x, g.y - p.y))
            max_match = max(6.0, max(g.radius_px, p.radius_px) * 1.15)
            if d <= max_match:
                cost[i, j] = d

    row_ind, col_ind = linear_sum_assignment(cost)
    tp = 0
    viab_correct = 0
    clump_tp = 0
    for r, c in zip(row_ind, col_ind):
        if cost[r, c] < 1e5:
            tp += 1
            if gt[r].is_live == preds[c].is_live:
                viab_correct += 1
            if gt[r].is_clumped:
                clump_tp += 1

    fp = n_pr - tp
    fn = n_gt - tp
    return tp, fp, fn, viab_correct, clump_tp, clump_total, n_pr


_REAL_ANALYZE_IMAGE = CellDetector.analyze_image


def _analyze_scenario_worker(args: Tuple[Any, DetectionParams]) -> Any:
    img, params = args
    return CellDetector.analyze_image(img, params=params, return_debug_layers=False)


def evaluate(scenarios: Sequence[SyntheticScenario], workers: Optional[int] = None) -> Tuple[Dict, List]:
    """Run the engine on every scenario. Returns the summary and what the visual plate needs."""
    rows = []
    visual_items = []

    print(f"{'Scenario':<28} {'GT':>4} {'Pred':>4} {'TP':>4} {'FP':>3} {'FN':>3} {'Prec':>6} {'Rec':>6} {'F1':>6} {'ViabAcc':>7} {'ViabErr':>7} {'ClumpR':>6} {'ScaleErr':>8} {'Time':>7}")
    print("-" * 120)

    params_list = [DetectionParams(grid_mode=sc.grid_mode, dilution_factor=sc.dilution_factor) for sc in scenarios]
    n_workers = workers if workers is not None else min(len(scenarios), max(1, os.cpu_count() or 1))
    use_pool = (
        n_workers > 1
        and len(scenarios) > 1
        and CellDetector.analyze_image is _REAL_ANALYZE_IMAGE
    )
    if use_pool:
        with ProcessPoolExecutor(max_workers=n_workers) as pool:
            results = list(pool.map(_analyze_scenario_worker, [(sc.image, p) for sc, p in zip(scenarios, params_list)]))
    else:
        results = [
            CellDetector.analyze_image(sc.image, params=p, return_debug_layers=False)
            for sc, p in zip(scenarios, params_list)
        ]

    for sc, res in zip(scenarios, results):

        tp, fp, fn, viab_ok, clump_tp, clump_tot, n_pr = match_detections(sc.ground_truth, res.cells)
        n_gt = len(sc.ground_truth)
        prec = (tp / (tp + fp)) if (tp + fp) > 0 else (1.0 if n_gt == 0 else 0.0)
        rec = (tp / (tp + fn)) if (tp + fn) > 0 else 1.0
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        viab_acc = (viab_ok / tp) if tp > 0 else (1.0 if n_gt == 0 else 0.0)
        clump_rec = (clump_tp / clump_tot) if clump_tot > 0 else 1.0

        gt_live = sum(1 for g in sc.ground_truth if g.is_live)
        gt_viab = (100.0 * gt_live / n_gt) if n_gt > 0 else 0.0
        pred_live = sum(1 for c in res.cells if c.is_live)
        pred_viab = (100.0 * pred_live / n_pr) if n_pr > 0 else 0.0
        viab_mae = abs(pred_viab - gt_viab) if n_gt > 0 else 0.0

        scale_err_pct = abs(res.calibration.px_per_micron - sc.px_per_micron) / sc.px_per_micron * 100.0
        t_ms = res.timings_ms["total"]

        print(
            f"{sc.name:<28} {n_gt:>4} {n_pr:>4} {tp:>4} {fp:>3} {fn:>3} "
            f"{prec*100:>5.1f}% {rec*100:>5.1f}% {f1*100:>5.1f}% "
            f"{viab_acc*100:>6.1f}% {f'{viab_mae:.1f}pp' if n_gt else 'n/a':>7} {clump_rec*100:>5.1f}% {scale_err_pct:>7.1f}% {t_ms:>6.0f}ms"
        )

        rows.append({
            "name": sc.name,
            "description": sc.description,
            "gt_count": n_gt,
            "pred_count": n_pr,
            "tp": tp,
            "fp": fp,
            "fn": fn,
            "blank_fp": n_pr if n_gt == 0 else None,
            "precision": round(prec, 4),
            "recall": round(rec, 4),
            "f1": round(f1, 4),
            "viability_cell_acc": round(viab_acc, 4),
            "viability_mae_pp": round(viab_mae, 2),
            "clump_recall": round(clump_rec, 4),
            "scale_err_pct": round(scale_err_pct, 2),
            "auto_calibrated": res.calibration.auto_detected,
            "rotation_est_deg": res.calibration.rotation_deg,
            "rotation_gt_deg": sc.rotation_deg,
            "time_ms": t_ms,
        })
        visual_items.append((sc, res, prec, rec, f1, viab_acc, viab_mae))

    # Aggregate metrics (over non-blank scenarios)
    non_blank = [r for r in rows if r["gt_count"] > 0]
    summary = {
        "blank_fp": rows[0]["fp"],
        "mean_precision": round(float(np.mean([r["precision"] for r in non_blank])), 4),
        "mean_recall": round(float(np.mean([r["recall"] for r in non_blank])), 4),
        "mean_f1": round(float(np.mean([r["f1"] for r in non_blank])), 4),
        "mean_viability_cell_acc": round(float(np.mean([r["viability_cell_acc"] for r in non_blank])), 4),
        "mean_viability_mae_pp": round(float(np.mean([r["viability_mae_pp"] for r in non_blank])), 2),
        "mean_clump_recall": round(float(np.mean([r["clump_recall"] for r in non_blank])), 4),
        "mean_scale_err_pct": round(float(np.mean([r["scale_err_pct"] for r in rows])), 2),
        "mean_time_ms": round(float(np.mean([r["time_ms"] for r in rows])), 1),
        "scenarios": rows,
    }

    print("-" * 120)
    print(
        f"OVERALL (7 populated + 1 blank): Blank FP={summary['blank_fp']} | "
        f"Prec={summary['mean_precision']*100:.1f}% | Rec={summary['mean_recall']*100:.1f}% | "
        f"F1={summary['mean_f1']*100:.1f}% | Matched-cell ViabAcc={summary['mean_viability_cell_acc']*100:.1f}% | "
        f"Slide-level Viab MAE={summary['mean_viability_mae_pp']:.1f} pp | ClumpRec={summary['mean_clump_recall']*100:.1f}% | "
        f"ScaleErr={summary['mean_scale_err_pct']:.1f}% | AvgTime={summary['mean_time_ms']:.0f}ms"
    )
    return summary, visual_items


def run_benchmark(output_dir: Path, workers: Optional[int] = None) -> Dict:
    output_dir.mkdir(parents=True, exist_ok=True)
    summary, visual_items = evaluate(build_benchmark_suite(), workers=workers)

    with open(output_dir / "benchmark_results.json", "w") as f:
        json.dump(summary, f, indent=2)

    _save_visual_plate(visual_items, output_dir / "benchmark_plate.png")
    _save_metrics_chart(summary["scenarios"], output_dir / "benchmark_metrics.png")
    return summary


# --------------------------------------------------------------------------- regression gate

def make_baseline(summary: Dict) -> Dict[str, Any]:
    digest = hashlib.sha256()
    for f in sorted(Path(cytocount.__file__).parent.glob("*.py")):
        digest.update(f.name.encode() + f.read_bytes())
    return {
        "schema_version": 1,
        "description": "Scores of the 8 synthetic scenarios that run_benchmark.py --check compares against. "
                       "Written by run_benchmark.py --write-baseline; do not edit by hand.",
        "engine_version": cytocount.__version__,
        "engine_sha256": digest.hexdigest(),
        "scenarios": {r["name"]: {key: r[source] for key, source in BASELINE_FIELDS.items()} for r in summary["scenarios"]},
    }


def load_baseline(path: Path) -> Dict[str, Dict[str, Any]]:
    """Scenarios of a baseline file. Raises ValueError if anything the gate needs is absent."""
    try:
        scenarios = json.loads(path.read_text(encoding="utf-8"))["scenarios"]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ValueError(f"cannot read baseline {path}: {type(exc).__name__}: {exc}") from None
    if not isinstance(scenarios, dict) or not scenarios:
        raise ValueError(f"baseline {path} has no scenarios")
    for name, entry in scenarios.items():
        absent = [k for k in BASELINE_FIELDS if not isinstance(entry, dict) or k not in entry]
        if absent:
            raise ValueError(f"baseline {path}: {name} lacks {', '.join(absent)}")
    return scenarios


def gate_failures(summary: Dict, baseline: Dict[str, Dict[str, Any]]) -> List[str]:
    """One line per broken limit; empty if the run is acceptable.

    Every test is written as "not (good)", so that a NaN fails it.
    """
    current = {r["name"]: r for r in summary["scenarios"]}
    failures = [f"{name}: in the baseline but not in this run" for name in baseline if name not in current]
    failures += [f"{name}: not in the baseline, so nothing would check it" for name in current if name not in baseline]

    for name, base in baseline.items():
        row = current.get(name)
        if row is None:
            continue

        def fail(metric: str, value: str, expected: str, limit: str) -> None:
            failures.append(f"{name}: {metric} {value}, baseline {expected} ({limit})")

        if row["gt_count"] != base["gt_count"]:
            fail("true cell count", str(row["gt_count"]), str(base["gt_count"]), "the scenario itself changed")
        count, base_count = row["pred_count"], base["count"]
        if row["gt_count"] == 0 and count > 0:
            fail("blank false positives", str(count), str(base_count), "a blank slide must have 0 cells")
        if not row["f1"] >= base["f1"] - MAX_F1_DROP - _EPS:
            fail("F1", f"{100 * row['f1']:.1f}%", f"{100 * base['f1']:.1f}%", f"may drop {100 * MAX_F1_DROP:.1f} pp")
        allowed = max(MAX_COUNT_CHANGE_REL * base_count, MAX_COUNT_CHANGE_CELLS)
        if not abs(count - base_count) <= allowed + _EPS:
            fail("count", str(count), str(base_count), f"may change by {allowed:.1f} cells")
        if not row["viability_cell_acc"] >= base["viability_cell_acc"] - MAX_VIAB_ACC_DROP - _EPS:
            fail("live/dead accuracy", f"{100 * row['viability_cell_acc']:.1f}%", f"{100 * base['viability_cell_acc']:.1f}%",
                 f"may drop {100 * MAX_VIAB_ACC_DROP:.1f} pp")
        if not row["viability_mae_pp"] <= base["slide_viab_err"] + MAX_VIAB_ERR_RISE_PP + _EPS:
            fail("slide viability error", f"{row['viability_mae_pp']:.1f} pp", f"{base['slide_viab_err']:.1f} pp",
                 f"may rise {MAX_VIAB_ERR_RISE_PP:.1f} pp")
        if not row["scale_err_pct"] <= base["scale_err_pct"] + MAX_SCALE_ERR_RISE_PCT + _EPS:
            fail("scale error", f"{row['scale_err_pct']:.2f}%", f"{base['scale_err_pct']:.2f}%",
                 f"may rise {MAX_SCALE_ERR_RISE_PCT:.1f} percentage points")
    return failures


def check_benchmark(summary: Dict, baseline: Dict[str, Dict[str, Any]]) -> int:
    """Print the verdict and return the exit code: 0 if every scenario is within its limits, else 1."""
    failures = gate_failures(summary, baseline)
    if not failures:
        print(f"\nBENCHMARK GATE: PASS ({len(baseline)} scenarios within limits)")
        return 0
    print(f"\nBENCHMARK GATE: FAIL ({len(failures)} problem(s))", file=sys.stderr)
    for line in failures:
        print(f"  - {line}", file=sys.stderr)
    print("If the change is intended and reviewed, record it with --write-baseline.", file=sys.stderr)
    return 1


def _save_visual_plate(items, out_path: Path) -> None:
    fig, axes = plt.subplots(2, 4, figsize=(18, 9.5), dpi=180)
    fig.patch.set_facecolor("#0B0F17")
    for ax, (sc, res, prec, rec, f1, viab_acc, viab_mae) in zip(axes.flat, items):
        ax.imshow(sc.image)
        # Draw GT subtle white dots
        for g in sc.ground_truth:
            ax.plot(g.x, g.y, marker=".", markersize=2.5, color="#FFFFFF", alpha=0.65)
        # Draw predictions: Emerald = Live, Rose = Dead
        for c in res.cells:
            color = "#10B981" if c.is_live else "#F43F5E"
            circ = plt.Circle((c.x, c.y), max(4.5, c.radius_px), fill=False, edgecolor=color, linewidth=1.35)
            ax.add_patch(circ)
        viab = f"Viab acc {viab_acc*100:.0f}%, slide err {viab_mae:.1f} pp" if sc.ground_truth else "Viab n/a"
        ax.set_title(
            f"{sc.name}\nF1 {f1*100:.1f}% (P {prec*100:.0f}% / R {rec*100:.0f}%) • {viab} • {res.timings_ms['total']:.0f}ms",
            color="#E2E8F0",
            fontsize=8,
            pad=6,
        )
        ax.set_xticks([])
        ax.set_yticks([])
        for spine in ax.spines.values():
            spine.set_edgecolor("#1E293B")
    fig.suptitle(
        "CytoCount 2.7: Visual Benchmark Plate (Green = Live, Red = Dead, White Dot = Ground Truth)",
        color="#F8FAFC",
        fontsize=13,
        fontweight="bold",
        y=0.98,
    )
    plt.tight_layout(rect=[0, 0.01, 1, 0.94], h_pad=3.5, w_pad=0.8)
    fig.savefig(out_path, facecolor=fig.get_facecolor(), dpi=180)
    plt.close(fig)


def _save_metrics_chart(rows: List[Dict], out_path: Path) -> None:
    pop = [r for r in rows if r["gt_count"] > 0]
    names = [r["name"].split("_", 1)[1].replace("_", "\n") for r in pop]
    x = np.arange(len(names))
    w = 0.24

    fig, ax = plt.subplots(figsize=(12, 5), dpi=180)
    fig.patch.set_facecolor("#0B0F17")
    ax.set_facecolor("#111827")

    ax.bar(x - w, [r["precision"] * 100 for r in pop], w, label="Precision (%)", color="#38BDF8")
    ax.bar(x, [r["recall"] * 100 for r in pop], w, label="Recall (%)", color="#10B981")
    ax.bar(x + w, [r["viability_cell_acc"] * 100 for r in pop], w, label="Viability Acc, matched cells (%)", color="#A78BFA")
    for i, r in enumerate(pop):
        ax.text(i, 102, f"viability error\n{r['viability_mae_pp']:.1f} pp", color="#CBD5E1", fontsize=7.5, ha="center", va="bottom")

    ax.axhline(90, color="#94A3B8", linestyle="--", linewidth=0.9, alpha=0.6)
    ax.set_ylim(0, 114)
    ax.set_ylabel("Score (%)", color="#E2E8F0")
    ax.set_title("CytoCount 2.7: Benchmark Accuracy Across Microscopy Conditions", color="#F8FAFC", fontweight="bold", pad=12)
    ax.set_xticks(x)
    ax.set_xticklabels(names, color="#CBD5E1", fontsize=8.5)
    ax.tick_params(axis="y", colors="#CBD5E1")
    ax.legend(facecolor="#1E293B", edgecolor="#334155", labelcolor="#F8FAFC", loc="lower right")
    ax.grid(axis="y", color="#1E293B", linestyle=":", alpha=0.8)
    for spine in ax.spines.values():
        spine.set_edgecolor("#334155")

    plt.tight_layout()
    fig.savefig(out_path, facecolor=fig.get_facecolor(), dpi=180)
    plt.close(fig)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--workers", type=int, default=None, help="parallel worker processes (default: CPU count, 1 for serial)")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", type=Path, metavar="BASELINE", help="exit with 1 if any scenario is worse than this file allows")
    mode.add_argument("--write-baseline", type=Path, metavar="BASELINE", help="record this run as the new baseline")
    args = parser.parse_args(argv)
    baseline = None
    if args.check:
        try:
            baseline = load_baseline(args.check)  # before the slow part
        except ValueError as exc:
            print(f"BENCHMARK GATE: FAIL\n  - {exc}", file=sys.stderr)
            return 1
    summary = run_benchmark(args.output_dir, workers=args.workers)
    if args.write_baseline:
        args.write_baseline.write_text(json.dumps(make_baseline(summary), indent=2) + "\n", encoding="utf-8")
        print(f"Wrote {args.write_baseline}")
    return check_benchmark(summary, baseline) if baseline is not None else 0


if __name__ == "__main__":
    sys.exit(main())

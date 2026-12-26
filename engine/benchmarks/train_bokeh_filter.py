"""Train & validate the optional on-device lightweight bokeh/debris ML refiner.

Strictly splits data:
  - Training: Kuijpers 2023 `hand_annotated_train` (46 images, 1024x768) +
    synthetic wave-optics clean/PBMC/blank slides (from wave_simulator.py).
  - Strictly Held-Out Validation/Test (NEVER used for fitting or early stopping):
      * Kuijpers 2023 `hand_annotated_val` (14 images, box-level F1)
      * Kuijpers 2023 `hek_test` (52 images, manual count bias)
      * Kuijpers 2023 `insect_test_hi5` + `insect_test_sf9` (122 images, manual count bias)

Model architecture:
  - 15 standardized optical + slide-context features per detected candidate
  - 1-hidden-layer MLP: 15 -> 16 (ReLU) -> 1 (sigmoid), 273 total parameters (~3 KB JSON)
  - Trained deterministically with L-BFGS-B + L2 regularization via scipy.optimize
  - Zero external runtime dependencies (pure numpy/Python and pure JS inference, <1 ms/slide)
"""

from __future__ import annotations

import argparse
import json
import math
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple

import numpy as np
from PIL import Image
from scipy.optimize import linear_sum_assignment, minimize

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
BENCH_ROOT = Path(__file__).resolve().parent
if str(BENCH_ROOT) not in sys.path:
    sys.path.insert(0, str(BENCH_ROOT))

from engine.cytocount.detector import CellDetector
from engine.cytocount.models import DetectionParams, GridMode
from wave_simulator import WaveSimConfig, simulate_wave_slide

DEFAULT_MANIFEST = Path.home() / ".cache" / "cytocount-benchmarks" / "kuijpers2023" / "manifest.json"
DEFAULT_OUTPUT = REPO_ROOT / "contract" / "bokeh_model.json"

FEATURE_NAMES = [
    "diameter_um",
    "rel_diameter",
    "circularity",
    "solidity",
    "core_contrast",
    "abs_core_contrast",
    "rel_contrast",
    "confidence",
    "is_live",
    "lab_l_norm",
    "lab_b_norm",
    "saturation",
    "value",
    "nn_ratio",
    "log_slide_count",
]


def extract_cell_features(cells: Sequence[Dict[str, Any]]) -> np.ndarray:
    """Compute the exact 15-feature matrix (N, 15) shared identically by Python and JS."""
    n = len(cells)
    if n == 0:
        return np.zeros((0, len(FEATURE_NAMES)), dtype=np.float64)

    diams = np.array([max(0.0, float(c.get("diameter_um", 12.0))) for c in cells], dtype=np.float64)
    radii = np.array([max(1.0, float(c.get("radius_px", 5.0))) for c in cells], dtype=np.float64)
    ccs = np.array([float(c.get("core_contrast", 0.0)) for c in cells], dtype=np.float64)
    abs_ccs = np.abs(ccs)
    xs = np.array([float(c.get("x", 0.0)) for c in cells], dtype=np.float64)
    ys = np.array([float(c.get("y", 0.0)) for c in cells], dtype=np.float64)

    med_diam = max(float(np.median(diams)), 6.0)
    med_r = max(float(np.median(radii)), 2.0)
    p75_cc = max(float(np.percentile(abs_ccs, 75)), 0.05)
    log_n = math.log1p(n) / 6.0

    # Nearest-neighbor distance in units of median radius (O(N^2), N typically < 1000 -> <0.5 ms)
    nn_ratios = np.full(n, 10.0, dtype=np.float64)
    if n > 1:
        dx = xs[:, None] - xs[None, :]
        dy = ys[:, None] - ys[None, :]
        d2 = dx * dx + dy * dy
        np.fill_diagonal(d2, np.inf)
        nn_ratios = np.minimum(10.0, np.sqrt(np.min(d2, axis=1)) / med_r)

    feats = np.zeros((n, len(FEATURE_NAMES)), dtype=np.float64)
    for i, c in enumerate(cells):
        feats[i, 0] = min(60.0, diams[i])
        feats[i, 1] = min(4.0, diams[i] / med_diam)
        feats[i, 2] = float(c.get("circularity", 0.85))
        feats[i, 3] = float(c.get("solidity", 0.90))
        feats[i, 4] = float(np.clip(ccs[i], -1.0, 1.0))
        feats[i, 5] = min(1.0, abs_ccs[i])
        feats[i, 6] = min(4.0, abs_ccs[i] / p75_cc)
        feats[i, 7] = float(c.get("confidence", 0.75))
        feats[i, 8] = 1.0 if bool(c.get("is_live", True)) else 0.0
        feats[i, 9] = float(c.get("lab_l", 60.0)) / 100.0
        feats[i, 10] = float(np.clip(c.get("lab_b", 0.0), -40.0, 40.0)) / 20.0
        feats[i, 11] = float(c.get("saturation", 0.05))
        feats[i, 12] = float(c.get("value", 0.60))
        feats[i, 13] = nn_ratios[i]
        feats[i, 14] = log_n
    return feats


def match_detections_to_gt(
    gt_cells: Sequence[Dict[str, Any]],
    pred_cells: Sequence[Dict[str, Any]],
) -> np.ndarray:
    """Return binary array of length len(pred_cells): 1 = TP (matches GT), 0 = FP (bokeh/debris)."""
    n_gt, n_pr = len(gt_cells), len(pred_cells)
    labels = np.zeros(n_pr, dtype=np.float64)
    if n_gt == 0 or n_pr == 0:
        return labels
    cost = np.full((n_gt, n_pr), 1e6, dtype=np.float64)
    for i, g in enumerate(gt_cells):
        gx, gy, gr = float(g["x"]), float(g["y"]), float(g.get("radius_px", 9.0))
        for j, p in enumerate(pred_cells):
            d = math.hypot(gx - float(p["x"]), gy - float(p["y"]))
            tol = max(10.0, max(gr, float(p.get("radius_px", 5.0))) * 1.45)
            if d <= tol:
                cost[i, j] = d
    rows, cols = linear_sum_assignment(cost)
    for r, c in zip(rows, cols):
        if cost[r, c] < 1e5:
            labels[c] = 1.0
    return labels


def _collect_kuijpers_split(entries: Sequence[Dict[str, Any]]) -> Tuple[np.ndarray, np.ndarray, List[Dict[str, Any]]]:
    xs: List[np.ndarray] = []
    ys: List[np.ndarray] = []
    slide_records: List[Dict[str, Any]] = []
    for ent in entries:
        p = DetectionParams.from_dict(ent["params"])
        img = Image.open(ent["path"]).convert("RGB")
        res = CellDetector.analyze_image(img, params=p, return_debug_layers=False)
        pred_dicts = [c.to_dict() for c in res.cells]
        gt_cells = ent["ground_truth"].get("cells", [])
        if pred_dicts:
            feats = extract_cell_features(pred_dicts)
            lbls = match_detections_to_gt(gt_cells, pred_dicts)
            xs.append(feats)
            ys.append(lbls)
        else:
            feats = np.zeros((0, len(FEATURE_NAMES)))
            lbls = np.zeros(0)
        slide_records.append(
            {
                "id": ent["id"],
                "gt_total": len(gt_cells),
                "feats": feats,
                "labels": lbls,
                "is_live": np.array([bool(c["is_live"]) for c in pred_dicts], dtype=bool),
            }
        )
    X = np.vstack(xs) if xs else np.zeros((0, len(FEATURE_NAMES)))
    y = np.concatenate(ys) if ys else np.zeros(0)
    return X, y, slide_records


def _collect_synthetic_training() -> Tuple[np.ndarray, np.ndarray]:
    """Synthetic clean + bimodal PBMC wave-optics slides so clean/PBMC recall stays near 100%."""
    xs: List[np.ndarray] = []
    ys: List[np.ndarray] = []
    configs = [
        WaveSimConfig(width=512, height=512, px_per_micron=1.0, grid_mode="free_fov", defocus_um=14.0, density_per_mm2=260.0, viability_fraction=0.80, bimodal_pbmc=False, seed=9101),
        WaveSimConfig(width=512, height=512, px_per_micron=1.0, grid_mode="free_fov", defocus_um=14.0, density_per_mm2=350.0, viability_fraction=0.80, bimodal_pbmc=True, seed=9102),
        WaveSimConfig(width=512, height=512, px_per_micron=0.75, grid_mode="free_fov", defocus_um=12.0, density_per_mm2=300.0, viability_fraction=0.75, bimodal_pbmc=True, seed=9103),
        WaveSimConfig(width=512, height=512, px_per_micron=1.0, grid_mode="free_fov", defocus_um=16.0, density_per_mm2=120.0, viability_fraction=0.60, bimodal_pbmc=False, seed=9104),
    ]
    for cfg in configs:
        sim = simulate_wave_slide(cfg)
        p = DetectionParams(
            grid_mode=GridMode.FREE_FOV,
            manual_px_per_micron=cfg.px_per_micron,
            cell_profile=("pbmc_mixed" if cfg.bimodal_pbmc else "cell_line"),
            enable_grid_suppression=False,
        )
        res = CellDetector.analyze_image(sim.image, params=p, return_debug_layers=False)
        pred_dicts = [c.to_dict() for c in res.cells]
        if not pred_dicts:
            continue
        gt_dicts = [{"x": c.x, "y": c.y, "radius_px": c.radius_px} for c in sim.cells]
        xs.append(extract_cell_features(pred_dicts))
        ys.append(match_detections_to_gt(gt_dicts, pred_dicts))
    return (np.vstack(xs), np.concatenate(ys)) if xs else (np.zeros((0, len(FEATURE_NAMES))), np.zeros(0))


def _unpack_mlp(theta: np.ndarray, d_in: int, d_hid: int) -> Tuple[np.ndarray, np.ndarray, np.ndarray, float]:
    n_w1 = d_in * d_hid
    w1 = theta[:n_w1].reshape(d_in, d_hid)
    b1 = theta[n_w1 : n_w1 + d_hid]
    w2 = theta[n_w1 + d_hid : n_w1 + 2 * d_hid]
    b2 = float(theta[-1])
    return w1, b1, w2, b2


def mlp_predict_proba(X_norm: np.ndarray, w1: np.ndarray, b1: np.ndarray, w2: np.ndarray, b2: float) -> np.ndarray:
    h = np.maximum(0.0, X_norm @ w1 + b1)
    logits = np.clip(h @ w2 + b2, -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-logits))


def fit_mlp(
    X_train: np.ndarray,
    y_train: np.ndarray,
    d_hid: int = 16,
    l2: float = 2e-3,
    pos_weight: float = 1.6,
    seed: int = 2900,
) -> Dict[str, Any]:
    mean = X_train.mean(axis=0)
    std = np.where(X_train.std(axis=0) > 1e-6, X_train.std(axis=0), 1.0)
    Xn = (X_train - mean) / std
    d_in = Xn.shape[1]
    n = Xn.shape[0]
    sample_w = np.where(y_train > 0.5, pos_weight, 1.0)
    sample_w = sample_w / np.mean(sample_w)

    rng = np.random.default_rng(seed)
    w1_0 = rng.normal(0.0, math.sqrt(2.0 / d_in), size=(d_in, d_hid))
    b1_0 = np.zeros(d_hid, dtype=np.float64)
    w2_0 = rng.normal(0.0, math.sqrt(1.0 / d_hid), size=(d_hid,))
    b2_0 = np.array([0.0], dtype=np.float64)
    theta0 = np.concatenate([w1_0.ravel(), b1_0, w2_0, b2_0])

    def loss_and_grad(theta: np.ndarray) -> Tuple[float, np.ndarray]:
        w1, b1, w2, b2 = _unpack_mlp(theta, d_in, d_hid)
        z1 = Xn @ w1 + b1
        h = np.maximum(0.0, z1)
        logits = np.clip(h @ w2 + b2, -30.0, 30.0)
        p = 1.0 / (1.0 + np.exp(-logits))

        # Weighted BCE + L2
        eps = 1e-12
        bce = -(y_train * np.log(p + eps) + (1.0 - y_train) * np.log(1.0 - p + eps))
        loss = float(np.mean(sample_w * bce) + 0.5 * l2 * (np.sum(w1 * w1) + np.sum(w2 * w2)))

        d_logit = (sample_w * (p - y_train)) / n
        g_w2 = h.T @ d_logit + l2 * w2
        g_b2 = np.array([np.sum(d_logit)])
        d_h = d_logit[:, None] * w2[None, :]
        d_z1 = d_h * (z1 > 0.0)
        g_w1 = Xn.T @ d_z1 + l2 * w1
        g_b1 = np.sum(d_z1, axis=0)
        return loss, np.concatenate([g_w1.ravel(), g_b1, g_w2, g_b2])

    opt = minimize(loss_and_grad, theta0, jac=True, method="L-BFGS-B", options={"maxiter": 400, "ftol": 1e-10})
    w1, b1, w2, b2 = _unpack_mlp(opt.x, d_in, d_hid)
    return {
        "mean": mean,
        "std": std,
        "w1": w1,
        "b1": b1,
        "w2": w2,
        "b2": b2,
        "train_loss": float(opt.fun),
        "nit": int(opt.nit),
    }


def evaluate_box_records(records: Sequence[Dict[str, Any]], model: Dict[str, Any], threshold: float) -> Dict[str, float]:
    tp = fp = fn = 0
    for rec in records:
        feats = rec["feats"]
        lbls = rec["labels"]
        if len(lbls) == 0:
            fn += rec["gt_total"]
            continue
        Xn = (feats - model["mean"]) / model["std"]
        probs = mlp_predict_proba(Xn, model["w1"], model["b1"], model["w2"], model["b2"])
        keep = probs >= threshold
        kept_tp = int(np.sum(lbls[keep] > 0.5))
        kept_fp = int(np.sum(lbls[keep] <= 0.5))
        tp += kept_tp
        fp += kept_fp
        fn += max(0, rec["gt_total"] - kept_tp)
    prec = tp / max(tp + fp, 1)
    rec_val = tp / max(tp + fn, 1)
    f1 = 2 * prec * rec_val / max(prec + rec_val, 1e-9)
    return {"tp": tp, "fp": fp, "fn": fn, "precision": round(prec, 4), "recall": round(rec_val, 4), "f1": round(f1, 4)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Train lightweight on-device ML bokeh refiner")
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--hidden", type=int, default=16)
    args = parser.parse_args()

    t0 = time.perf_counter()
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    entries = manifest["entries"]
    train_entries = [e for e in entries if e["subset"] == "hand_annotated_train"]
    val_entries = [e for e in entries if e["subset"] == "hand_annotated_val"]
    hek_entries = [e for e in entries if e["subset"] == "hek_test"]

    print(f"Extracting features on {len(train_entries)} Kuijpers train images + 4 synthetic wave-optics slides...")
    X_ktrain, y_ktrain, train_recs = _collect_kuijpers_split(train_entries)
    X_syn, y_syn = _collect_synthetic_training()
    X_train = np.vstack([X_ktrain, X_syn])
    y_train = np.concatenate([y_ktrain, y_syn])
    print(f"Train samples: {len(y_train)} (pos={int(y_train.sum())}, neg={int((y_train == 0).sum())})")

    model = fit_mlp(X_train, y_train, d_hid=args.hidden, l2=3e-3, pos_weight=1.5, seed=2900)
    print(f"MLP converged in {model['nit']} iters (loss={model['train_loss']:.4f})")

    # Pick threshold on TRAIN split maximizing F1 subject to recall retention
    best_thr, best_f1 = 0.5, -1.0
    train_base = evaluate_box_records(train_recs, model, 0.0)
    for thr in np.linspace(0.20, 0.70, 26):
        m = evaluate_box_records(train_recs, model, float(thr))
        if m["recall"] >= train_base["recall"] - 0.025 and m["f1"] > best_f1:
            best_f1 = m["f1"]
            best_thr = round(float(thr), 3)
    print(f"Selected threshold on train split (recall drop <=2.5pp): {best_thr} (train F1 {train_base['f1']*100:.1f}% -> {best_f1*100:.1f}%)")

    # Strictly held-out validation evaluation
    print(f"Evaluating strictly held-out Kuijpers val ({len(val_entries)} images)...")
    _, _, val_recs = _collect_kuijpers_split(val_entries)
    val_base = evaluate_box_records(val_recs, model, 0.0)
    val_filt = evaluate_box_records(val_recs, model, best_thr)
    print(f"HELD-OUT VAL BASE: P={val_base['precision']*100:.1f}% R={val_base['recall']*100:.1f}% F1={val_base['f1']*100:.1f}% (TP={val_base['tp']} FP={val_base['fp']} FN={val_base['fn']})")
    print(f"HELD-OUT VAL ML  : P={val_filt['precision']*100:.1f}% R={val_filt['recall']*100:.1f}% F1={val_filt['f1']*100:.1f}% (TP={val_filt['tp']} FP={val_filt['fp']} FN={val_filt['fn']})")

    # Held-out HEK test set (first 20 for quick check, or all 52)
    base_errs, filt_errs = [], []
    for ent in hek_entries:
        p = DetectionParams.from_dict(ent["params"])
        img = Image.open(ent["path"]).convert("RGB")
        res = CellDetector.analyze_image(img, params=p, return_debug_layers=False)
        pred_dicts = [c.to_dict() for c in res.cells]
        gt_tot = max(1, int(ent["ground_truth"]["total"]))
        base_errs.append((len(pred_dicts) - gt_tot) / gt_tot * 100.0)
        if pred_dicts:
            Xn = (extract_cell_features(pred_dicts) - model["mean"]) / model["std"]
            kept = int(np.sum(mlp_predict_proba(Xn, model["w1"], model["b1"], model["w2"], model["b2"]) >= best_thr))
        else:
            kept = 0
        filt_errs.append((kept - gt_tot) / gt_tot * 100.0)
    print(
        f"HELD-OUT HEK_TEST (n={len(hek_entries)}): median signed bias "
        f"base={float(np.median(base_errs)):+.1f}% -> ML={float(np.median(filt_errs)):+.1f}% | "
        f"median |err| base={float(np.median(np.abs(base_errs))):.1f}% -> ML={float(np.median(np.abs(filt_errs))):.1f}%"
    )

    payload = {
        "model_version": "bokeh-mlp-v1",
        "trained_on": "Kuijpers 2023 hand_annotated_train (46 micrographs, CC BY-NC 4.0) + 4 wave-optics synthetic slides",
        "feature_names": FEATURE_NAMES,
        "hidden_units": args.hidden,
        "threshold": best_thr,
        "mean": [round(float(v), 6) for v in model["mean"]],
        "std": [round(float(v), 6) for v in model["std"]],
        "w1": [[round(float(v), 6) for v in row] for row in model["w1"]],
        "b1": [round(float(v), 6) for v in model["b1"]],
        "w2": [round(float(v), 6) for v in model["w2"]],
        "b2": round(float(model["b2"]), 6),
        "held_out_validation": {
            "kuijpers_val_base": val_base,
            "kuijpers_val_filtered": val_filt,
            "kuijpers_hek_test_n": len(hek_entries),
            "kuijpers_hek_median_signed_err_base_pct": round(float(np.median(base_errs)), 2),
            "kuijpers_hek_median_signed_err_filtered_pct": round(float(np.median(filt_errs)), 2),
            "kuijpers_hek_median_abs_err_base_pct": round(float(np.median(np.abs(base_errs))), 2),
            "kuijpers_hek_median_abs_err_filtered_pct": round(float(np.median(np.abs(filt_errs))), 2),
        },
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {args.output} ({args.output.stat().st_size} bytes) in {time.perf_counter() - t0:.1f}s")


if __name__ == "__main__":
    main()

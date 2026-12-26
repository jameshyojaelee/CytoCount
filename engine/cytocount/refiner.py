"""Optional on-device lightweight ML bokeh/debris refiner (15 -> 16 ReLU -> 1 sigmoid MLP).

Trained strictly on Kuijpers 2023 `hand_annotated_train` (46 micrographs, CC BY-NC 4.0) +
4 synthetic wave-optics slides; validated on strictly held-out `hand_annotated_val` and `hek_test`.
Disabled by default (`enable_bokeh_filter=False`) so baseline classical CV stays bit-identical.
Zero external runtime dependencies (pure numpy, <1 ms per slide).
"""

from __future__ import annotations

import json
import math
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .models import DetectedCell

_LOCAL_MODEL_PATH = Path(__file__).resolve().parent / "bokeh_model.json"
_CONTRACT_MODEL_PATH = Path(__file__).resolve().parents[2] / "contract" / "bokeh_model.json"


@lru_cache(maxsize=1)
def load_bokeh_model() -> Dict[str, Any]:
    path = _LOCAL_MODEL_PATH if _LOCAL_MODEL_PATH.exists() else _CONTRACT_MODEL_PATH
    raw = json.loads(path.read_text(encoding="utf-8"))
    return {
        "model_version": str(raw["model_version"]),
        "threshold": float(raw["threshold"]),
        "mean": np.asarray(raw["mean"], dtype=np.float64),
        "std": np.asarray(raw["std"], dtype=np.float64),
        "w1": np.asarray(raw["w1"], dtype=np.float64),
        "b1": np.asarray(raw["b1"], dtype=np.float64),
        "w2": np.asarray(raw["w2"], dtype=np.float64),
        "b2": float(raw["b2"]),
    }


def _extract_features(cells: Sequence[DetectedCell]) -> np.ndarray:
    n = len(cells)
    if n == 0:
        return np.zeros((0, 15), dtype=np.float64)

    diams = np.array([max(0.0, float(c.diameter_um)) for c in cells], dtype=np.float64)
    radii = np.array([max(1.0, float(c.radius_px)) for c in cells], dtype=np.float64)
    ccs = np.array([float(c.core_contrast) for c in cells], dtype=np.float64)
    abs_ccs = np.abs(ccs)
    xs = np.array([float(c.x) for c in cells], dtype=np.float64)
    ys = np.array([float(c.y) for c in cells], dtype=np.float64)

    med_diam = max(float(np.median(diams)), 6.0)
    med_r = max(float(np.median(radii)), 2.0)
    p75_cc = max(float(np.percentile(abs_ccs, 75)), 0.05)
    log_n = math.log1p(n) / 6.0

    nn_ratios = np.full(n, 10.0, dtype=np.float64)
    if n > 1:
        dx = xs[:, None] - xs[None, :]
        dy = ys[:, None] - ys[None, :]
        d2 = dx * dx + dy * dy
        np.fill_diagonal(d2, np.inf)
        nn_ratios = np.minimum(10.0, np.sqrt(np.min(d2, axis=1)) / med_r)

    feats = np.zeros((n, 15), dtype=np.float64)
    for i, c in enumerate(cells):
        feats[i, 0] = min(60.0, diams[i])
        feats[i, 1] = min(4.0, diams[i] / med_diam)
        feats[i, 2] = float(c.circularity)
        feats[i, 3] = float(c.solidity)
        feats[i, 4] = float(np.clip(ccs[i], -1.0, 1.0))
        feats[i, 5] = min(1.0, abs_ccs[i])
        feats[i, 6] = min(4.0, abs_ccs[i] / p75_cc)
        feats[i, 7] = float(c.confidence)
        feats[i, 8] = 1.0 if c.is_live else 0.0
        feats[i, 9] = float(c.lab_l) / 100.0
        feats[i, 10] = float(np.clip(c.lab_b, -40.0, 40.0)) / 20.0
        feats[i, 11] = float(c.saturation)
        feats[i, 12] = float(c.value)
        feats[i, 13] = nn_ratios[i]
        feats[i, 14] = log_n
    return feats


def score_bokeh_cells(cells: Sequence[DetectedCell], model: Optional[Dict[str, Any]] = None) -> np.ndarray:
    """Return probability in [0, 1] that each cell is a real cell (vs out-of-plane bokeh/debris)."""
    if not cells:
        return np.zeros(0, dtype=np.float64)
    m = model or load_bokeh_model()
    feats = _extract_features(cells)
    xn = (feats - m["mean"]) / m["std"]
    h = np.maximum(0.0, xn @ m["w1"] + m["b1"])
    logits = np.clip(h @ m["w2"] + m["b2"], -30.0, 30.0)
    return 1.0 / (1.0 + np.exp(-logits))


def filter_bokeh_cells(
    cells: Sequence[DetectedCell],
    threshold: Optional[float] = None,
) -> Tuple[List[DetectedCell], int]:
    """Filter detected cells with the on-device bokeh MLP. Returns (kept_cells, rejected_count)."""
    if not cells:
        return [], 0
    m = load_bokeh_model()
    thr = float(m["threshold"] if threshold is None else threshold)
    probs = score_bokeh_cells(cells, model=m)
    kept: List[DetectedCell] = []
    rejected = 0
    for cell, p in zip(cells, probs):
        if cell.is_manual or float(p) >= thr:
            kept.append(cell)
        else:
            rejected += 1
    return kept, rejected

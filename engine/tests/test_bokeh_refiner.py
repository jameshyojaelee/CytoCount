"""Unit tests and Python/JS parity check for the optional on-device ML bokeh refiner."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

from cytocount.models import DetectedCell
from cytocount.refiner import filter_bokeh_cells, load_bokeh_model, score_bokeh_cells

REPO_ROOT = Path(__file__).resolve().parents[2]


def _sample_cells():
    return [
        # Strong, sharp live cell
        DetectedCell(
            id=1, x=120.0, y=140.0, radius_px=8.0, diameter_um=14.0, area_px=201.0,
            circularity=0.92, solidity=0.96, is_live=True, confidence=0.95,
            saturation=0.06, value=0.82, lab_l=82.0, lab_b=0.5, core_contrast=0.32,
        ),
        # Strong Trypan Blue dead cell
        DetectedCell(
            id=2, x=210.0, y=190.0, radius_px=7.5, diameter_um=13.2, area_px=177.0,
            circularity=0.88, solidity=0.94, is_live=False, confidence=0.94,
            saturation=0.35, value=0.45, lab_l=46.0, lab_b=-14.0, core_contrast=-0.28,
        ),
        # Faint irregular bokeh speck
        DetectedCell(
            id=3, x=450.0, y=380.0, radius_px=3.0, diameter_um=5.5, area_px=28.0,
            circularity=0.30, solidity=0.72, is_live=True, confidence=0.55,
            saturation=0.04, value=0.65, lab_l=66.0, lab_b=0.1, core_contrast=0.04,
        ),
        # Manual user-added cell (must NEVER be dropped even if faint)
        DetectedCell(
            id=4, x=500.0, y=420.0, radius_px=3.0, diameter_um=5.5, area_px=28.0,
            circularity=0.30, solidity=0.72, is_live=True, confidence=0.55,
            saturation=0.04, value=0.65, lab_l=66.0, lab_b=0.1, core_contrast=0.04,
            is_manual=True,
        ),
    ]


def test_bokeh_model_loads_and_preserves_manual_cells():
    model = load_bokeh_model()
    assert model["model_version"] == "bokeh-mlp-v1"
    assert model["w1"].shape == (15, 16)
    assert model["w2"].shape == (16,)

    cells = _sample_cells()
    probs = score_bokeh_cells(cells)
    assert probs.shape == (4,)
    assert np.all((probs >= 0.0) & (probs <= 1.0))

    kept, rejected = filter_bokeh_cells(cells, threshold=0.999)
    assert any(c.is_manual for c in kept), "manual cells must never be dropped by ML filter"
    assert len(kept) + rejected == len(cells)


def test_bokeh_python_js_exact_parity():
    cells = _sample_cells()
    py_probs = score_bokeh_cells(cells)
    payload = json.dumps([c.to_dict() for c in cells])
    js_code = """
    import { scoreBokehCells } from './web/engine/bokeh-refiner.js';
    const cells = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(Array.from(scoreBokehCells(cells))));
    """
    out = subprocess.check_output(
        ["node", "--input-type=module", "-e", js_code, payload],
        cwd=str(REPO_ROOT),
        text=True,
    )
    js_probs = np.array(json.loads(out), dtype=np.float64)
    assert py_probs.shape == js_probs.shape
    max_diff = float(np.max(np.abs(py_probs - js_probs)))
    assert max_diff < 1e-10, f"Python vs JS bokeh MLP drift: {max_diff}"

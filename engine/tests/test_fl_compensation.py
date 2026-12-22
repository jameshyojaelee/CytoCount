"""Tests for control-anchored fluorescence gating and linear spillover compensation.

Verifies:
1. WT negative control gating locks false positives <= 1% on WT while maintaining > 98% recall.
2. 15% GFP->RFP bleed-through creates >= 40% fake Double+ before compensation and drops to < 1%
   after ``estimate_spillover_from_single_stain`` + ``apply_spillover_compensation``.
3. Reversibility: slider updates accumulate zero drift and toggling off restores ``fl_raw``
   bit-for-bit (both dict cells and ``FluorescenceCellResult`` domain objects).
4. Exact numerical parity (< 1e-10, well tighter than 1e-4) between Python
   ``engine/cytocount/fl_compensation.py`` and JS ``web/engine/fl-compensation.js``.
"""

from __future__ import annotations

import json
import math
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_DIR = REPO_ROOT / "engine"
if str(ENGINE_DIR) not in sys.path:
    sys.path.insert(0, str(ENGINE_DIR))

from cytocount.fl_compensation import (
    ControlCalibration,
    SpilloverMatrix,
    apply_spillover_compensation,
    build_spillover_matrix,
    calibrate_from_control,
    estimate_spillover_from_single_stain,
    linear_quantile,
    median_mad,
    restore_raw_intensities,
)
from cytocount.fluorescence import ChannelMeasurement, FluorescenceCellResult


def _double_bits(x: float) -> bytes:
    return struct.pack("!d", float(x))


def _make_fl_cell_result(cell_id: int, fl: dict[str, float], is_included: bool = True) -> FluorescenceCellResult:
    channels = {
        ch: ChannelMeasurement(
            raw_mean=val + 10.0,
            signal=val,
            peak_signal=val * 1.2,
            background=10.0,
            ring_background=10.0,
            snr=val / 1.5,
            local_snr=val / 1.5,
            is_positive=False,
        )
        for ch, val in fl.items()
    }
    return FluorescenceCellResult(
        cell_id=cell_id,
        x=float(cell_id * 10),
        y=float(cell_id * 10),
        radius_px=8.0,
        is_live=True,
        is_included=is_included,
        channels=channels,
        phenotype="negative",
    )


# ---- 1. Primitives & Control-Anchored Gating ----


def test_linear_quantile_and_median_mad_match_numpy():
    rng = np.random.default_rng(101)
    vals = rng.normal(2.5, 1.7, size=137)
    for q in (0.0, 0.05, 0.5, 0.95, 0.995, 1.0):
        assert linear_quantile(vals, q) == pytest.approx(float(np.quantile(vals, q, method="linear")), abs=1e-12)
    med, mad = median_mad(vals)
    expected_med = float(np.median(vals))
    expected_mad = 1.4826 * float(np.median(np.abs(vals - expected_med)))
    assert med == pytest.approx(expected_med, abs=1e-12)
    assert mad == pytest.approx(expected_mad, abs=1e-12)


def test_wt_control_gating_locks_fp_and_preserves_transduced_recall():
    rng = np.random.default_rng(20260401)

    wt_cells = [
        _make_fl_cell_result(
            i,
            {"GFP": float(rng.normal(0.5, 1.6)), "RFP": float(rng.normal(0.3, 1.4))},
            is_included=True,
        )
        for i in range(400)
    ]
    # Bright excluded debris must be ignored during calibration
    wt_cells.append(_make_fl_cell_result(9991, {"GFP": 240.0, "RFP": 220.0}, is_included=False))
    wt_cells.append(_make_fl_cell_result(9992, {"GFP": 195.0, "RFP": 185.0}, is_included=False))

    cal = calibrate_from_control(
        wt_cells,
        ["GFP", "RFP"],
        quantile=0.995,
        min_sigma_floor=3.0,
        noise_sigmas={"GFP": 1.5, "RFP": 1.3},
        control_name="HEK293T WT Unstained",
    )

    assert isinstance(cal, ControlCalibration)
    assert cal.n_cells == 400
    assert cal.quantile == 0.995
    assert cal.control_name == "HEK293T WT Unstained"
    assert cal.channels["GFP"].control_fp_percent <= 1.0
    assert cal.channels["RFP"].control_fp_percent <= 1.0
    assert cal.control_fp_percent <= 1.0

    # Transduced population: 300 true GFP+ and 300 true GFP-
    pos_signals = 55.0 * np.exp(0.35 * rng.normal(0.0, 1.0, size=300)) + rng.normal(0.5, 1.6, size=300)
    neg_signals = rng.normal(0.5, 1.6, size=300)

    recall = float(np.mean(pos_signals >= cal.thresholds["GFP"]))
    neg_fp = float(np.mean(neg_signals >= cal.thresholds["GFP"]))
    assert recall > 0.98
    assert neg_fp <= 0.02


def test_small_n_and_empty_controls_use_safe_sigma_floor():
    tiny = [{"id": i, "is_included": True, "fl": {"GFP": 0.0, "RFP": 0.0}} for i in range(3)]
    cal = calibrate_from_control(tiny, ["GFP", "RFP"], quantile=0.995, min_sigma_floor=3.0, noise_sigmas={"RFP": 1.2})
    assert cal.thresholds["GFP"] == pytest.approx(0.75, abs=1e-12)
    assert cal.thresholds["RFP"] == pytest.approx(3.6, abs=1e-12)
    assert cal.channels["GFP"].control_fp_percent == 0.0
    assert len(cal.warnings) >= 1

    cal_empty = calibrate_from_control([], ["GFP"], min_sigma_floor=3.0)
    assert cal_empty.n_cells == 0
    assert cal_empty.thresholds["GFP"] == pytest.approx(0.75, abs=1e-12)
    assert len(cal_empty.warnings) >= 1


# ---- 2. 15% GFP->RFP Bleed-Through Estimation & Compensation ----


def test_bleedthrough_15pct_fake_double_positive_drops_below_1pct():
    rng = np.random.default_rng(20260402)
    true_bleed = 0.15

    # WT control locks per-channel thresholds
    wt_cells = [
        {"id": i, "is_included": True, "fl": {"GFP": float(rng.normal(0.4, 1.5)), "RFP": float(rng.normal(0.2, 1.3))}}
        for i in range(400)
    ]
    cal = calibrate_from_control(wt_cells, ["GFP", "RFP"], quantile=0.995)
    assert cal.channels["GFP"].control_fp_percent <= 1.0
    assert cal.channels["RFP"].control_fp_percent <= 1.0

    # Single-stain GFP-only control: 200 bright GFP-only cells + 150 internal negatives
    single_stain = []
    for i in range(200):
        g_true = float(rng.uniform(30.0, 160.0))
        g_meas = g_true + float(rng.normal(0.4, 1.5))
        r_meas = true_bleed * g_true + float(rng.normal(0.2, 1.3))
        single_stain.append({"id": i, "is_included": True, "truth": "GFP_only", "fl": {"GFP": g_meas, "RFP": r_meas}})
    for i in range(200, 350):
        single_stain.append(
            {
                "id": i,
                "is_included": True,
                "truth": "neg",
                "fl": {"GFP": float(rng.normal(0.4, 1.5)), "RFP": float(rng.normal(0.2, 1.3))},
            }
        )

    gfp_only = [c for c in single_stain if c["truth"] == "GFP_only"]
    fake_double_before = 100.0 * np.mean(
        [c["fl"]["GFP"] >= cal.thresholds["GFP"] and c["fl"]["RFP"] >= cal.thresholds["RFP"] for c in gfp_only]
    )
    assert fake_double_before >= 40.0

    est = estimate_spillover_from_single_stain(single_stain, "GFP", ["RFP"], cal.thresholds["GFP"])
    assert est.coeffs["GFP->RFP"] == pytest.approx(true_bleed, abs=0.015)
    assert 198 <= est.n_positive <= 203
    assert est.n_positive + est.n_negative == 350

    sm = build_spillover_matrix(["GFP", "RFP"], est.coeffs)
    assert isinstance(sm, SpilloverMatrix)
    apply_spillover_compensation(single_stain, ["GFP", "RFP"], sm)

    fake_double_after = 100.0 * np.mean(
        [c["fl"]["GFP"] >= cal.thresholds["GFP"] and c["fl"]["RFP"] >= cal.thresholds["RFP"] for c in gfp_only]
    )
    gfp_recall_after = 100.0 * np.mean([c["fl"]["GFP"] >= cal.thresholds["GFP"] for c in gfp_only])
    assert fake_double_after < 1.0
    assert gfp_recall_after > 98.0

    # Mixed sample with true Double+ cells retains > 98% recall
    mixed = []
    for i in range(150):
        g_true = float(rng.uniform(50.0, 140.0))
        r_true = float(rng.uniform(45.0, 130.0))
        mixed.append(
            {
                "id": i,
                "is_included": True,
                "fl": {
                    "GFP": g_true + float(rng.normal(0.4, 1.5)),
                    "RFP": r_true + true_bleed * g_true + float(rng.normal(0.2, 1.3)),
                },
            }
        )
    apply_spillover_compensation(mixed, ["GFP", "RFP"], sm)
    true_double_recall = 100.0 * np.mean(
        [c["fl"]["GFP"] >= cal.thresholds["GFP"] and c["fl"]["RFP"] >= cal.thresholds["RFP"] for c in mixed]
    )
    assert true_double_recall > 98.0


# ---- 3. Matrix Validation, Conditioning & Reversibility ----


def test_spillover_matrix_3x3_validation_and_conditioning():
    sm = build_spillover_matrix(
        ["GFP", "RFP", "CFP"],
        {"GFP->RFP": 0.14, "GFP->CFP": 0.06, "CFP->GFP": 0.18, "RFP->GFP": 0.03, "CFP->RFP": 0.02, "RFP->CFP": 0.01},
    )
    prod = np.asarray(sm.matrix) @ np.asarray(sm.inverse)
    assert np.allclose(prod, np.eye(3), atol=1e-12)
    assert not sm.is_identity
    assert sm.warnings == []

    with pytest.raises(ValueError, match="singular"):
        build_spillover_matrix(["GFP", "RFP"], {"GFP->RFP": 1.0, "RFP->GFP": 1.0})

    ill = build_spillover_matrix(["GFP", "RFP"], {"GFP->RFP": 0.9, "RFP->GFP": 0.9})
    assert ill.condition_number > 10.0
    assert any("condition number" in w.lower() for w in ill.warnings)


def test_reversibility_bit_for_bit_dict_and_cell_results():
    channels = ["GFP", "RFP", "CFP"]
    raw_rows = [
        {"GFP": 123.45678912345, "RFP": 19.87654321098, "CFP": 7.12345678901},
        {"GFP": 0.1234567890123, "RFP": 88.76543210987, "CFP": 42.42424242424},
        {"GFP": 64.25, "RFP": 11.5, "CFP": -0.3333333333333},
    ]

    # Dict cells: repeated slider adjustments -> zero drift, toggling off -> bit-for-bit restore
    dict_cells = [{"id": i, "is_included": i != 2, "fl": dict(row)} for i, row in enumerate(raw_rows)]
    for s in (0.05, 0.12, 0.25, 0.08, 0.19, 0.15):
        sm = build_spillover_matrix(channels, {"GFP->RFP": s, "CFP->GFP": s * 0.5})
        apply_spillover_compensation(dict_cells, channels, sm)

    fresh = [{"id": i, "is_included": i != 2, "fl": dict(row)} for i, row in enumerate(raw_rows)]
    sm_final = build_spillover_matrix(channels, {"GFP->RFP": 0.15, "CFP->GFP": 0.075})
    apply_spillover_compensation(fresh, channels, sm_final)
    for i in range(len(raw_rows)):
        for ch in channels:
            assert _double_bits(dict_cells[i]["fl"][ch]) == _double_bits(fresh[i]["fl"][ch])

    # Toggle off via None
    apply_spillover_compensation(dict_cells, channels, None)
    for i, row in enumerate(raw_rows):
        for ch in channels:
            assert _double_bits(dict_cells[i]["fl"][ch]) == _double_bits(row[ch])
            assert _double_bits(dict_cells[i]["fl_raw"][ch]) == _double_bits(row[ch])

    # Re-apply and toggle off via identity matrix
    apply_spillover_compensation(dict_cells, channels, sm_final)
    apply_spillover_compensation(dict_cells, channels, build_spillover_matrix(channels, {}))
    for i, row in enumerate(raw_rows):
        for ch in channels:
            assert _double_bits(dict_cells[i]["fl"][ch]) == _double_bits(row[ch])

    # FluorescenceCellResult objects also preserve fl_raw and restore bit-for-bit
    obj_cells = [_make_fl_cell_result(i, row) for i, row in enumerate(raw_rows)]
    apply_spillover_compensation(obj_cells, channels, sm_final)
    assert obj_cells[0].channels["RFP"].signal != raw_rows[0]["RFP"]
    restore_raw_intensities(obj_cells)
    for i, row in enumerate(raw_rows):
        for ch in channels:
            assert _double_bits(obj_cells[i].channels[ch].signal) == _double_bits(row[ch])


def test_zero_em_dashes_in_python_module_and_warnings():
    src = (ENGINE_DIR / "cytocount" / "fl_compensation.py").read_text(encoding="utf-8")
    assert "\u2014" not in src

    warnings = []
    warnings.extend(calibrate_from_control([{"id": 1, "fl": {"GFP": 0.0}}], ["GFP"]).warnings)
    warnings.extend(
        build_spillover_matrix(["GFP", "RFP"], {"GFP->RFP": 0.9, "RFP->GFP": 0.9, "X->Y": 0.1}).warnings
    )
    warnings.extend(
        estimate_spillover_from_single_stain([{"id": 1, "fl": {"GFP": 10.0, "RFP": 12.0}}], "GFP", ["RFP"], 5.0).warnings
    )
    for w in warnings:
        assert "\u2014" not in w


# ---- 4. Exact Cross-Language Python <-> JS Numerical Parity ----


def test_exact_js_python_numerical_parity():
    rng = np.random.default_rng(20260499)
    channels = ["GFP", "RFP", "CFP"]

    wt_cells = [
        {
            "id": i,
            "is_included": (i % 17 != 0),
            "fl": {
                "GFP": round(float(rng.normal(0.5, 1.4)), 6),
                "RFP": round(float(rng.normal(0.2, 1.2)), 6),
                "CFP": round(float(rng.normal(-0.1, 1.1)), 6),
            },
        }
        for i in range(120)
    ]

    single_stain = []
    for i in range(80):
        is_pos = i < 50
        g = float(rng.uniform(35.0, 145.0)) if is_pos else float(rng.normal(0.5, 1.4))
        r = (0.15 * g if is_pos else 0.0) + float(rng.normal(0.2, 1.2))
        c = (0.06 * g if is_pos else 0.0) + float(rng.normal(-0.1, 1.1))
        single_stain.append(
            {"id": i, "is_included": True, "fl": {"GFP": round(g, 6), "RFP": round(r, 6), "CFP": round(c, 6)}}
        )

    sample_cells = [
        {
            "id": i,
            "is_included": True,
            "fl": {
                "GFP": round(float(rng.uniform(20.0, 120.0)), 6),
                "RFP": round(float(rng.uniform(10.0, 100.0)), 6),
                "CFP": round(float(rng.uniform(5.0, 85.0)), 6),
            },
        }
        for i in range(25)
    ]

    py_cal = calibrate_from_control(
        wt_cells,
        channels,
        quantile=0.995,
        min_sigma_floor=3.0,
        noise_sigmas={"GFP": 1.2, "RFP": 1.1, "CFP": 0.9},
        control_name="Parity WT",
    )
    py_est = estimate_spillover_from_single_stain(single_stain, "GFP", ["RFP", "CFP"], py_cal.thresholds["GFP"])
    coeffs = dict(py_est.coeffs)
    coeffs.update({"RFP->GFP": 0.03, "CFP->GFP": 0.07, "CFP->RFP": 0.02})
    py_sm = build_spillover_matrix(channels, coeffs)
    py_comp = apply_spillover_compensation(sample_cells, channels, py_sm, in_place=False)

    js_module_url = (REPO_ROOT / "web" / "engine" / "fl-compensation.js").as_uri()
    js_script = f"""
import fs from "node:fs";
import {{
  calibrateFromControl,
  estimateSpilloverFromSingleStain,
  buildSpilloverMatrix,
  applySpilloverCompensation,
}} from {json.dumps(js_module_url)};

const payload = JSON.parse(fs.readFileSync(0, "utf8"));
const channels = payload.channels;
const cal = calibrateFromControl(payload.wt_cells, channels, {{
  quantile: 0.995,
  min_sigma_floor: 3.0,
  noise_sigmas: {{ GFP: 1.2, RFP: 1.1, CFP: 0.9 }},
  control_name: "Parity WT",
}});
const est = estimateSpilloverFromSingleStain(payload.single_stain, "GFP", ["RFP", "CFP"], cal.thresholds.GFP);
const coeffs = {{ ...est.coeffs, "RFP->GFP": 0.03, "CFP->GFP": 0.07, "CFP->RFP": 0.02 }};
const sm = buildSpilloverMatrix(channels, coeffs);
const comp = applySpilloverCompensation(payload.sample_cells, channels, sm, {{ in_place: false }});
process.stdout.write(JSON.stringify({{ cal, est, sm, comp: comp.map((c) => c.fl) }}));
"""

    proc = subprocess.run(
        ["node", "--input-type=module", "-e", js_script],
        input=json.dumps({"channels": channels, "wt_cells": wt_cells, "single_stain": single_stain, "sample_cells": sample_cells}),
        text=True,
        capture_output=True,
        check=True,
    )
    js = json.loads(proc.stdout)

    # Calibration parity
    assert py_cal.n_cells == js["cal"]["n_cells"]
    assert py_cal.control_fp_percent == pytest.approx(js["cal"]["control_fp_percent"], abs=1e-10)
    for ch in channels:
        py_ch = py_cal.channels[ch].to_dict()
        js_ch = js["cal"]["channels"][ch]
        for field in ("threshold", "quantile_value", "control_median", "control_mad", "control_fp_percent"):
            assert py_ch[field] == pytest.approx(js_ch[field], abs=1e-10)

    # Single-stain estimation parity
    for tgt in ("RFP", "CFP"):
        assert py_est.coeffs[f"GFP->{tgt}"] == pytest.approx(js["est"]["coeffs"][f"GFP->{tgt}"], abs=1e-10)
        py_det = py_est.details[tgt].to_dict()
        js_det = js["est"]["details"][tgt]
        for field in ("coefficient", "raw_slope", "slope_mad", "source_neg_median", "target_neg_median"):
            assert py_det[field] == pytest.approx(js_det[field], abs=1e-10)

    # Spillover matrix & inverse parity
    assert py_sm.determinant == pytest.approx(js["sm"]["determinant"], abs=1e-10)
    assert py_sm.condition_number == pytest.approx(js["sm"]["condition_number"], abs=1e-10)
    assert np.allclose(py_sm.matrix, js["sm"]["matrix"], atol=1e-10)
    assert np.allclose(py_sm.inverse, js["sm"]["inverse"], atol=1e-10)

    # Compensated cell intensities parity
    for i in range(len(sample_cells)):
        for ch in channels:
            assert py_comp[i]["fl"][ch] == pytest.approx(js["comp"][i][ch], abs=1e-10)

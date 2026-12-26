"""Contract parity tests verifying the Python engine against contract/*.json."""

from __future__ import annotations

import csv
import io
import json
import math
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

from cytocount import counting as counting_mod
from cytocount.counting import (
    CLIP_COVERAGE,
    Z_95,
    ZERO_COUNT_UPPER_95,
    CountingEngine,
    pool_replicate_summaries,
)
from cytocount.export import SUMMARY_COLUMNS, export_summary_csv
from cytocount.models import (
    CHAMBER_SPECS,
    WARNING_CODES,
    ChamberType,
    CountSummary,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_DIR = REPO_ROOT / "contract"
SPEC_PATH = CONTRACT_DIR / "spec.json"
CAPABILITIES_PATH = CONTRACT_DIR / "capabilities.json"
MATH_VECTORS_PATH = CONTRACT_DIR / "math" / "math_vectors.json"

SPEC: Dict[str, Any] = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
CAPABILITIES: Dict[str, Any] = json.loads(CAPABILITIES_PATH.read_text(encoding="utf-8"))
VECTORS: Dict[str, Any] = json.loads(MATH_VECTORS_PATH.read_text(encoding="utf-8"))

REL_TOL = float(VECTORS["comparison"]["relative_tolerance"])
ABS_TOL = float(VECTORS["comparison"]["absolute_tolerance"])
REPORTED_DECIMALS: Dict[str, int] = dict(VECTORS["comparison"]["reported_decimals"])


def _assert_contract_number(
    actual: Optional[float],
    expected: Optional[float],
    field: str,
    rounded: bool = False,
) -> None:
    if expected is None:
        assert actual is None, f"{field}: expected None, got {actual!r}"
        return
    assert actual is not None, f"{field}: expected {expected!r}, got None"
    tol = max(REL_TOL * abs(expected), ABS_TOL)
    if rounded and field in REPORTED_DECIMALS:
        tol = max(tol, 0.5 * (10.0 ** (-REPORTED_DECIMALS[field])) + 1e-9)
    assert math.isclose(actual, expected, rel_tol=0.0, abs_tol=tol), (
        f"{field}: actual={actual!r}, expected={expected!r}, diff={abs(actual - expected)!r}, tol={tol!r}"
    )


def _build_calibration(data: Dict[str, Any]) -> GridCalibration:
    return GridCalibration(
        px_per_micron=float(data["px_per_micron"]),
        grid_mode=GridMode(data["grid_mode"]),
        origin_x=float(data["origin_x"]),
        origin_y=float(data["origin_y"]),
        grid_width_px=float(data["grid_width_px"]),
        grid_height_px=float(data["grid_height_px"]),
        rotation_deg=float(data.get("rotation_deg", 0.0)),
        auto_detected=True,
        confidence=1.0,
        is_partial_grid=bool(data.get("is_partial_grid", False)),
        sub_grid_rows=int(data.get("sub_grid_rows", 0)),
        sub_grid_cols=int(data.get("sub_grid_cols", 0)),
        sub_square_area_mm2=float(data.get("sub_square_area_mm2", 0.0)),
        sub_square_origin_x=float(data.get("sub_square_origin_x", 0.0)),
        sub_square_origin_y=float(data.get("sub_square_origin_y", 0.0)),
        sub_square_step_x=float(data.get("sub_square_step_x", 0.0)),
        sub_square_step_y=float(data.get("sub_square_step_y", 0.0)),
        square_coverages=list(data.get("square_coverages") or []),
    )


def _expand_cells(cell_specs: List[Dict[str, Any]], px_per_micron: float) -> List[DetectedCell]:
    cells: List[DetectedCell] = []
    cid = 1
    for item in cell_specs:
        repeat = int(item.get("repeat", 1))
        for _ in range(repeat):
            cells.append(
                DetectedCell(
                    id=cid,
                    x=float(item["x"]),
                    y=float(item["y"]),
                    radius_px=6.0 * px_per_micron,
                    diameter_um=12.0,
                    area_px=math.pi * (6.0 * px_per_micron) ** 2,
                    circularity=0.95,
                    solidity=0.98,
                    is_live=bool(item["is_live"]),
                    confidence=0.95,
                )
            )
            cid += 1
    return cells


# --------------------------------------------------------------------------- 1. contract/spec.json


def test_spec_chambers_match_models() -> None:
    spec_chambers = SPEC["chambers"]
    assert set(spec_chambers.keys()) == {ct.value for ct in ChamberType}

    for key, expected in spec_chambers.items():
        ct = ChamberType(key)
        spec = CHAMBER_SPECS[ct]
        assert spec.label == expected["label"]
        assert math.isclose(spec.depth_mm, expected["depth_mm"], rel_tol=REL_TOL, abs_tol=ABS_TOL)
        assert spec.double_line_um == expected["double_line_um"]
        if expected["default_px_per_micron"] is None:
            assert spec.default_px_per_micron is None
            assert len(spec.ruling_um) == len(expected["ruling_um"])
            for got_r, exp_r in zip(spec.ruling_um, expected["ruling_um"]):
                assert math.isclose(got_r, exp_r, rel_tol=REL_TOL, abs_tol=ABS_TOL)
        else:
            assert spec.default_px_per_micron is not None
            assert math.isclose(
                spec.default_px_per_micron, expected["default_px_per_micron"], rel_tol=REL_TOL, abs_tol=ABS_TOL
            )
            assert list(spec.default_image_size or ()) == expected["default_image_size"]


def test_spec_grid_modes_match_models() -> None:
    spec_modes = SPEC["grid_modes"]
    assert set(spec_modes.keys()) == {gm.value for gm in GridMode}

    for key, expected in spec_modes.items():
        gm = GridMode(key)
        assert gm.squares_per_side == expected["squares_per_side"]
        assert math.isclose(gm.square_um, expected["square_um"], rel_tol=REL_TOL, abs_tol=ABS_TOL)
        cal = GridCalibration(
            px_per_micron=0.5,
            grid_mode=gm,
            origin_x=0.0,
            origin_y=0.0,
            grid_width_px=500.0,
            grid_height_px=500.0,
        )
        selected = CountingEngine._select_squares(None, cal, set())
        assert selected == expected["default_selected_squares"]


def test_spec_warning_codes_match_models() -> None:
    spec_codes = SPEC["warning_codes"]
    assert set(WARNING_CODES.keys()) == set(spec_codes)
    assert set(WARNING_CODES.values()) == set(spec_codes)
    for code in spec_codes:
        assert getattr(WARNING_CODES, code) == code


def test_spec_range_thresholds_packing_and_low_n() -> None:
    thresholds = SPEC["range_thresholds"]
    assert math.isclose(counting_mod.PACKING_CROWDED_THRESHOLD, thresholds["packing_caution"], rel_tol=REL_TOL)
    assert math.isclose(counting_mod.PACKING_SATURATED_THRESHOLD, thresholds["packing_high"], rel_tol=REL_TOL)

    # Verify low-N range_status ladder boundaries (N=0, 29, 30, 99, 100)
    cal = GridCalibration(
        px_per_micron=0.5,
        grid_mode=GridMode.SINGLE_SQUARE_1MM,
        origin_x=50.0,
        origin_y=50.0,
        grid_width_px=500.0,
        grid_height_px=500.0,
        auto_detected=True,
    )
    params = DetectionParams(grid_mode=GridMode.SINGLE_SQUARE_1MM, dilution_factor=2.0)

    def summarize_n(n: int) -> CountSummary:
        cells = _expand_cells([{"x": 300.0, "y": 300.0, "is_live": True, "repeat": n}], 0.5) if n > 0 else []
        return CountingEngine.summarize(cells, cal, params, (600, 600), viability_available=True)

    low_severe_n = int(thresholds["low_severe_n"])
    low_caution_n = int(thresholds["low_caution_n"])
    assert summarize_n(0).range_status == "none"
    assert summarize_n(low_severe_n - 1).range_status == "low_severe"
    assert summarize_n(low_severe_n).range_status == "low_caution"
    assert summarize_n(low_caution_n - 1).range_status == "low_caution"
    assert summarize_n(low_caution_n).range_status == "optimal"


@pytest.mark.parametrize(
    ("const_name", "spec_key"),
    [
        ("UNEXPLAINED_CAUTION_PCT", "unexplained_caution_pct"),
        ("UNEXPLAINED_SATURATED_PCT", "unexplained_saturated_pct"),
        ("OCCUPIED_CROWDED_PCT", "occupied_caution_pct"),
    ],
)
def test_spec_range_thresholds_crowding(const_name: str, spec_key: str) -> None:
    """Verify crowding thresholds in counting.py match contract/spec.json range_thresholds."""
    expected = float(SPEC["range_thresholds"][spec_key])
    actual = float(getattr(counting_mod, const_name))
    assert math.isclose(actual, expected, rel_tol=REL_TOL), (
        f"counting.{const_name}={actual} != contract/spec.json range_thresholds.{spec_key}={expected}"
    )


def test_spec_summary_csv_required_columns_match_export() -> None:
    required = SPEC["summary_csv_required_columns"]
    missing = [col for col in required if col not in SUMMARY_COLUMNS]
    assert not missing, f"SUMMARY_COLUMNS missing required contract columns: {missing}"

    # Verify export_summary_csv actually emits every required column in its header
    cal = GridCalibration(
        px_per_micron=0.5,
        grid_mode=GridMode.SINGLE_SQUARE_1MM,
        origin_x=50.0,
        origin_y=50.0,
        grid_width_px=500.0,
        grid_height_px=500.0,
        auto_detected=True,
    )
    params = DetectionParams(grid_mode=GridMode.SINGLE_SQUARE_1MM, dilution_factor=2.0)
    cells = _expand_cells([{"x": 300.0, "y": 300.0, "is_live": True, "repeat": 50}], 0.5)
    summary = CountingEngine.summarize(cells, cal, params, (600, 600), viability_available=True)
    analysis = {
        "summary": summary.to_dict(),
        "quality": {"focus_score": 50.0, "glare_ratio": 0.01, "qc_status": "pass"},
        "calibration": cal.to_dict(),
    }
    csv_text = export_summary_csv(analysis)
    rows = list(csv.reader(io.StringIO(csv_text)))
    header = rows[0]
    for col in required:
        assert col in header


# --------------------------------------------------------------------------- 2. contract/capabilities.json


def test_capabilities_python_entry_is_complete_and_truthful() -> None:
    features = set(CAPABILITIES["features"].keys())
    engines = CAPABILITIES["engines"]
    assert "python" in engines
    py_caps = engines["python"]
    assert set(py_caps.keys()) == features

    for feat, entry in py_caps.items():
        assert isinstance(entry.get("supported"), bool), f"python.{feat}.supported must be bool"
        if entry["supported"]:
            evidence = entry.get("evidence")
            assert isinstance(evidence, str) and evidence.strip(), f"python.{feat} missing evidence path"
            assert (REPO_ROOT / evidence).exists(), f"python.{feat} evidence path does not exist: {evidence}"
        else:
            reason = entry.get("reason")
            assert isinstance(reason, str) and reason.strip(), f"python.{feat} missing unsupported reason"

    # Cross-check implemented Python modules match capabilities booleans
    assert py_caps["brightfield"]["supported"] is True
    assert py_caps["fluorescence"]["supported"] is True


# --------------------------------------------------------------------------- 3. contract/math/math_vectors.json


def test_math_constants_match_contract() -> None:
    c = VECTORS["constants"]
    _assert_contract_number(Z_95, c["z_two_sided_95"], "z_two_sided_95")
    _assert_contract_number(ZERO_COUNT_UPPER_95, c["zero_count_upper_95"], "zero_count_upper_95")
    _assert_contract_number(CLIP_COVERAGE, c["clip_coverage_min"], "clip_coverage_min")


@pytest.mark.parametrize("case", VECTORS["poisson_ci"]["cases"], ids=lambda c: c["id"])
def test_math_vector_poisson_ci(case: Dict[str, Any]) -> None:
    low, high = CountingEngine.garwood_poisson_ci95(int(case["n"]))
    _assert_contract_number(low, case["low"], "poisson_ci.low", rounded=False)
    _assert_contract_number(high, case["high"], "poisson_ci.high", rounded=False)


@pytest.mark.parametrize("case", VECTORS["viability_ci"]["cases"], ids=lambda c: c["id"])
def test_math_vector_viability_ci(case: Dict[str, Any]) -> None:
    live = int(case["live"])
    dead = int(case["dead"])
    low, high = CountingEngine.wilson_viability_ci95(live, live + dead)
    _assert_contract_number(low, case["low_percent"], "viability_ci95_low", rounded=True)
    _assert_contract_number(high, case["high_percent"], "viability_ci95_high", rounded=True)


@pytest.mark.parametrize("case", VECTORS["border_inclusion"]["cases"], ids=lambda c: c["id"])
def test_math_vector_border_inclusion(case: Dict[str, Any]) -> None:
    cal = _build_calibration(case["calibration"])
    for pt in case["points"]:
        got = CountingEngine.map_to_square(float(pt["x"]), float(pt["y"]), cal)
        assert got == pt["square"], f"{case['id']} point ({pt['x']}, {pt['y']}): got {got!r}, expected {pt['square']!r}"


@pytest.mark.parametrize("case", VECTORS["summarize"]["cases"], ids=lambda c: c["id"])
def test_math_vector_summarize(case: Dict[str, Any]) -> None:
    cal = _build_calibration(case["calibration"])
    raw_p = case["params"]
    params = DetectionParams(
        chamber_type=ChamberType(raw_p["chamber_type"]),
        grid_mode=cal.grid_mode,
        dilution_factor=float(raw_p["dilution_factor"]),
        selected_squares=raw_p.get("selected_squares"),
        custom_depth_mm=raw_p.get("custom_depth_mm"),
        manual_px_per_micron=cal.px_per_micron if cal.grid_mode == GridMode.FREE_FOV else None,
    )
    cells = _expand_cells(case["cells"], cal.px_per_micron)
    summary = CountingEngine.summarize(
        cells=cells,
        calibration=cal,
        params=params,
        image_size=(int(case["image_width"]), int(case["image_height"])),
        viability_available=not bool(case["is_grayscale"]),
    )

    exp = case["expected"]
    assert summary.live_count == exp["live_count"]
    assert summary.dead_count == exp["dead_count"]
    assert summary.total_count == exp["total_count"]
    assert summary.included_live == exp["included_live"]
    assert summary.included_dead == exp["included_dead"]
    assert summary.included_total == exp["included_total"]
    assert summary.squares_counted == exp["squares_counted"]
    assert summary.viability_available == exp["viability_available"]

    selected_sq = [sq.index for sq in summary.per_square if sq.selected]
    outlier_sq = [sq.index for sq in summary.per_square if sq.is_outlier]
    assert selected_sq == exp["selected_squares"]
    assert outlier_sq == exp["outlier_squares"]

    _assert_contract_number(summary.counted_area_mm2, exp["counted_area_mm2"], "counted_area_mm2", rounded=True)
    _assert_contract_number(
        summary.mean_per_large_square, exp["mean_per_large_square"], "mean_per_large_square", rounded=True
    )
    _assert_contract_number(
        summary.concentration_per_ml, exp["concentration_per_ml"], "concentration_per_ml", rounded=True
    )
    _assert_contract_number(
        summary.concentration_ci95_low, exp["concentration_ci95_low"], "concentration_ci95_low", rounded=True
    )
    _assert_contract_number(
        summary.concentration_ci95_high, exp["concentration_ci95_high"], "concentration_ci95_high", rounded=True
    )
    _assert_contract_number(summary.poisson_cv_percent, exp["poisson_cv_percent"], "poisson_cv_percent", rounded=True)

    if exp["viability_percent"] is None:
        # Contract rule: null means withheld (blank/null, viability_available=False, or zero counted cells)
        assert (not summary.viability_available) or summary.included_total == 0
        assert summary.viability_ci95_low is None
        assert summary.viability_ci95_high is None
    else:
        _assert_contract_number(summary.viability_percent, exp["viability_percent"], "viability_percent", rounded=True)
        _assert_contract_number(
            summary.viability_ci95_low, exp["viability_ci95_low"], "viability_ci95_low", rounded=True
        )
        _assert_contract_number(
            summary.viability_ci95_high, exp["viability_ci95_high"], "viability_ci95_high", rounded=True
        )


@pytest.mark.parametrize("case", VECTORS["pooling"]["cases"], ids=lambda c: c["id"])
def test_math_vector_pooling(case: Dict[str, Any]) -> None:
    summaries: List[CountSummary] = []
    for photo in case["photos"]:
        live = int(photo["included_live"])
        dead = int(photo["included_dead"])
        tot = live + dead
        viab = round(100.0 * live / tot, 2) if tot > 0 else 0.0
        summaries.append(
            CountSummary(
                live_count=live,
                dead_count=dead,
                total_count=tot,
                included_live=live,
                included_dead=dead,
                included_total=tot,
                viability_percent=viab,
                mean_per_large_square=float(tot),
                concentration_per_ml=float(photo["concentration_per_ml"]),
                poisson_cv_percent=(100.0 / math.sqrt(tot)) if tot > 0 else 0.0,
                concentration_ci95_low=0.0,
                concentration_ci95_high=0.0,
                squares_counted=1,
                dilution_factor=float(photo["dilution_factor"]),
                chamber_type="neubauer_improved",
                grid_mode="single_square_1mm",
                chamber_depth_mm=float(photo["chamber_depth_mm"]),
                viability_available=bool(photo["viability_available"]),
                counted_area_mm2=float(photo["counted_area_mm2"]),
            )
        )

    pooled = pool_replicate_summaries(summaries)
    exp = case["expected"]

    assert pooled["photo_count"] == exp["replicate_count"]
    assert pooled["total"] == exp["included_total"]
    assert pooled["outlier_photos"] == exp["outlier_photos"]
    _assert_contract_number(
        pooled["concentration_per_ml"], exp["concentration_per_ml"], "concentration_per_ml", rounded=True
    )
    _assert_contract_number(pooled["sd_per_ml"], exp["between_photo_sd"], "between_photo_sd", rounded=True)
    _assert_contract_number(
        pooled["cv_percent"], exp["between_photo_cv_percent"], "between_photo_cv_percent", rounded=True
    )
    _assert_contract_number(pooled["viability_percent"], exp["viability_percent"], "viability_percent", rounded=True)
    _assert_contract_number(pooled["ci95_low"], exp["concentration_ci95_low"], "concentration_ci95_low", rounded=True)
    _assert_contract_number(
        pooled["ci95_high"], exp["concentration_ci95_high"], "concentration_ci95_high", rounded=True
    )


@pytest.mark.parametrize("case", VECTORS["seeding"]["cases"], ids=lambda c: c["id"])
def test_math_vector_seeding(case: Dict[str, Any]) -> None:
    inp = case["input"]
    plan = CountingEngine.seeding_plan(
        concentration_per_ml=float(inp["concentration_per_ml"]),
        target_cells_per_well=float(inp["target_cells_per_well"]),
        num_wells=int(inp["num_wells"]),
        volume_per_well_ml=float(inp["volume_per_well_ml"]),
        overage_percent=float(inp["overage_percent"]),
        use_live_only=bool(inp["use_live_only"]),
        viability_percent=float(inp["viability_percent"]),
    )
    exp = case["expected"]
    assert plan.feasible is exp["feasible"]
    _assert_contract_number(plan.total_cells_needed, exp["total_cells_needed"], "total_cells_needed", rounded=True)
    _assert_contract_number(
        plan.total_final_volume_ml, exp["total_final_volume_ml"], "total_final_volume_ml", rounded=True
    )
    _assert_contract_number(plan.cell_suspension_ml, exp["cell_suspension_ml"], "cell_suspension_ml", rounded=True)
    _assert_contract_number(plan.fresh_media_ml, exp["fresh_media_ml"], "fresh_media_ml", rounded=True)

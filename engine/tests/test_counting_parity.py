"""Parity and exact-statistics unit tests for CytoCount v2.8 Phase 0 Python engine."""

from __future__ import annotations

import csv
import io
import math
from typing import List, Optional

import pytest
from scipy.stats import chi2

from cytocount import (
    ChamberType,
    CountingEngine,
    CountSummary,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
    __version__,
)
from cytocount.counting import (
    DISPERSION_ALPHA,
    PACKING_CROWDED_THRESHOLD,
    PACKING_SATURATED_THRESHOLD,
    Z_95,
    pool_replicate_summaries,
)
from cytocount.export import SUMMARY_COLUMNS, export_summary_csv
from cytocount.models import (
    SCALE_AMBIGUOUS_WARNING,
    WARNING_CODES,
)


def _cell(
    x: float = 500.0,
    y: float = 500.0,
    is_live: bool = True,
    diameter_um: float = 12.0,
    **kw,
) -> DetectedCell:
    r = diameter_um * 0.5
    return DetectedCell(
        id=0,
        x=x,
        y=y,
        radius_px=r,
        diameter_um=diameter_um,
        area_px=math.pi * r * r,
        circularity=0.92,
        solidity=0.95,
        is_live=is_live,
        confidence=0.95,
        **kw,
    )


def _cal(
    mode: GridMode = GridMode.SINGLE_SQUARE_1MM,
    ppm: float = 1.0,
    auto_detected: bool = True,
    **kw,
) -> GridCalibration:
    span = mode.squares_per_side * mode.square_um * ppm
    return GridCalibration(
        px_per_micron=ppm,
        grid_mode=mode,
        origin_x=0.0,
        origin_y=0.0,
        grid_width_px=span,
        grid_height_px=span,
        auto_detected=auto_detected,
        **kw,
    )


def _summarize(
    live: int,
    dead: int = 0,
    diameter_um: float = 12.0,
    dilution: float = 1.0,
    mode: GridMode = GridMode.SINGLE_SQUARE_1MM,
    chamber: ChamberType = ChamberType.NEUBAUER_IMPROVED,
    viability_available: Optional[bool] = True,
    unexplained_pct: Optional[float] = None,
    occupied_pct: Optional[float] = None,
    **param_kw,
) -> CountSummary:
    cells = [_cell(500.0, 500.0, is_live=(i < live), diameter_um=diameter_um) for i in range(live + dead)]
    params = DetectionParams(grid_mode=mode, chamber_type=chamber, dilution_factor=dilution, **param_kw)
    return CountingEngine.summarize(
        cells,
        _cal(mode),
        params,
        (1000, 1000),
        viability_available=viability_available,
        unexplained_pct=unexplained_pct,
        occupied_pct=occupied_pct,
    )


# ---- 1. Exact Garwood Poisson 95% CI ----


@pytest.mark.parametrize("n", [0, 1, 5, 15, 30, 100])
def test_garwood_poisson_ci95_matches_chi2_exact(n: int):
    expected_low = 0.0 if n == 0 else 0.5 * float(chi2.ppf(0.025, 2 * n))
    expected_high = 0.5 * float(chi2.ppf(0.975, 2 * n + 2))
    lo, hi = CountingEngine.garwood_poisson_ci95(n)
    assert lo == pytest.approx(expected_low, rel=1e-12, abs=1e-12)
    assert hi == pytest.approx(expected_high, rel=1e-12, abs=1e-12)
    assert lo <= n < hi

    # End-to-end scaling in CountingEngine.summarize (1 mm^2, 0.1 mm depth, 2x dilution => 2e4 per cell)
    s = _summarize(n, dilution=2.0)
    per_cell = 20_000.0
    assert s.concentration_ci95_low == pytest.approx(round(expected_low * per_cell, 1), abs=0.2)
    assert s.concentration_ci95_high == pytest.approx(round(expected_high * per_cell, 1), abs=0.2)


def test_garwood_fixes_n0_to_n1_upper_bound_inversion():
    """Verify N=1 upper bound (~5.5716) strictly exceeds N=0 upper bound (~3.6889)."""
    lo0, hi0 = CountingEngine.garwood_poisson_ci95(0)
    lo1, hi1 = CountingEngine.garwood_poisson_ci95(1)
    assert lo0 == 0.0
    assert hi0 == pytest.approx(-math.log(0.025), rel=1e-9)
    assert hi0 == pytest.approx(3.68887945, rel=1e-6)
    assert lo1 == pytest.approx(0.02531781, rel=1e-5)
    assert hi1 == pytest.approx(5.57164339, rel=1e-5)
    assert hi1 > hi0

    s0 = _summarize(0, dilution=1.0)
    s1 = _summarize(1, dilution=1.0)
    assert s1.concentration_ci95_high > s0.concentration_ci95_high
    assert s1.concentration_ci95_low > 0.0


def test_garwood_rejects_negative_count():
    with pytest.raises(ValueError):
        CountingEngine.garwood_poisson_ci95(-1)


# ---- 2. Exact Wilson Score 95% CI for Viability ----


def _wilson_ref(k: int, n: int) -> tuple[float, float]:
    p = k / n
    z = Z_95
    z2 = z * z
    denom = 1.0 + z2 / n
    center = (p + z2 / (2.0 * n)) / denom
    margin = (z / denom) * math.sqrt(p * (1.0 - p) / n + z2 / (4.0 * n * n))
    return round(max(0.0, (center - margin) * 100.0), 2), round(min(100.0, (center + margin) * 100.0), 2)


@pytest.mark.parametrize("live,total", [(13, 15), (90, 100), (100, 100), (0, 100), (1, 1), (0, 1)])
def test_wilson_viability_ci95_exact(live: int, total: int):
    expected_lo, expected_hi = _wilson_ref(live, total)
    lo, hi = CountingEngine.wilson_viability_ci95(live, total)
    assert (lo, hi) == (expected_lo, expected_hi)
    assert lo is not None and hi is not None
    assert 0.0 <= lo <= hi <= 100.0

    s = _summarize(live, total - live)
    assert s.viability_ci95_low == expected_lo
    assert s.viability_ci95_high == expected_hi


def test_wilson_viability_ci95_specific_values_and_unavailable_cases():
    # 13/15 => ~[62.12, 96.26]
    s_13_15 = _summarize(13, 2)
    assert s_13_15.viability_ci95_low == pytest.approx(62.12, abs=0.02)
    assert s_13_15.viability_ci95_high == pytest.approx(96.26, abs=0.02)

    # 90/100 => ~[82.56, 94.48]
    s_90_100 = _summarize(90, 10)
    assert s_90_100.viability_ci95_low == pytest.approx(82.56, abs=0.02)
    assert s_90_100.viability_ci95_high == pytest.approx(94.48, abs=0.02)

    # 0/0 => None
    s_zero = _summarize(0, 0)
    assert s_zero.viability_ci95_low is None
    assert s_zero.viability_ci95_high is None

    # Grayscale => None and VIABILITY_UNAVAILABLE warning code
    s_gray = _summarize(80, 20, viability_available=False)
    assert s_gray.viability_available is False
    assert s_gray.viability_ci95_low is None
    assert s_gray.viability_ci95_high is None
    assert WARNING_CODES.VIABILITY_UNAVAILABLE in s_gray.warning_codes

    # viability_applicable=False => None and VIABILITY_UNAVAILABLE code without false grayscale text
    s_na = _summarize(80, 20, viability_available=True, viability_applicable=False)
    assert s_na.viability_available is False
    assert s_na.viability_ci95_low is None
    assert s_na.viability_ci95_high is None
    assert WARNING_CODES.VIABILITY_UNAVAILABLE in s_na.warning_codes
    assert not any("no color" in w for w in s_na.warnings)


# ---- 3. Canonical Warning Codes & DetectionParams Sample-Type Semantics ----


def test_canonical_warning_codes_registry():
    expected = {
        "SCALE_ESTIMATED",
        "SCALE_AMBIGUOUS",
        "FOCUS_FAIL",
        "FOCUS_SOFT",
        "CROWDING_SATURATED",
        "CROWDING_CAUTION",
        "PACKING_HIGH",
        "CLIPPED_GRID",
        "PARTIAL_GRID",
        "UNEVEN_SQUARES",
        "LOW_COUNT",
        "RULING_ARTIFACTS",
        "LARGE_AREA_IGNORED",
        "SMALL_CELL_RES",
        "INVERTED_PHASE",
        "VIABILITY_UNAVAILABLE",
        "GLARE_HIGH",
        "UNEVEN_LIGHTING",
    }
    assert set(WARNING_CODES) == expected
    for code in expected:
        assert code in WARNING_CODES
        assert WARNING_CODES[code] == code
        assert getattr(WARNING_CODES, code) == code


def test_detection_params_sample_type_fields_and_validation():
    default = DetectionParams()
    assert default.cell_profile == "cell_line"
    assert default.expected_diameter_um == 14.0
    assert default.stain_semantics == "trypan_live_dead"
    assert default.viability_applicable is True

    custom = DetectionParams(
        cell_profile="pbmc",
        expected_diameter_um=8.5,
        stain_semantics="stained_is_target",
        viability_applicable=False,
    )
    assert DetectionParams.from_dict(custom.to_dict()) == custom

    with pytest.raises(ValueError):
        DetectionParams(expected_diameter_um=0.0)
    with pytest.raises(ValueError):
        DetectionParams(stain_semantics="invalid_mode")
    with pytest.raises(ValueError):
        DetectionParams(cell_profile="   ")


def test_warning_codes_emitted_on_scale_and_grid_conditions():
    # Uncalibrated scale -> SCALE_ESTIMATED
    cal_est = _cal(auto_detected=False)
    s_est = CountingEngine.summarize([_cell()] * 50, cal_est, DetectionParams(), (1000, 1000))
    assert WARNING_CODES.SCALE_ESTIMATED in s_est.warning_codes

    # Ambiguous scale warning in calibration -> SCALE_AMBIGUOUS
    cal_amb = _cal(auto_detected=True, warnings=[f"{SCALE_AMBIGUOUS_WARNING}: 250 um vs 200 um"])
    s_amb = CountingEngine.summarize([_cell()] * 50, cal_amb, DetectionParams(), (1000, 1000))
    assert WARNING_CODES.SCALE_AMBIGUOUS in s_amb.warning_codes

    # Clipped grid -> CLIPPED_GRID
    cal_clip = _cal(GridMode.FULL_GRID_3MM, square_coverages=[0.5, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0])
    s_clip = CountingEngine.summarize([], cal_clip, DetectionParams(grid_mode=GridMode.FULL_GRID_3MM), (3000, 3000))
    assert WARNING_CODES.CLIPPED_GRID in s_clip.warning_codes

    # Partial grid -> PARTIAL_GRID
    cal_partial = GridCalibration(
        px_per_micron=1.0,
        grid_mode=GridMode.SINGLE_SQUARE_1MM,
        origin_x=0.0,
        origin_y=0.0,
        grid_width_px=1000.0,
        grid_height_px=1000.0,
        auto_detected=True,
        is_partial_grid=True,
        sub_grid_rows=2,
        sub_grid_cols=2,
        sub_square_area_mm2=0.0625,
        sub_square_origin_x=0.0,
        sub_square_origin_y=0.0,
        sub_square_step_x=250.0,
        sub_square_step_y=250.0,
        square_coverages=[1.0, 1.0, 1.0, 1.0],
    )
    s_partial = CountingEngine.summarize([], cal_partial, DetectionParams(), (500, 500))
    assert WARNING_CODES.PARTIAL_GRID in s_partial.warning_codes


# ---- 4. Packing Fraction & Range Status Ladder ----


def test_packing_fraction_formula_and_exclusion():
    # 100 included cells of diameter 20 um inside 1 mm^2 = 1e6 um^2
    # Each disk area = pi * 10^2 = 100*pi um^2 => total = 10000*pi / 1e6 = 0.031416
    included = [_cell(500.0, 500.0, diameter_um=20.0) for _ in range(100)]
    excluded = [_cell(1500.0, 500.0, diameter_um=50.0) for _ in range(50)]
    s = CountingEngine.summarize(included + excluded, _cal(), DetectionParams(), (2000, 2000))
    expected = (100 * math.pi * 10.0 * 10.0) / 1e6
    assert s.packing_fraction == pytest.approx(expected, abs=1e-6)


def test_range_status_ladder_and_backward_compatible_density():
    # N = 0 -> none
    s0 = _summarize(0)
    assert s0.range_status == "none"
    assert s0.density_status == "low"
    assert s0.range_reason != ""

    # N = 15 (< 30) -> low_severe + LOW_COUNT
    s15 = _summarize(15)
    assert s15.range_status == "low_severe"
    assert s15.density_status == "low"
    assert WARNING_CODES.LOW_COUNT in s15.warning_codes

    # N = 60 (30 <= N < 100) -> low_caution (density_status remains optimal)
    s60 = _summarize(60)
    assert s60.range_status == "low_caution"
    assert s60.density_status == "optimal"

    # N = 120 (N >= 100, low packing) -> optimal
    s120 = _summarize(120, diameter_um=12.0)
    assert s120.range_status == "optimal"
    assert s120.density_status == "optimal"
    assert s120.range_reason == ""

    # Crowded by packing >= 0.15: 200 cells of diameter 32 um => 200 * pi * 16^2 / 1e6 = 0.16085
    s_crowded = _summarize(200, diameter_um=32.0)
    assert PACKING_CROWDED_THRESHOLD <= s_crowded.packing_fraction < PACKING_SATURATED_THRESHOLD
    assert s_crowded.range_status == "crowded"
    assert WARNING_CODES.CROWDING_CAUTION in s_crowded.warning_codes
    assert WARNING_CODES.PACKING_HIGH in s_crowded.warning_codes

    # Saturated by packing >= 0.25: 350 cells of diameter 32 um => 0.28149
    s_sat = _summarize(350, diameter_um=32.0)
    assert s_sat.packing_fraction >= PACKING_SATURATED_THRESHOLD
    assert s_sat.range_status == "saturated"
    assert s_sat.density_status == "high"
    assert WARNING_CODES.CROWDING_SATURATED in s_sat.warning_codes
    assert WARNING_CODES.PACKING_HIGH in s_sat.warning_codes


def test_range_status_honors_unexplained_and_occupied_overrides():
    # Severe crowding overrides N == 0 (detector collapse on saturated slide)
    s_collapse = _summarize(0, unexplained_pct=35.0, occupied_pct=48.0)
    assert s_collapse.range_status == "saturated"
    assert s_collapse.unexplained_pct == 35.0
    assert s_collapse.occupied_pct == 48.0
    assert WARNING_CODES.CROWDING_SATURATED in s_collapse.warning_codes

    # Caution via unexplained_pct (5-10% per contract/spec.json) even when packing is low
    s_caut = _summarize(120, diameter_um=10.0, unexplained_pct=7.5, occupied_pct=20.0)
    assert s_caut.range_status == "crowded"
    assert s_caut.unexplained_pct == 7.5
    assert s_caut.occupied_pct == 20.0
    assert WARNING_CODES.CROWDING_CAUTION in s_caut.warning_codes

    # Caution via occupied_pct (>= 45% per contract/spec.json)
    s_occ = _summarize(120, diameter_um=10.0, unexplained_pct=2.0, occupied_pct=50.0)
    assert s_occ.range_status == "crowded"
    assert s_occ.occupied_pct == 50.0
    assert WARNING_CODES.CROWDING_CAUTION in s_occ.warning_codes


# ---- 5. Chi-Square Poisson Dispersion Test ----


def test_poisson_dispersion_chi_square_4_and_16_squares():
    # Fewer than 4 squares => None
    assert CountingEngine.poisson_dispersion_p_value([10, 12, 11]) is None
    # Mean < 5 => None
    assert CountingEngine.poisson_dispersion_p_value([2, 3, 4, 5]) is None

    # Uniform counts across 4 squares => p == 1.0
    assert CountingEngine.poisson_dispersion_p_value([20, 20, 20, 20]) == pytest.approx(1.0)

    # 16 sub-squares (4x4 partial grid): moderate even counts vs strongly overdispersed counts
    even_16 = [10, 11, 9, 10, 12, 8, 10, 11, 9, 10, 11, 9, 10, 10, 11, 9]
    p_even = CountingEngine.poisson_dispersion_p_value(even_16)
    expected_stat_even = sum((c - 10.0) ** 2 / 10.0 for c in even_16)
    assert p_even == pytest.approx(float(chi2.sf(expected_stat_even, 15)), rel=1e-9)
    assert p_even > 0.5

    # Overdispersed 16 sub-squares (clumped loading gradient: 2s on left, 22s on right)
    clumped_16 = [2, 3, 20, 22] * 4
    cal_16 = GridCalibration(
        px_per_micron=1.0,
        grid_mode=GridMode.SINGLE_SQUARE_1MM,
        origin_x=0.0,
        origin_y=0.0,
        grid_width_px=1000.0,
        grid_height_px=1000.0,
        auto_detected=True,
        is_partial_grid=True,
        sub_grid_rows=4,
        sub_grid_cols=4,
        sub_square_area_mm2=0.0625,
        sub_square_origin_x=0.0,
        sub_square_origin_y=0.0,
        sub_square_step_x=250.0,
        sub_square_step_y=250.0,
        square_coverages=[1.0] * 16,
    )
    cells_16: List[DetectedCell] = []
    for idx, cnt in enumerate(clumped_16):
        row, col = divmod(idx, 4)
        for _ in range(cnt):
            cells_16.append(_cell(col * 250.0 + 125.0, row * 250.0 + 125.0))
    s_16 = CountingEngine.summarize(cells_16, cal_16, DetectionParams(), (1000, 1000))
    assert s_16.dispersion_p_value is not None
    assert s_16.dispersion_p_value < DISPERSION_ALPHA
    assert WARNING_CODES.UNEVEN_SQUARES in s_16.warning_codes
    assert any("dispersion" in w for w in s_16.warnings)


# ---- 6. Replicate Pooling Parity with JS web/export.js ----


def _make_rep(
    live: int,
    dead: int = 0,
    area_mm2: float = 1.0,
    depth_mm: float = 0.1,
    dilution: float = 2.0,
    viability_available: bool = True,
) -> CountSummary:
    total = live + dead
    vol_ml = (area_mm2 * depth_mm) / 1000.0
    conc = (total / vol_ml) * dilution if vol_ml > 0 else 0.0
    return CountSummary(
        live_count=live,
        dead_count=dead,
        total_count=total,
        included_live=live,
        included_dead=dead,
        included_total=total,
        viability_percent=round(100.0 * live / total, 2) if total > 0 else 0.0,
        mean_per_large_square=round(total / area_mm2, 2) if area_mm2 > 0 else 0.0,
        concentration_per_ml=round(conc, 1),
        poisson_cv_percent=round(100.0 / math.sqrt(total), 2) if total > 0 else 0.0,
        concentration_ci95_low=0.0,
        concentration_ci95_high=0.0,
        squares_counted=1,
        dilution_factor=dilution,
        chamber_type=ChamberType.NEUBAUER_IMPROVED.value,
        grid_mode=GridMode.SINGLE_SQUARE_1MM.value,
        chamber_depth_mm=depth_mm,
        viability_available=viability_available,
        counted_area_mm2=area_mm2,
    )


def test_pool_replicates_volume_weighted_unequal_areas_and_depths():
    # Photo 1: 4 mm^2 x 0.1 mm = 0.4 uL, 400 cells, 1x dilution => 1.0e6 cells/mL
    # Photo 2: 1 mm^2 x 0.1 mm = 0.1 uL, 200 cells, 1x dilution => 2.0e6 cells/mL
    # True pooled: 600 cells in 0.5 uL = 1.2e6 cells/mL (weights 0.8 and 0.2)
    r1 = _make_rep(400, area_mm2=4.0, depth_mm=0.1, dilution=1.0)
    r2 = _make_rep(200, area_mm2=1.0, depth_mm=0.1, dilution=1.0)
    pooled = pool_replicate_summaries([r1, r2], "UnequalArea")
    assert pooled["weighting"] == "volume"
    assert pooled["concentration_per_ml"] == pytest.approx(1_200_000.0, abs=1.0)

    # Unequal depths (Neubauer 0.1 mm vs Fuchs-Rosenthal 0.2 mm)
    r_shallow = _make_rep(100, area_mm2=1.0, depth_mm=0.1, dilution=1.0)  # 0.1 uL -> 1.0e6
    r_deep = _make_rep(400, area_mm2=1.0, depth_mm=0.2, dilution=1.0)     # 0.2 uL -> 2.0e6
    # Volume-weighted: (1/3)*1e6 + (2/3)*2e6 = 5/3 * 1e6 = 1,666,666.7
    pooled_depth = pool_replicate_summaries([r_shallow, r_deep], "UnequalDepth")
    assert pooled_depth["weighting"] == "volume"
    assert pooled_depth["concentration_per_ml"] == pytest.approx(5_000_000.0 / 3.0, abs=1.0)


def test_pool_replicates_falls_back_to_equal_weight_when_volume_missing():
    r1 = _make_rep(100, area_mm2=4.0, depth_mm=0.1, dilution=1.0)
    r2 = _make_rep(100, area_mm2=1.0, depth_mm=0.1, dilution=1.0)
    r2.counted_area_mm2 = 0.0  # missing/invalid area
    r2.concentration_per_ml = 1_000_000.0
    pooled = pool_replicate_summaries([r1, r2], "MissingVol")
    assert pooled["weighting"] == "equal"
    # Plain mean of 250,000 and 1,000,000 = 625,000
    assert pooled["concentration_per_ml"] == pytest.approx(625_000.0, abs=1.0)
    assert any("equal weight" in w for w in pooled["warnings"])


def test_pool_replicates_mad_outlier_at_n3_never_drops():
    # Starting at n == 3 (matching JS export.js:165), [50, 52, 500] flags index 2
    reps = [_make_rep(50), _make_rep(52), _make_rep(500)]
    pooled = pool_replicate_summaries(reps, "ThreePhotos")
    assert pooled["outlier_photos"] == [2]
    assert [p["is_outlier"] for p in pooled["per_photo"]] == [False, False, True]
    # Outlier is flagged, NEVER dropped from pooled mean
    assert pooled["concentration_per_ml"] == pytest.approx(((50 + 52 + 500) / 3.0) * 20_000.0, abs=1.0)
    assert pooled["concentration_per_ml_without_outliers"] == pytest.approx(51.0 * 20_000.0, abs=1.0)
    assert any("outlier" in w.lower() for w in pooled["warnings"])

    # Well-behaved n == 3 has zero outliers
    normal = pool_replicate_summaries([_make_rep(50), _make_rep(55), _make_rep(60)])
    assert normal["outlier_photos"] == []

    # n == 2 never flags outliers
    pair = pool_replicate_summaries([_make_rep(50), _make_rep(500)])
    assert pair["outlier_photos"] == []


# ---- 7. Summary CSV Parity Columns ----


def test_export_summary_csv_columns_and_values():
    assert "live_count" in SUMMARY_COLUMNS
    assert "dead_count" in SUMMARY_COLUMNS
    assert "total_count" in SUMMARY_COLUMNS
    assert "included_live" not in SUMMARY_COLUMNS
    assert "included_dead" not in SUMMARY_COLUMNS
    assert "included_total" not in SUMMARY_COLUMNS
    assert SUMMARY_COLUMNS[-5:] == (
        "range_status",
        "range_reason",
        "unexplained_pct",
        "engine",
        "engine_version",
    )

    summary = _summarize(90, 10, unexplained_pct=7.25)
    analysis = {
        "summary": summary.to_dict(),
        "quality": {"focus_score": 55.0, "glare_ratio": 0.01, "qc_status": "pass"},
        "calibration": _cal().to_dict(),
    }
    csv_text = export_summary_csv(analysis, sample_name="HEK-A", project="P1", operator="JL", notes="ok")
    reader = csv.DictReader(io.StringIO(csv_text))
    assert tuple(reader.fieldnames or ()) == SUMMARY_COLUMNS
    row = next(reader)
    assert (row["live_count"], row["dead_count"], row["total_count"]) == ("90", "10", "100")
    assert row["range_status"] == "crowded"
    assert "7.2%" in row["range_reason"] or "7.3%" in row["range_reason"] or "unexplained" in row["range_reason"]
    assert float(row["unexplained_pct"]) == pytest.approx(7.25)
    assert row["engine"] == "python"
    assert row["engine_version"] == __version__

    # Grayscale summary leaves live_count, dead_count, viability_percent blank, keeps total_count
    gray_summary = _summarize(45, 0, viability_available=False)
    gray_analysis = {
        "summary": gray_summary.to_dict(),
        "quality": {"focus_score": 55.0, "glare_ratio": 0.01, "qc_status": "pass"},
        "calibration": _cal().to_dict(),
    }
    gray_row = next(csv.DictReader(io.StringIO(export_summary_csv(gray_analysis))))
    assert (gray_row["live_count"], gray_row["dead_count"], gray_row["viability_percent"]) == ("", "", "")
    assert int(gray_row["total_count"]) == 45
    assert gray_row["unexplained_pct"] == ""
    assert gray_row["engine"] == "python"
    assert gray_row["engine_version"] == __version__

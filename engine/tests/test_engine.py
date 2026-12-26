"""Comprehensive unit & integration test suite for CytoCount 2.7."""

from __future__ import annotations

import csv
import importlib
import io
import json
import math
from pathlib import Path

import numpy as np
import pytest
from PIL import Image
from fastapi.testclient import TestClient

from cytocount import (
    CellDetector,
    ChamberType,
    CountingEngine,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
)
from cytocount.counting import pool_replicate_summaries
from cytocount.export import (
    export_bulk_summary_csv,
    export_detections_csv,
    export_pdf_report,
    export_summary_csv,
)
from cytocount.grid import GridDetector
from cytocount.models import CHAMBER_SPECS
from cytocount.preprocessing import load_image_rgb, perspective_warp_rgb
from cytocount.storage import SampleStore
from cytocount.synthetic import build_benchmark_suite, generate_hemocytometer_image

BENCHMARK_DIR = Path(__file__).resolve().parents[1] / "benchmarks"


# ---- Counting & Math Tests ----


def test_inclusion_rule_top_left_included_bottom_right_excluded():
    cal = GridCalibration(
        px_per_micron=1.0,
        grid_mode=GridMode.FULL_GRID_3MM,
        origin_x=100.0,
        origin_y=100.0,
        grid_width_px=3000.0,
        grid_height_px=3000.0,
    )
    # Exact top-left origin included in square 0
    assert CountingEngine.map_to_square(100.0, 100.0, cal) == 0
    # Just inside square 0
    assert CountingEngine.map_to_square(1099.9, 1099.9, cal) == 0
    # Exact boundary at 1000 um moves to square 1 (left border of square 1)
    assert CountingEngine.map_to_square(1100.0, 100.0, cal) == 1
    # Exact right/bottom outer border excluded
    assert CountingEngine.map_to_square(3100.0, 500.0, cal) is None
    assert CountingEngine.map_to_square(500.0, 3100.0, cal) is None
    # Outside top/left excluded
    assert CountingEngine.map_to_square(99.9, 500.0, cal) is None


def test_zero_count_squares_are_not_dropped_from_mean():
    """Regression test for v1 bug where compactMap dropped zero-count squares."""
    cal = GridCalibration(
        px_per_micron=1.0,
        grid_mode=GridMode.FULL_GRID_3MM,
        origin_x=0.0,
        origin_y=0.0,
        grid_width_px=3000.0,
        grid_height_px=3000.0,
    )
    # Put 40 cells ONLY in square 0 (top-left), 0 cells in squares 2, 6, 8
    cells = [
        DetectedCell(
            id=i, x=500.0, y=500.0, radius_px=8.0, diameter_um=16.0,
            area_px=200.0, circularity=0.95, solidity=0.95, is_live=True, confidence=0.95
        )
        for i in range(40)
    ]
    params = DetectionParams(
        grid_mode=GridMode.FULL_GRID_3MM,
        chamber_type=ChamberType.NEUBAUER_IMPROVED,
        dilution_factor=2.0,
        selected_squares=[0, 2, 6, 8],
    )
    summary = CountingEngine.summarize(cells, cal, params, (3000, 3000))
    # MAD on [40, 0, 0, 0] is 0 -> all 4 squares kept -> mean = 40 / 4 = 10.0!
    assert summary.squares_counted == 4
    assert summary.mean_per_large_square == pytest.approx(10.0, abs=0.01)
    # 10 * 1e4 * 2 = 2.0e5 cells/mL
    assert summary.concentration_per_ml == pytest.approx(200_000.0, rel=1e-4)
    assert summary.poisson_cv_percent == pytest.approx(100.0 / math.sqrt(40), abs=0.05)


def test_fuchs_rosenthal_depth_factor():
    assert ChamberType.NEUBAUER_IMPROVED.volume_factor_per_ml == pytest.approx(10_000.0)
    assert ChamberType.FUCHS_ROSENTHAL.volume_factor_per_ml == pytest.approx(5_000.0)


def test_seeding_plan_math_and_feasibility():
    plan = CountingEngine.seeding_plan(
        concentration_per_ml=2_000_000.0,
        target_cells_per_well=200_000.0,
        num_wells=6,
        volume_per_well_ml=2.0,
        overage_percent=10.0,
        use_live_only=True,
        viability_percent=90.0,
    )
    assert plan.feasible is True
    # Effective live conc = 1.8e6 / mL; total cells = 2e5 * 6 * 1.1 = 1.32e6 -> 0.7333 mL
    assert plan.cell_suspension_ml == pytest.approx(1_320_000.0 / 1_800_000.0, abs=1e-3)
    assert plan.cell_suspension_ml + plan.fresh_media_ml == pytest.approx(plan.total_final_volume_ml, abs=1e-3)

    infeasible = CountingEngine.seeding_plan(
        concentration_per_ml=10_000.0,
        target_cells_per_well=500_000.0,
        num_wells=6,
        volume_per_well_ml=1.0,
    )
    assert infeasible.feasible is False


def make_cell(x: float, y: float, is_live: bool = True, **kw) -> DetectedCell:
    return DetectedCell(
        id=0, x=x, y=y, radius_px=4.0, diameter_um=8.0, area_px=50.0,
        circularity=0.9, solidity=0.9, is_live=is_live, confidence=0.9, **kw,
    )


def make_calibration(mode: GridMode, ppm: float = 1.0, origin: float = 0.0) -> GridCalibration:
    span = mode.squares_per_side * mode.square_um * ppm
    return GridCalibration(
        px_per_micron=ppm, grid_mode=mode, origin_x=origin, origin_y=origin, grid_width_px=span, grid_height_px=span,
    )


def summarize_5x5(counts, dilution=1.0, **params):
    """One cell list from {small square index: count}, counted in 5x5 mode."""
    cells = [
        make_cell((idx % 5) * 200.0 + 100.0, (idx // 5) * 200.0 + 100.0)
        for idx, n in counts.items() for _ in range(n)
    ]
    p = DetectionParams(grid_mode=GridMode.CENTER_5X5_SUBSQUARES, dilution_factor=dilution, **params)
    return CountingEngine.summarize(cells, make_calibration(p.grid_mode), p, (1000, 1000), viability_available=True)


@pytest.mark.parametrize("name,depth_mm,factor", [
    ("neubauer_improved", 0.1, 1e4),
    ("burker", 0.1, 1e4),
    ("fuchs_rosenthal", 0.2, 5e3),
    ("burker_turk", 0.1, 1e4),
    ("malassez", 0.2, 5e3),
    ("makler", 0.01, 1e5),
    ("kova", 0.1, 1e4),
    ("countess_3", 0.1, 1e4),
])
def test_chamber_depth_sets_concentration(name, depth_mm, factor):
    chamber = ChamberType(name)
    assert chamber.depth_mm == depth_mm and chamber.label
    assert chamber.volume_factor_per_ml == pytest.approx(factor)
    # 30 cells on 1 mm^2 at 2x dilution
    summary = CountingEngine.summarize(
        [make_cell(500.0, 500.0)] * 30,
        make_calibration(GridMode.SINGLE_SQUARE_1MM),
        DetectionParams(chamber_type=chamber, dilution_factor=2.0),
        (1000, 1000),
    )
    assert summary.concentration_per_ml == pytest.approx(30 * factor * 2.0)


def test_every_chamber_has_a_spec():
    assert set(CHAMBER_SPECS) == set(ChamberType)


def test_custom_depth_overrides_chamber_only_when_positive():
    cells, cal = [make_cell(500.0, 500.0)] * 30, make_calibration(GridMode.SINGLE_SQUARE_1MM)

    def conc(depth):
        p = DetectionParams(chamber_type=ChamberType.MALASSEZ, custom_depth_mm=depth, dilution_factor=1.0)
        s = CountingEngine.summarize(cells, cal, p, (1000, 1000))
        return s.concentration_per_ml, s.chamber_depth_mm

    assert conc(0.05) == (pytest.approx(30 * 2e4), 0.05)
    for ignored in (None, 0.0, -0.1):
        assert conc(ignored) == (pytest.approx(30 * 5e3), 0.2)


def test_countess_3_preset_matches_instrument_volume():
    p = DetectionParams(chamber_type=ChamberType.COUNTESS_3, dilution_factor=1.0)
    assert (p.grid_mode, p.manual_px_per_micron) == (GridMode.FREE_FOV, 1.1481)
    assert not p.enable_grid_suppression and not p.auto_deskew
    assert DetectionParams(chamber_type=ChamberType.COUNTESS_3, manual_px_per_micron=0.9).manual_px_per_micron == 0.9
    summary = CountingEngine.summarize(
        [make_cell(10.0, 10.0)] * 100, make_calibration(GridMode.FREE_FOV, ppm=1.1481), p, (2592, 1944)
    )
    # The instrument itself reports 2,615.9 cells/mL per counted cell (0.3823 uL)
    assert summary.concentration_per_ml == pytest.approx(100 * 2615.9, rel=1e-3)


@pytest.mark.parametrize("bad", [
    {"dilution_factor": -2.0}, {"dilution_factor": 0.0}, {"dilution_factor": math.nan}, {"dilution_factor": math.inf},
    {"min_cell_diameter_um": 0.0}, {"min_cell_diameter_um": -6.0}, {"min_cell_diameter_um": math.nan},
    {"max_cell_diameter_um": 0.0}, {"min_cell_diameter_um": 20.0, "max_cell_diameter_um": 10.0},
    {"sensitivity": math.nan}, {"sensitivity": 1.5}, {"manual_px_per_micron": 0.0},
])
def test_params_reject_impossible_values(bad):
    with pytest.raises(ValueError):
        DetectionParams(**bad)
    with pytest.raises(ValueError):
        DetectionParams.from_dict(bad)


def test_params_accept_ordinary_values():
    p = DetectionParams(dilution_factor=1, min_cell_diameter_um=4.0, max_cell_diameter_um=50.0, sensitivity=0.1)
    assert (p.dilution_factor, p.manual_px_per_micron) == (1, None)


def test_params_round_trip_keeps_custom_squares_and_depth():
    p = DetectionParams(
        grid_mode=GridMode.CENTER_5X5_SUBSQUARES, selected_squares=[1, 2, 3], custom_depth_mm=0.02,
    )
    assert DetectionParams.from_dict(p.to_dict()) == p


# ---- Center 5x5 mode ----


def test_5x5_default_squares():
    five = [0, 4, 12, 20, 24]
    assert DetectionParams(grid_mode=GridMode.CENTER_5X5_SUBSQUARES).selected_squares == five
    assert DetectionParams.from_dict({"grid_mode": "center_5x5_1mm"}).selected_squares == five
    assert DetectionParams().selected_squares == [0, 2, 6, 8]
    # A 3x3 selection left over from switching modes is not a choice of small squares, and vice versa
    assert GridMode.CENTER_5X5_SUBSQUARES.resolve_selected_squares([0, 2, 6, 8]) == five
    assert GridMode.FULL_GRID_3MM.resolve_selected_squares(five) == [0, 2, 6, 8]
    assert GridMode.CENTER_5X5_SUBSQUARES.resolve_selected_squares([7, 99]) == [7]


def test_5x5_concentration_math():
    counts = {0: 20, 4: 24, 12: 22, 20: 18, 24: 21, 7: 50}  # square 7 is not selected
    s = summarize_5x5(counts, dilution=200.0)
    assert (s.included_total, s.total_count, s.squares_counted) == (105, 155, 5)
    assert s.mean_per_large_square == pytest.approx(21.0)
    assert s.concentration_per_ml == pytest.approx(21.0 / 4e-6 * 200.0)
    assert s.concentration_per_ml == pytest.approx(105 * 5e4 * 200.0)
    assert [q.index for q in s.per_square if q.selected] == [0, 4, 12, 20, 24]
    # Half the depth, half the volume, twice the concentration
    assert summarize_5x5(counts, 200.0, custom_depth_mm=0.05).concentration_per_ml == pytest.approx(105 * 1e5 * 200.0)
    assert summarize_5x5(counts, selected_squares=[7]).concentration_per_ml == pytest.approx(50 * 2.5e5)


def test_5x5_keeps_empty_squares_and_flags_outliers():
    s = summarize_5x5({0: 30, 4: 30})
    assert s.squares_counted == 5
    assert s.mean_per_large_square == pytest.approx(12.0)

    s = summarize_5x5({0: 20, 4: 24, 12: 22, 20: 18, 24: 200})
    assert [q.index for q in s.per_square if q.is_outlier] == [24]
    assert any("MAD outlier" in w for w in s.warnings)
    assert s.squares_counted == 5  # flagged, still counted
    assert s.concentration_per_ml == pytest.approx(284 * 5e4)


def summarize_3x3(live, dead=(0, 0, 0, 0), dilution=1.0):
    """Cells in the four corner squares of a full grid, given as counts per corner."""
    cells = [
        make_cell((sq % 3) * 1000.0 + 500.0, (sq // 3) * 1000.0 + 500.0, i < n_live)
        for sq, n_live, n_dead in zip((0, 2, 6, 8), live, dead) for i in range(n_live + n_dead)
    ]
    p = DetectionParams(grid_mode=GridMode.FULL_GRID_3MM, dilution_factor=dilution)
    return CountingEngine.summarize(cells, make_calibration(p.grid_mode), p, (3000, 3000), viability_available=True)


@pytest.mark.parametrize("counts,flagged", [
    ([50, 51, 52, 56], []),      # MAD alone would flag 56, but Poisson noise at 50 cells is about 7
    ([50, 50, 50, 50], []),
    ([50, 50, 50, 500], [8]),    # MAD is 0 here, so the noise floor is what makes this visible
    ([20, 24, 22, 200], [8]),
    ([100, 100, 100, 0], [8]),
])
def test_3x3_outliers_need_more_than_poisson_noise(counts, flagged):
    s = summarize_3x3(counts)
    assert [q.index for q in s.per_square if q.is_outlier] == flagged
    assert any("outlier" in w for w in s.warnings) == bool(flagged)
    # Flagged, never dropped
    assert s.squares_counted == 4 and s.counted_area_mm2 == pytest.approx(4.0)
    assert s.concentration_per_ml == pytest.approx(sum(counts) / 4 * 1e4)


def test_3x3_statistics_all_use_the_same_squares():
    # The outlier square is mostly dead, so dropping it from one statistic only would show at once
    s = summarize_3x3(live=(50, 50, 50, 100), dead=(0, 0, 0, 400), dilution=2.0)
    used = [q for q in s.per_square if q.selected]
    assert [q.index for q in used if q.is_outlier] == [8] and len(used) == s.squares_counted == 4
    n = sum(q.total for q in used)
    assert (s.included_live, s.included_dead, s.included_total) == (250, 400, n) and n == 650
    assert s.viability_percent == pytest.approx(100 * 250 / 650, abs=0.01)
    assert s.concentration_per_ml == pytest.approx(n / (s.counted_area_mm2 * 0.1 * 1e-3) * 2.0, rel=1e-4)
    assert s.poisson_cv_percent == pytest.approx(100 / math.sqrt(n), abs=0.01)
    # A 95% Poisson interval on 650 cells is about +/- 7.7%, whether normal or exact
    assert s.concentration_ci95_low / s.concentration_per_ml == pytest.approx(1 - 1.96 / math.sqrt(n), abs=0.005)
    assert s.concentration_ci95_high / s.concentration_per_ml == pytest.approx(1 + 1.96 / math.sqrt(n), abs=0.005)


def test_zero_cells_report_the_exact_poisson_upper_limit():
    upper_cells = -math.log(0.025)  # P(0 cells | mean = 3.6889) = 2.5%
    one = CountingEngine.summarize([], make_calibration(GridMode.SINGLE_SQUARE_1MM), DetectionParams(dilution_factor=2.0), (1000, 1000))
    assert (one.included_total, one.concentration_per_ml, one.concentration_ci95_low) == (0, 0.0, 0.0)
    assert one.concentration_ci95_high == pytest.approx(upper_cells * 1e4 * 2.0, rel=1e-3)
    assert one.poisson_cv_percent == 0.0
    # Four empty squares are four times the evidence
    assert summarize_3x3([0, 0, 0, 0]).concentration_ci95_high == pytest.approx(upper_cells / 4 * 1e4, rel=1e-3)


def test_5x5_border_rule():
    cal = make_calibration(GridMode.CENTER_5X5_SUBSQUARES, ppm=0.7, origin=50.0)
    square = lambda u, v: CountingEngine.map_to_square(50.0 + 0.7 * u, 50.0 + 0.7 * v, cal)
    for i in range(5):  # top/left edges belong to the square, for every small square
        for j in range(5):
            assert square(200.0 * j, 200.0 * i) == 5 * i + j
    assert square(199.9, 0.0) == 0
    assert square(-0.1, 0.0) is None and square(0.0, -0.1) is None
    assert square(1000.0, 500.0) is None and square(500.0, 1000.0) is None


def draw_rulings(x_um, y_um, px_per_um, origin, size=900):
    """Flat-fielded luma with dark lines at the given positions."""
    luma = 1.0 + np.random.default_rng(0).normal(0.0, 0.008, (size, size))
    for v in x_um:
        c = int(round(origin[0] + v * px_per_um))
        luma[:, c - 1:c + 2] -= 0.22
    for v in y_um:
        r = int(round(origin[1] + v * px_per_um))
        luma[r - 1:r + 2, :] -= 0.22
    return luma.astype(np.float32)


def calibrate(luma, mode, chamber=ChamberType.NEUBAUER_IMPROVED):
    return GridDetector.analyze(luma, np.ones(luma.shape, bool), mode, chamber_type=chamber).calibration


@pytest.mark.parametrize("lines_um", [
    [0, 200, 400, 600, 800, 1000],
    [0, 200, 400, 600, 800],            # right/bottom border not detected
    [200, 400, 600, 800, 1000],         # left/top border not detected
    [0, 200, 400, 600, 800, 1000, 1200],  # a line outside the center square
    list(range(0, 1001, 50)),           # finest 0.05 mm rulings visible
    [0, 1000],                          # only the outer frame visible
])
def test_5x5_grid_calibration(lines_um):
    cal = calibrate(draw_rulings(lines_um, lines_um, 0.66, (120, 124)), GridMode.CENTER_5X5_SUBSQUARES)
    assert cal.auto_detected
    assert cal.px_per_micron == pytest.approx(0.66, rel=0.01)
    assert cal.grid_width_px == pytest.approx(660.0, rel=0.01)
    assert (cal.origin_x, cal.origin_y) == (pytest.approx(120.0, abs=4.0), pytest.approx(124.0, abs=4.0))


@pytest.mark.parametrize("chamber,x_step,y_step", [
    (ChamberType.NEUBAUER_IMPROVED, 250.0, 250.0),
    (ChamberType.MAKLER, 100.0, 100.0),
    (ChamberType.KOVA, 1000.0 / 3.0, 1000.0 / 3.0),
    (ChamberType.MALASSEZ, 250.0, 200.0),
    (ChamberType.MALASSEZ, 200.0, 250.0),
])
def test_chamber_specific_rulings_give_the_right_scale(chamber, x_step, y_step):
    x_um, y_um = np.arange(0, 1000.1, x_step), np.arange(0, 1000.1, y_step)
    cal = calibrate(draw_rulings(x_um, y_um, 0.7, (100, 100)), GridMode.SINGLE_SQUARE_1MM, chamber)
    assert cal.auto_detected
    assert cal.px_per_micron == pytest.approx(0.7, rel=0.015)


# ---- Partial grids and clipped fields of view ----


def crop_scenario(sc, x0, y0, size):
    """Square crop of a synthetic slide, with ground-truth positions moved along."""
    x0, y0 = int(round(x0)), int(round(y0))
    return sc.image.crop((x0, y0, x0 + size, y0 + size)), [(g.x - x0, g.y - y0) for g in sc.ground_truth]


def add_eyepiece(image, center=(0.5, 0.5), radius=0.475):
    """Darken everything outside a circle; center and radius are fractions of the image size."""
    a = np.asarray(image, dtype=np.float64)
    h, w = a.shape[:2]
    yy, xx = np.mgrid[:h, :w]
    r = np.hypot(xx / w - center[0], yy / h - center[1])
    v = (1.0 / (1.0 + np.exp((r - radius) * 55.0)))[..., None]
    return Image.fromarray((a * v + 5.0 * (1.0 - v)).astype(np.uint8))


def zoomed_slide(**kw):
    """One 1x1 mm square, 1152 px wide with 288 px sub-squares, holding 250 cells."""
    return generate_hemocytometer_image(
        width=1600, height=1600, num_live=200, num_dead=50, clump_pairs=4,
        cell_diameter_um_range=(9.0, 14.0), eyepiece_vignette=False, seed=21, **kw,
    )


def true_concentration(summary, calibration, truth):
    """cells/mL at 0.1 mm depth and no dilution, from the true cells inside the counted squares."""
    counted = {q.index for q in summary.per_square if q.selected}
    n = sum(CountingEngine.map_to_square(x, y, calibration) in counted for x, y in truth)
    return n / summary.counted_area_mm2 * 1e4


def test_cropped_10x_counts_complete_sub_squares():
    sc = zoomed_slide()
    # 3 x 3 complete sub-squares, about a third of the fourth row and column
    image, truth = crop_scenario(sc, sc.origin_x - 30, sc.origin_y - 30, 994)
    res = CellDetector.analyze_image(image, DetectionParams(dilution_factor=1.0))
    cal, s = res.calibration, res.summary
    assert cal.is_partial_grid and s.is_partial_grid
    assert cal.px_per_micron == pytest.approx(sc.px_per_micron, rel=0.01)
    assert cal.sub_square_area_mm2 == pytest.approx(0.0625)
    assert (cal.sub_square_origin_x % 288, cal.sub_square_origin_y % 288) == (pytest.approx(30, abs=4),) * 2
    assert s.squares_counted == 9 and s.counted_area_mm2 == pytest.approx(9 / 16)
    assert len(s.per_square) == cal.sub_grid_rows * cal.sub_grid_cols
    assert s.clipped_squares == len(s.per_square) - 9
    assert all(q.selected != q.is_clipped and q.is_clipped == (q.fov_coverage < 0.92) for q in s.per_square)
    assert s.concentration_per_ml == pytest.approx(s.included_total / (9 / 16 * 0.1 * 1e-3), rel=1e-4)
    assert s.concentration_per_ml == pytest.approx(true_concentration(s, cal, truth), rel=0.05)
    assert s.concentration_per_ml == pytest.approx(len(truth) * 1e4, rel=0.15)
    assert "Partial grid: counted 9 complete 0.25 mm sub-squares (0.56 mm²); clipped edges excluded." in s.warnings
    assert not any("Low cell density" in w for w in s.warnings)  # judged per mm^2, not per sub-square

    # Dividing by a full 1 mm^2, as before, loses a large share of the cells
    cal.is_partial_grid, cal.square_coverages = False, []
    before = CountingEngine.summarize(res.cells, cal, res.params, image.size)
    assert before.concentration_per_ml < 0.85 * len(truth) * 1e4


def test_10x_crop_showing_two_sub_squares_keeps_the_250_um_scale():
    sc = zoomed_slide()
    image, truth = crop_scenario(sc, sc.origin_x + 230, sc.origin_y + 230, 680)  # 288 / 680 = 0.42 of the view
    res = CellDetector.analyze_image(image, DetectionParams(dilution_factor=1.0))
    assert res.calibration.px_per_micron == pytest.approx(sc.px_per_micron, rel=0.01)
    assert res.calibration.is_partial_grid and res.summary.squares_counted == 4
    assert res.summary.concentration_per_ml == pytest.approx(true_concentration(res.summary, res.calibration, truth), rel=0.1)


@pytest.mark.parametrize("rotation", [0.0, 3.0])
def test_zoomed_eyepiece_view_skips_sub_squares_under_the_vignette(rotation):
    sc = zoomed_slide(rotation_deg=rotation)
    image, truth = crop_scenario(sc, 300, 300, 1000)
    res = CellDetector.analyze_image(add_eyepiece(image), DetectionParams(dilution_factor=1.0))
    cal, s = res.calibration, res.summary
    assert cal.is_partial_grid and s.squares_counted >= 4
    assert cal.fov_area_fraction == pytest.approx(math.pi * 0.47 ** 2, abs=0.04)
    assert s.concentration_per_ml == pytest.approx(true_concentration(s, cal, truth), rel=0.1)
    assert any("tilted" in w for w in s.warnings) == (rotation != 0.0)


@pytest.mark.parametrize("box", [
    (480, 0, 2000, 2000), (0, 0, 1520, 2000), (0, 480, 2000, 2000), (0, 0, 2000, 1520), (480, 480, 2000, 2000),
])
def test_square_cut_off_on_one_side_is_found_and_counted(box):
    """The first visible line is not the edge of the square when the edge is out of view."""
    sc = generate_hemocytometer_image(
        width=2000, height=2000, num_live=200, num_dead=50, clump_pairs=0,
        cell_diameter_um_range=(9.0, 14.0), eyepiece_vignette=False, seed=4,
    )
    res = CellDetector.analyze_image(sc.image.crop(box), DetectionParams(dilution_factor=1.0))
    assert res.calibration.origin_x == pytest.approx(sc.origin_x - box[0], abs=4)
    assert res.calibration.origin_y == pytest.approx(sc.origin_y - box[1], abs=4)
    assert res.summary.is_partial_grid and res.summary.squares_counted == (9 if box[0] and box[1] else 12)
    assert res.summary.concentration_per_ml == pytest.approx(len(sc.ground_truth) * 1e4, rel=0.15)


@pytest.mark.parametrize("x_um,y_um", [([0, 500], [0, 250, 500]), ([0, 250, 500], [0, 500])])
def test_zoomed_crop_with_a_missed_line_keeps_the_250_um_scale(x_um, y_um):
    cal = calibrate(draw_rulings(x_um, y_um, 1.4, (40, 60), size=840), GridMode.SINGLE_SQUARE_1MM)
    assert cal.px_per_micron == pytest.approx(1.4, rel=0.01) and cal.is_partial_grid


def test_makler_showing_only_its_1_mm_border_is_not_zoomed_in():
    cal = calibrate(draw_rulings([0, 1000], [0, 1000], 0.3, (300, 300)), GridMode.SINGLE_SQUARE_1MM, ChamberType.MAKLER)
    assert cal.px_per_micron == pytest.approx(0.3, rel=0.01) and not cal.is_partial_grid


def test_complete_slides_do_not_become_partial():
    for kw in ({"seed": 202}, {"seed": 404, "rotation_deg": 4.5, "illumination_gradient": 0.34}, {"seed": 303, "eyepiece_vignette": False}):
        s = (res := CellDetector.analyze_image(generate_hemocytometer_image(**kw).image)).summary
        assert not s.is_partial_grid and res.calibration.square_coverages[0] >= 0.92
        assert (s.squares_counted, s.clipped_squares) == (1, 0)
        # A corner lost to the eyepiece shrinks the area even when the square counts as complete
        assert s.counted_area_mm2 == pytest.approx(res.calibration.square_coverages[0], abs=1e-6)


@pytest.mark.parametrize("chamber,x_um,y_um,area", [
    (ChamberType.FUCHS_ROSENTHAL, 250.0, 250.0, 0.0625),
    (ChamberType.MAKLER, 100.0, 100.0, 0.01),
    (ChamberType.KOVA, 1000.0 / 3.0, 1000.0 / 3.0, 1.0 / 9.0),
    (ChamberType.MALASSEZ, 250.0, 200.0, 0.05),
    (ChamberType.MALASSEZ, 200.0, 250.0, 0.05),
])
def test_partial_grid_uses_each_chambers_own_ruling(chamber, x_um, y_um, area):
    luma = draw_rulings(np.arange(0, 701, x_um), np.arange(0, 701, y_um), 1.1, (40, 60), size=840)
    cal = calibrate(luma, GridMode.SINGLE_SQUARE_1MM, chamber)
    assert cal.is_partial_grid
    assert cal.px_per_micron == pytest.approx(1.1, rel=0.01)
    assert cal.sub_square_area_mm2 == pytest.approx(area)
    assert (cal.sub_square_step_x, cal.sub_square_step_y) == (pytest.approx(1.1 * x_um, rel=0.01), pytest.approx(1.1 * y_um, rel=0.01))
    assert cal.sub_square_origin_x <= 0 and cal.sub_square_origin_y <= 0
    # The first ruled line, at x = 40 and y = 60, falls on a lattice edge
    for line, origin, step in ((40, cal.sub_square_origin_x, cal.sub_square_step_x), (60, cal.sub_square_origin_y, cal.sub_square_step_y)):
        assert abs((line - origin) / step - round((line - origin) / step)) < 0.05


BURKER_CHAMBERS = [ChamberType.BURKER, ChamberType.BURKER_TURK]


def burker_lines(centers_um):
    """Real Burker rulings: 200 um squares separated by double lines 50 um apart."""
    return [c + side for c in centers_um for side in (-25.0, 25.0)]


@pytest.mark.parametrize("chamber", BURKER_CHAMBERS)
@pytest.mark.parametrize("px_per_um", [0.6, 0.7])
def test_burker_double_lines_give_the_right_scale(chamber, px_per_um):
    lines = burker_lines([0, 250, 500, 750, 1000])
    cal = calibrate(draw_rulings(lines, lines, px_per_um, (120, 124)), GridMode.SINGLE_SQUARE_1MM, chamber)
    assert cal.auto_detected and not cal.is_partial_grid
    assert cal.px_per_micron == pytest.approx(px_per_um, rel=0.015)
    # The 1 mm square runs between the middles of its double lines
    assert (cal.origin_x, cal.origin_y) == (pytest.approx(120.0, abs=4.0), pytest.approx(124.0, abs=4.0))


@pytest.mark.parametrize("chamber", BURKER_CHAMBERS)
def test_zoomed_burker_double_lines_give_250_um_sub_squares(chamber):
    lines = burker_lines([0, 250, 500])
    cal = calibrate(draw_rulings(lines, lines, 1.1, (60, 80), size=840), GridMode.SINGLE_SQUARE_1MM, chamber)
    assert cal.is_partial_grid
    assert cal.px_per_micron == pytest.approx(1.1, rel=0.015)
    assert cal.sub_square_area_mm2 == pytest.approx(0.0625)
    assert (cal.sub_square_step_x, cal.sub_square_step_y) == (pytest.approx(275.0, rel=0.015),) * 2
    # Pair middles, not single lines, fall on the lattice edges
    for middle, origin, step in ((60, cal.sub_square_origin_x, cal.sub_square_step_x), (80, cal.sub_square_origin_y, cal.sub_square_step_y)):
        assert abs((middle - origin) / step - round((middle - origin) / step)) < 0.03


def test_partial_grid_needs_a_known_scale():
    blank = np.ones((800, 800), np.float32)
    # The mask hides the right half, so any 1 mm square is clipped
    mask = np.zeros(blank.shape, bool)
    mask[:, :400] = True
    unknown = GridDetector.analyze(blank, mask, GridMode.SINGLE_SQUARE_1MM).calibration
    assert not unknown.is_partial_grid and not unknown.auto_detected
    manual = GridDetector.analyze(blank, mask, GridMode.SINGLE_SQUARE_1MM, manual_px_per_micron=0.7).calibration
    assert manual.is_partial_grid and manual.sub_square_step_x == pytest.approx(175.0)


def test_box_coverage_is_exact():
    mask = np.zeros((10, 10), bool)
    mask[:, :5] = True
    cov = lambda x, y, inv=1.0: GridDetector._box_coverages(mask, inv, np.array(x), np.array(y))
    assert cov([0.0, 5.0, 10.0], [0.0, 10.0]) == [1.0, 0.0]
    assert cov([2.5, 7.5], [1.0, 3.5]) == [0.5]
    assert cov([-5.0, 5.0], [-10.0, 10.0]) == [0.25]  # outside the image is not visible
    assert cov([20.0, 30.0], [0.0, 5.0]) == [0.0]
    assert cov([5.0, 15.0], [0.0, 20.0], inv=2.0) == [0.5]  # working mask at half resolution


def partial_calibration(coverages, rows, cols, origin=0.0):
    return GridCalibration(
        px_per_micron=1.0, grid_mode=GridMode.SINGLE_SQUARE_1MM, origin_x=0.0, origin_y=0.0,
        grid_width_px=1000.0, grid_height_px=1000.0, is_partial_grid=True, sub_grid_rows=rows, sub_grid_cols=cols,
        sub_square_area_mm2=0.0625, sub_square_origin_x=origin, sub_square_origin_y=origin,
        sub_square_step_x=250.0, sub_square_step_y=250.0, square_coverages=coverages,
    )


def test_partial_grid_math_borders_and_selection():
    cal = partial_calibration([1.0, 1.0, 0.4, 1.0, 1.0, 0.4], rows=2, cols=3, origin=-10.0)
    at = lambda x, y: CountingEngine.map_to_square(x, y, cal)
    assert (at(-10.0, -10.0), at(240.0, 0.0), at(239.9, 239.9), at(0.0, 240.0)) == (0, 1, 0, 3)
    assert at(-10.1, 0.0) is None and at(740.0, 0.0) is None and at(0.0, 490.0) is None

    def count(**kw):
        cells = [make_cell(100.0, 100.0)] * 12 + [make_cell(300.0, 100.0)] * 8 + [make_cell(600.0, 100.0)] * 5
        return CountingEngine.summarize(cells, cal, DetectionParams(dilution_factor=2.0, **kw), (640, 480))

    s = count()  # squares 3 and 4 are empty and still count toward the area
    assert (s.included_total, s.total_count, s.squares_counted, s.clipped_squares) == (20, 25, 4, 2)
    assert s.counted_area_mm2 == pytest.approx(0.25)
    assert s.concentration_per_ml == pytest.approx(20 / (0.25 * 0.1 * 1e-3) * 2.0)
    assert s.mean_per_large_square == pytest.approx(80.0)  # per 1x1 mm
    assert [(q.row, q.col) for q in s.per_square] == [(0, 0), (0, 1), (0, 2), (1, 0), (1, 1), (1, 2)]

    picked = count(selected_squares=[1, 2, 99])  # square 2 is clipped, 99 does not exist
    assert [q.index for q in picked.per_square if q.selected] == [1]
    assert picked.concentration_per_ml == pytest.approx(8 / (0.0625 * 0.1 * 1e-3) * 2.0)
    for not_a_choice in ([0, 2, 6, 8], [0, 4, 12, 20, 24], [2], []):
        assert count(selected_squares=not_a_choice).squares_counted == 4


@pytest.mark.parametrize("mode,clipped,requested,expected,area", [
    (GridMode.FULL_GRID_3MM, [], None, [0, 2, 6, 8], 4.0),
    (GridMode.FULL_GRID_3MM, [1, 4], None, [0, 2, 6, 8], 4.0),
    (GridMode.FULL_GRID_3MM, [2], None, [0, 6, 8], 3.0),
    (GridMode.FULL_GRID_3MM, [2, 8], None, [0, 6], 2.0),
    (GridMode.FULL_GRID_3MM, [0, 2, 8], None, [1, 3, 4, 5, 6, 7], 6.0),
    (GridMode.FULL_GRID_3MM, [0, 2, 6, 8], None, [1, 3, 4, 5, 7], 5.0),
    (GridMode.FULL_GRID_3MM, [0, 2, 6, 8], [3, 4], [3, 4], 2.0),
    (GridMode.FULL_GRID_3MM, [0], [0, 1], [0, 1], 1.5),          # picked by the user: only its visible half counts
    (GridMode.FULL_GRID_3MM, list(range(9)), None, [0, 2, 6, 8], 2.0),
    (GridMode.CENTER_5X5_SUBSQUARES, [0, 4], None, [12, 20, 24], 0.12),
    (GridMode.CENTER_5X5_SUBSQUARES, [0, 4, 20, 24], None, [i for i in range(25) if i not in (0, 4, 20, 24)], 0.84),
])
def test_clipped_squares_leave_the_default_selection(mode, clipped, requested, expected, area):
    n, step = mode.squares_per_side, mode.square_um
    cal = make_calibration(mode)
    cal.square_coverages = [0.5 if i in clipped else 1.0 for i in range(n * n)]
    density = 100  # cells per fully visible square
    cells = [
        make_cell((i % n + 0.5) * step, (i // n + 0.5) * step)
        for i in range(n * n) for _ in range(int(density * cal.square_coverages[i]))
    ]
    s = CountingEngine.summarize(cells, cal, DetectionParams(grid_mode=mode, selected_squares=requested, dilution_factor=1.0), (3000, 3000))
    assert [q.index for q in s.per_square if q.selected] == expected
    assert [q.index for q in s.per_square if q.is_clipped] == clipped and s.clipped_squares == len(clipped)
    assert s.counted_area_mm2 == pytest.approx(area)
    assert s.concentration_per_ml == pytest.approx(density / mode.square_area_mm2 * 1e4)
    default_hit = requested is None and set(clipped) & set(mode.default_selected_squares)
    assert any("Clipped grid" in w for w in s.warnings) == bool(default_hit or set(clipped) & set(expected))


def test_vignette_clipped_4x_grid_skips_clipped_corners():
    sc = generate_hemocytometer_image(
        width=1500, height=1500, grid_mode=GridMode.FULL_GRID_3MM, num_live=400, num_dead=80, clump_pairs=0,
        cell_diameter_um_range=(14.0, 19.0), eyepiece_vignette=False, blur_sigma=0.5, seed=5,
    )
    params = DetectionParams(grid_mode=sc.grid_mode, dilution_factor=1.0)

    def run(**eyepiece):
        res = CellDetector.analyze_image(add_eyepiece(sc.image, **eyepiece), params)
        s = res.summary
        assert (res.calibration.origin_x, res.calibration.origin_y) == (pytest.approx(sc.origin_x, abs=4),) * 2
        return s, [q.index for q in s.per_square if q.is_clipped], [q.index for q in s.per_square if q.selected]

    s, clipped, selected = run()
    assert (clipped, selected) == ([0, 2, 6, 8], [1, 3, 4, 5, 7])
    assert any("Clipped grid: square(s) [0, 2, 6, 8]" in w for w in s.warnings)

    # Off-center eyepiece: only the bottom-right corner is lost, the other three corners are enough
    s, clipped, selected = run(center=(0.4, 0.4), radius=0.56)
    assert (clipped, selected) == ([8], [0, 2, 6])

    # Narrow eyepiece hiding the outer lines of the grid: only the center square is complete
    s, clipped, selected = run(radius=0.42)
    assert (clipped, selected) == ([0, 2, 6, 8], [1, 3, 4, 5, 7])


def test_free_fov_area_excludes_dark_eyepiece_corners():
    kw = dict(num_live=60, num_dead=10, clump_pairs=0, seed=8)
    params = DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=0.6912, dilution_factor=1.0)
    full_mm2 = (960 / 691.2) ** 2
    rect = CellDetector.analyze_image(generate_hemocytometer_image(eyepiece_vignette=False, **kw).image, params)
    assert rect.calibration.fov_area_fraction == 1.0 and rect.summary.counted_area_mm2 == pytest.approx(full_mm2)

    circle = CellDetector.analyze_image(generate_hemocytometer_image(eyepiece_vignette=True, **kw).image, params)
    fraction = circle.calibration.fov_area_fraction
    assert fraction == pytest.approx(math.pi * 0.47 ** 2, abs=0.04)
    assert circle.summary.counted_area_mm2 == pytest.approx(full_mm2 * fraction)
    assert circle.summary.concentration_per_ml == pytest.approx(circle.summary.included_total / (full_mm2 * fraction) * 1e4, rel=1e-4)
    assert circle.summary.clipped_squares == 0


def test_partial_grid_survives_json_and_recompute():
    from server import app as server_mod
    sc = zoomed_slide()
    image, _ = crop_scenario(sc, sc.origin_x - 30, sc.origin_y - 30, 994)
    payload = json.loads(json.dumps(CellDetector.analyze_image(image).to_api_dict()))
    assert payload["calibration"]["is_partial_grid"] is True
    body = {k: payload[k] for k in ("image_width", "image_height", "cells", "calibration", "params")}
    for k in ("unexplained_pct", "occupied_pct", "viability_available"):
        body[k] = payload["summary"].get(k)
    again = TestClient(server_mod.app).post("/api/recompute", json=body)
    assert again.status_code == 200
    assert again.json()["summary"] == payload["summary"]


def recount(cells, **extra):
    """Summary from /api/recompute for cells in one 1x1 mm square at 1 px per um."""
    from server import app as server_mod
    cal = make_calibration(GridMode.SINGLE_SQUARE_1MM)
    body = json.loads(json.dumps({
        "image_width": 1000, "image_height": 1000, "cells": [c.to_dict() for c in cells],
        "calibration": {**cal.__dict__, "grid_mode": cal.grid_mode.value}, "params": {}, **extra,
    }))
    reply = TestClient(server_mod.app).post("/api/recompute", json=body)
    assert reply.status_code == 200, reply.text
    return reply.json()["summary"]


def stained_cells(n, diameter_um=12.0):
    cells = [make_cell(500.0, 500.0, i % 5 > 0) for i in range(n)]
    for cell in cells:
        cell.diameter_um, cell.value, cell.saturation = diameter_um, 0.6, 0.2
    return cells


@pytest.mark.parametrize("extra, range_status", [
    ({"unexplained_pct": 40.0, "occupied_pct": 60.0, "viability_available": False}, "saturated"),
    ({"unexplained_pct": 40.0, "occupied_pct": 60.0}, "saturated"),  # a client that does not send the flag
    ({"viability_available": False}, "optimal"),  # withheld for another reason, such as focus
])
def test_recompute_keeps_withheld_viability_off(extra, range_status):
    summary = recount(stained_cells(150), **extra)
    assert (summary["range_status"], summary["viability_available"]) == (range_status, False)
    assert (summary["viability_ci95_low"], summary["viability_ci95_high"]) == (None, None)
    assert "VIABILITY_UNAVAILABLE" in summary["warning_codes"]
    assert not any("no color" in w for w in summary["warnings"])  # the cells have color


def test_recompute_withholds_viability_when_counted_cells_fill_the_view():
    # 20 um cells cover 314 um2 each: 790 of them just under 25% of a square millimeter, 800 just over
    assert recount(stained_cells(790, 20.0), viability_available=True)["viability_available"] is True
    packed = recount(stained_cells(800, 20.0), viability_available=True)
    assert (packed["range_status"], packed["viability_available"]) == ("saturated", False)


def test_recompute_of_a_grayscale_photo_names_the_missing_color():
    cells = stained_cells(50)
    for cell in cells:
        cell.is_live, cell.saturation = True, 0.0
    summary = recount(cells, viability_available=False)
    assert summary["viability_available"] is False
    assert any("no color" in w for w in summary["warnings"])


# ---- Replicate pooling ----


def photo_summary(live, dead=0, viability_available=True, dilution=2.0):
    cells = [make_cell(500.0, 500.0, i < live) for i in range(live + dead)]
    return CountingEngine.summarize(
        cells, make_calibration(GridMode.SINGLE_SQUARE_1MM), DetectionParams(dilution_factor=dilution),
        (1000, 1000), viability_available=viability_available,
    )


def test_pool_replicates_math():
    pooled = pool_replicate_summaries([photo_summary(40, 10), photo_summary(50, 10), photo_summary(60, 10)], "HeLa")
    assert (pooled["sample_name"], pooled["photo_count"]) == ("HeLa", 3)
    assert (pooled["live"], pooled["dead"], pooled["total"]) == (150, 30, 180)
    assert pooled["viability_percent"] == pytest.approx(100 * 150 / 180, abs=0.01)
    # Photos hold 50, 60, 70 cells: mean 60, sample SD 10, each cell worth 2e4 cells/mL
    assert pooled["concentration_per_ml"] == pytest.approx(1.2e6)
    assert pooled["sd_per_ml"] == pytest.approx(2e5)
    assert pooled["cv_percent"] == pytest.approx(100 / 6, abs=0.01)
    # The photos differ more than counting noise explains: Student's t with 2 degrees of freedom
    half = 4.302653 * 2e5 / math.sqrt(3)
    assert half > 1.96 * 1.2e6 / math.sqrt(180)
    assert (pooled["ci95_low"], pooled["ci95_high"]) == (pytest.approx(1.2e6 - half), pytest.approx(1.2e6 + half))
    assert [p["total"] for p in pooled["per_photo"]] == [50, 60, 70]


def test_pool_replicates_ci_never_beats_poisson():
    pooled = pool_replicate_summaries([photo_summary(60)] * 3)  # equal by luck: still only 180 cells
    half = 1.96 * 1.2e6 / math.sqrt(180)
    assert pooled["sd_per_ml"] == 0.0
    assert (pooled["ci95_low"], pooled["ci95_high"]) == (pytest.approx(1.2e6 - half), pytest.approx(1.2e6 + half))


def test_pool_replicates_outliers_blanks_and_gray_photos():
    pooled = pool_replicate_summaries([photo_summary(n) for n in (50, 54, 52, 48, 200)])
    assert pooled["outlier_photos"] == [4]
    assert [p["is_outlier"] for p in pooled["per_photo"]] == [False] * 4 + [True]
    assert pooled["concentration_per_ml"] == pytest.approx(80.8 * 2e4)  # flagged, not dropped
    assert pooled["concentration_per_ml_without_outliers"] == pytest.approx(51 * 2e4)

    assert pool_replicate_summaries([photo_summary(0), photo_summary(40)])["concentration_per_ml"] == pytest.approx(4e5)

    single = pool_replicate_summaries([photo_summary(40)])
    assert single["sd_per_ml"] is None and single["cv_percent"] is None

    mixed = pool_replicate_summaries([photo_summary(30, 10), photo_summary(40, viability_available=False)])
    assert mixed["viability_available"] and mixed["viability_percent"] == pytest.approx(75.0)
    gray = pool_replicate_summaries([photo_summary(40, viability_available=False)] * 2)
    assert not gray["viability_available"] and gray["viability_percent"] is None

    with pytest.raises(ValueError):
        pool_replicate_summaries([])


# ---- CV Engine End-to-End Tests ----


def test_grayscale_image_has_no_viability():
    sc = generate_hemocytometer_image(width=768, height=768, num_live=20, num_dead=6, clump_pairs=0, seed=3)
    params = DetectionParams(grid_mode=sc.grid_mode)
    color = CellDetector.analyze_image(sc.image, params)
    assert color.summary.viability_available and color.summary.dead_count > 0

    gray = CellDetector.analyze_image(sc.image.convert("L"), params)
    assert gray.summary.total_count > 0
    assert gray.summary.viability_available is False
    assert any("Viability unavailable" in w for w in gray.summary.warnings)
    labels = {name: [r["label"] for r in csv.DictReader(io.StringIO(export_detections_csv(res.to_api_dict())))]
              for name, res in (("color", color), ("gray", gray))}
    assert set(labels["color"]) == {"live", "dead"} and set(labels["gray"]) == {""}
    # Recounting from the saved cells, as /api/recompute does, keeps the flag
    for res in (color, gray):
        again = CountingEngine.summarize(res.cells, res.calibration, params, sc.image.size)
        assert again.viability_available is res.summary.viability_available

    row = next(csv.DictReader(io.StringIO(export_summary_csv(gray.to_api_dict()))))
    assert (row["viability_percent"], row["live_count"], row["dead_count"]) == ("", "", "")
    assert int(row["total_count"]) == gray.summary.included_total
    assert export_pdf_report(gray.to_api_dict()).startswith(b"%PDF-")


def test_16_bit_grayscale_is_rescaled_not_clipped():
    sc = generate_hemocytometer_image(width=512, height=512, num_live=20, num_dead=6, clump_pairs=0, seed=3)
    gray = np.asarray(sc.image.convert("L"))
    deep = Image.fromarray(gray.astype(np.uint16) * 257)  # same picture over the full 16-bit range
    assert deep.mode.startswith("I")
    buf = io.BytesIO()
    deep.save(buf, format="PNG")
    for source in (deep, buf.getvalue()):
        out = np.asarray(load_image_rgb(source))[..., 0].astype(float)
        assert (out == 255).mean() < 0.01  # was: everything above 255 of 65535 turned white
        assert out.std() == pytest.approx(gray.std(), rel=0.25)
        assert np.corrcoef(out.ravel(), gray.ravel())[0, 1] > 0.99
    params = DetectionParams(grid_mode=sc.grid_mode)
    n8, n16 = (CellDetector.analyze_image(im, params).summary.total_count for im in (Image.fromarray(gray), deep))
    assert n8 > 0 and n16 == pytest.approx(n8, abs=2)


def test_one_colored_cell_makes_viability_available():
    rgb = np.full((300, 300, 3), 200, np.uint8)
    yy, xx = np.mgrid[:300, :300]
    rgb[np.hypot(xx - 150, yy - 150) < 8] = (60, 80, 150)
    params = DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=1.0)
    assert CellDetector.analyze_image(Image.fromarray(rgb), params).summary.viability_available


@pytest.mark.parametrize("size_um,seed", [((7.0, 9.0), 1), ((12.0, 19.0), 2)])
def test_live_diameter_matches_truth(size_um, seed):
    sc = generate_hemocytometer_image(cell_diameter_um_range=size_um, num_live=60, num_dead=0, clump_pairs=5, seed=seed)
    res = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode))
    ratios = []
    for g in sc.ground_truth:
        c = min(res.cells, key=lambda c: math.hypot(c.x - g.x, c.y - g.y))
        if math.hypot(c.x - g.x, c.y - g.y) < 0.5 * g.radius_px:
            ratios.append(c.diameter_um / (2 * g.radius_px / sc.px_per_micron))
    assert len(ratios) >= 0.75 * len(sc.ground_truth)  # small cells are not gated away
    assert np.median(ratios) == pytest.approx(1.0, abs=0.12)


def halo_cells(centers, size=400, radius=13.0):
    """Gray cells with a small bright core and a wide dark rim, as in Countess captures."""
    yy, xx = np.mgrid[:size, :size]
    img = np.full((size, size), 150.0)
    for x, y in centers:
        d = np.hypot(xx - x, yy - y) / radius
        img += 70.0 * np.exp(-((d / 0.45) ** 2)) - 65.0 * np.exp(-(((d - 0.9) / 0.22) ** 2))
    img += np.random.default_rng(0).normal(0.0, 1.5, img.shape)
    return Image.fromarray(np.clip(img, 0, 255).astype(np.uint8))


@pytest.mark.parametrize("gap,max_ghosts", [(25.0, 0), (28.0, 4), (31.0, 1)])
def test_ghosts_beside_halo_cells_are_bounded(gap, max_ghosts):
    """Known limit: a few ghosts remain in some gaps. Before outer-radius suppression: 7, 11 and 8."""
    centers = [(80.0, 80.0), (80.0 + gap, 80.0)]                                         # doublet
    centers += [(230.0, 80.0), (230.0 + gap, 80.0), (230.0 + gap / 2, 80.0 + 0.866 * gap)]  # triplet
    centers += [(80.0 + 0.8 * gap * i, 200.0 + 0.6 * gap * i) for i in range(4)]         # chain
    centers += [(300.0, 300.0)]                                                          # single
    params = DetectionParams(chamber_type=ChamberType.COUNTESS_3)
    res = CellDetector.analyze_image(halo_cells(centers), params)
    assert len(centers) <= len(res.cells) <= len(centers) + max_ghosts
    for x, y in centers:
        assert min(math.hypot(c.x - x, c.y - y) for c in res.cells) < 4.0


def test_blank_control_zero_false_positives():
    sc = generate_hemocytometer_image(num_live=0, num_dead=0, clump_pairs=0, num_debris=5, seed=101)
    res = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode))
    assert len(res.cells) == 0
    assert res.calibration.auto_detected is True
    assert abs(res.calibration.px_per_micron - sc.px_per_micron) / sc.px_per_micron < 0.03


def test_standard_10x_accuracy_and_viability():
    suite = build_benchmark_suite()
    sc = suite[1]  # 02_standard_10x_optimal
    res = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode))
    assert len(res.cells) >= 54 and len(res.cells) <= 62
    gt_viab = 100.0 * sum(g.is_live for g in sc.ground_truth) / len(sc.ground_truth)
    assert abs(res.summary.viability_percent - gt_viab) < 4.0
    assert res.quality.eyepiece_vignette_detected is True
    assert res.calibration.auto_detected is True


def test_clumped_doublets_watershed_splitting():
    suite = build_benchmark_suite()
    sc = suite[2]  # 03_clumped_doublets
    res_split = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode, split_clumps=True))
    assert len(res_split.cells) >= 62  # out of 70 with 14 touching pairs


def test_tilted_uneven_eyepiece_deskew():
    suite = build_benchmark_suite()
    sc = suite[3]  # 04_tilted_uneven_eyepiece (+4.5 deg)
    res = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode))
    assert abs(res.calibration.rotation_deg - sc.rotation_deg) < 1.2
    assert len(res.cells) >= 44


def test_perspective_warp_preserves_dimensions():
    sc = generate_hemocytometer_image(width=400, height=400, num_live=10, num_dead=2, eyepiece_vignette=False, seed=11)
    warped = perspective_warp_rgb(sc.image, [(20, 20), (380, 25), (375, 380), (25, 375)], output_size=(300, 300))
    assert warped.size == (300, 300)


def test_ghost_rules(monkeypatch):
    """Cells listed as (x, core contrast, outer radius in px) at 1 px/um."""
    def survivors(*cells):
        objs = [make_cell(x, 0.0, core_contrast=c) for x, c, _ in cells]
        monkeypatch.setattr(CellDetector, "_outer_radii", staticmethod(lambda *a: np.array([o for *_, o in cells])))
        kept = CellDetector._refine_live_cells(objs, np.ones((4, 4)), 1.0, 1.0, 1.0, DetectionParams())
        return sorted(c.x for c in kept)

    assert survivors((0, 0.5, 10), (6, 0.4, 10)) == [0]          # second hit inside the same cell
    assert survivors((0, 0.5, 10), (15, 0.1, 10)) == [0]         # faint hit beside a strong cell
    assert survivors((0, 0.5, 10), (15, 0.3, 10)) == [0, 15]     # real touching neighbor
    assert survivors((0, 0.5, 10), (40, 0.05, 10)) == [0, 40]    # faint but isolated
    assert survivors((0, 0.5, 10), (13, 0.4, 4.0)) == [0, 13]    # small real cell (6.7 um) beside a big one
    assert survivors((0, 0.5, 10), (40, 0.4, 3.0)) == [0]        # 5 um: below min_cell_diameter_um


def test_rim_fragments_never_remove_stained_cells():
    live = [make_cell(0.0, 0.0, outer_radius_px=10.0)]
    unstained_near, unstained_far = make_cell(14.0, 0.0), make_cell(16.0, 0.0)
    stained_near = make_cell(12.0, 0.0, is_live=False)
    kept = CellDetector._drop_rim_fragments([unstained_near, unstained_far, stained_near], live)
    assert kept == [unstained_far, stained_near]


# ---- Storage & Export Tests ----


def test_sqlite_store_crud(tmp_path: Path):
    db = SampleStore(tmp_path / "test.db")
    sc = generate_hemocytometer_image(width=512, height=512, num_live=12, num_dead=4, clump_pairs=1, seed=7)
    res = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode))
    saved = db.save_sample(res.to_api_dict(), name="HeLa-P4", project="AssayA", operator="JL")
    assert saved["name"] == "HeLa-P4"
    assert len(db.list_samples()) == 1
    assert len(db.list_samples(query="AssayA")) == 1
    assert len(db.list_samples(query="nonexistent")) == 0
    fetched = db.get_sample(saved["id"])
    assert fetched is not None
    assert fetched["analysis"]["summary"]["total_count"] == res.summary.total_count
    assert db.delete_sample(saved["id"]) is True
    assert db.get_sample(saved["id"]) is None


def test_csv_and_pdf_exports():
    sc = generate_hemocytometer_image(width=512, height=512, num_live=10, num_dead=3, clump_pairs=1, seed=19)
    res = CellDetector.analyze_image(sc.image, DetectionParams(grid_mode=sc.grid_mode))
    api_dict = res.to_api_dict()
    summary_csv = export_summary_csv(api_dict, sample_name="Test1", project="P1", operator="JL")
    assert "concentration_cells_per_ml" in summary_csv
    assert "Test1" in summary_csv

    det_csv = export_detections_csv(api_dict)
    assert "cell_id,x_px,y_px" in det_csv

    pdf_bytes = export_pdf_report(api_dict, image=sc.image, sample_name="Test1")
    assert pdf_bytes.startswith(b"%PDF-")
    assert len(pdf_bytes) > 2000


def small_analysis():
    """A result dictionary that exports need, without running the detector."""
    return {
        "summary": photo_summary(40, 10).to_dict(),
        "quality": {"focus_score": 50.0, "glare_ratio": 0.01, "illumination_uniformity": 0.9, "qc_status": "pass", "warnings": []},
        "calibration": make_calibration(GridMode.SINGLE_SQUARE_1MM).to_dict(),
        "cells": [make_cell(500.0, 500.0, lab_b=-7.5).to_dict()],
        "image_width": 1000, "image_height": 1000,
    }


def test_pdf_text_fields_are_not_parsed_as_markup(tmp_path: Path):
    secret = tmp_path / "secret.png"
    Image.new("RGB", (8, 8), (255, 0, 0)).save(secret)
    tag = f'<img src="{secret}" width="20" height="20"/>'
    analysis = small_analysis()
    assert b"/Subtype /Image" in export_pdf_report(analysis, image=Image.new("RGB", (64, 64)))  # the check can fail
    for text in (tag, "HEK <p5", "A & B </para>", "<b>unclosed"):
        analysis["quality"]["warnings"] = [text]
        pdf = export_pdf_report(analysis, sample_name=text, project=text, operator=text, notes=text)
        assert pdf.startswith(b"%PDF-") and b"/Subtype /Image" not in pdf


@pytest.mark.parametrize("text", ["=SUM(A1)", "+1+cmd|' /C calc'!A0", "-2+3", "@SUM(A1)", "\t=1", "\r=1"])
def test_csv_text_cannot_start_a_formula(text):
    single = next(csv.DictReader(io.StringIO(
        export_summary_csv(small_analysis(), sample_name=text, project=text, operator=text), newline="")))
    bulk = next(csv.DictReader(io.StringIO(
        export_bulk_summary_csv([{"sample_name": text, "notes": text, "summary": photo_summary(40).to_dict()}]), newline="")))
    for cell in (single["sample_name"], single["project"], single["operator"], bulk["sample_name"], bulk["notes"]):
        assert cell == "'" + text


def test_csv_keeps_negative_numbers_and_plain_text():
    detection = next(csv.DictReader(io.StringIO(export_detections_csv(small_analysis()))))
    assert float(detection["lab_b"]) == -7.5
    row = next(csv.DictReader(io.StringIO(export_summary_csv(small_analysis(), sample_name="HEK-293 = ok"))))
    assert row["sample_name"] == "HEK-293 = ok"


def test_bulk_csv_accepts_every_record_shape(tmp_path: Path):
    header = [
        "timestamp_utc", "sample_name", "project", "operator", "mode", "chamber_type", "chamber_depth_mm", "grid_mode",
        "dilution_factor", "squares_counted", "counted_area_mm2", "is_partial_grid", "included_total", "live_count",
        "dead_count", "viability_available", "viability_percent", "concentration_cells_per_ml",
        "viable_concentration_cells_per_ml", "ci95_low", "ci95_high", "cv_percent", "qc_status", "notes",
    ]
    summary = photo_summary(40, 10)
    gray = photo_summary(40, viability_available=False).to_dict()
    db = SampleStore(tmp_path / "bulk.db")
    analysis = {"summary": summary.to_dict(), "quality": {"qc_status": "pass"}, "image_width": 1, "image_height": 1}
    stored = db.get_sample(db.save_sample(analysis, name="Stored", project="P")["id"])
    tricky = 'say "hi", bye\nline 2'
    text = export_bulk_summary_csv([
        {"sample_name": tricky, "summary": summary.to_dict(), "notes": "ok, µL"},
        pool_replicate_summaries([summary, summary], "Pooled"),
        stored,
        {"sample_name": "Gray", "chamber_type": ChamberType.MAKLER, "summary": gray},
        {},
    ])
    assert text.count("\r\n") == 6  # RFC 4180 line endings; the embedded newline stays as it was
    rows = list(csv.reader(io.StringIO(text, newline="")))
    assert rows[0] == header and all(len(r) == len(header) for r in rows)
    nested, pooled, saved, gray_row, empty = (dict(zip(header, r)) for r in rows[1:])
    assert nested["sample_name"] == tricky and nested["notes"] == "ok, µL"
    for row, total in ((nested, "50"), (pooled, "100"), (saved, "50")):
        assert (row["included_total"], row["viability_percent"]) == (total, "80.0")
        assert float(row["concentration_cells_per_ml"]) == 1e6
        assert float(row["viable_concentration_cells_per_ml"]) == pytest.approx(8e5)
        assert float(row["ci95_low"]) < 1e6 < float(row["ci95_high"])
    assert (nested["live_count"], nested["dead_count"]) == ("40", "10")
    assert (saved["sample_name"], saved["project"], saved["cv_percent"], saved["qc_status"]) == ("Stored", "P", "14.14", "pass")
    assert (gray_row["chamber_type"], gray_row["included_total"]) == ("makler", "40")
    assert [gray_row[k] for k in ("live_count", "dead_count", "viability_percent", "viable_concentration_cells_per_ml")] == [""] * 4
    assert set(empty.values()) == {""}
    assert export_bulk_summary_csv([]).strip() == ",".join(header)


# ---- Benchmark Statistics Tests ----


@pytest.fixture
def benchmark(monkeypatch):
    monkeypatch.syspath_prepend(str(BENCHMARK_DIR))
    return importlib.import_module


def test_bland_altman_uses_the_exact_limit_error(benchmark):
    iso = benchmark("iso_validation")
    x = np.array([10.0, 20.0, 30.0, 40.0, 50.0, 60.0])
    ba = iso.bland_altman(1.2 * x + np.array([0.1, -0.1, 0.2, -0.2, 0.1, -0.1]), x)
    t = 2.5705818  # 97.5% quantile of Student's t with 5 degrees of freedom
    assert ba["loa_ci95_half_width"] == pytest.approx(t * ba["sd"] * math.sqrt(1 / 6 + 1.96 ** 2 / 10), rel=1e-6)
    assert ba["proportional_bias"]["detected"] and ba["proportional_bias"]["slope"] == pytest.approx(0.2 / 1.1, rel=0.02)
    assert ba["loa_low"] < ba["loa_empirical_low"] < ba["loa_empirical_high"] < ba["loa_high"]
    assert 0 < ba["shapiro_wilk"]["p"] <= 1
    constant = iso.bland_altman(x + 1.0, x)
    assert constant["shapiro_wilk"] is None and constant["proportional_bias"] is None


def test_cv_interval_covers_the_true_cv(benchmark):
    iso = benchmark("iso_validation")
    x = np.random.default_rng(0).normal(1.0, 0.15, (4000, 5))
    limits = np.array([iso.cv_ci95(v, 5) for v in x.std(1, ddof=1) / x.mean(1)])
    assert np.mean((limits[:, 0] <= 0.15) & (0.15 <= limits[:, 1])) == pytest.approx(0.95, abs=0.015)
    assert iso.cv_ci95(0.0, 5) == [0.0, 0.0]
    assert iso.cv_ci95(0.9, 5)[1] == math.inf  # five values this variable cannot bound the CV


def test_lin_ccc_uses_unbiased_moments(benchmark):
    x, y = np.array([1.0, 2.0, 4.0]), np.array([1.5, 2.0, 5.0])
    s = np.cov(x, y, ddof=1)
    expected = 2 * s[0, 1] / (s[0, 0] + s[1, 1] + (x.mean() - y.mean()) ** 2)
    assert float(benchmark("iso_validation").lin_ccc(x, y)) == pytest.approx(expected)


def test_deming_delta_is_configurable(benchmark):
    iso = benchmark("iso_validation")
    x, y = np.array([1.0, 2.0, 3.0, 4.0, 5.0]), np.array([1.3, 1.8, 3.4, 3.7, 5.3])
    ols = np.polyfit(x, y, 1)[0]
    assert float(iso.deming(x, y, 1e9)[0]) == pytest.approx(ols, rel=1e-6)  # all error in y: least squares
    assert float(iso.deming(x, y, 1.0)[0]) > ols
    assert iso.parse_deltas(["cytocount_vs_manual=0.25", "2"]) == {
        "cytocount_vs_countess": 2.0, "cytocount_vs_manual": 0.25, "countess_vs_manual": 2.0}
    for bad in ("0", "nan", "x", "other=1"):
        with pytest.raises(ValueError):
            iso.parse_deltas([bad])


def test_template_rows_are_never_reported_as_measurements(benchmark, tmp_path: Path, capsys):
    iso = benchmark("iso_validation")
    rows = iso.read_paired(BENCHMARK_DIR / "paired_comparison_template.csv")
    for i, row in enumerate(rows):
        row["sample_id"] = f"S{i}"  # renamed IDs must not hide made-up numbers
    assert iso.example_ids(rows) == [f"S{i}" for i in range(8)]
    renamed = tmp_path / "mine.csv"
    with open(renamed, "w", newline="") as fh:
        writer = csv.DictWriter(fh, iso.COLUMNS)
        writer.writeheader()
        writer.writerows({k: "" if v != v else v for k, v in row.items()} for row in rows)
    assert iso.main(["--paired-csv", str(renamed), "--output-dir", str(tmp_path)]) == 2
    assert "--allow-example" in capsys.readouterr().err and not list(tmp_path.glob("*_report.*"))

    assert iso.main(["--paired-csv", str(renamed), "--output-dir", str(tmp_path), "--allow-example", "--bootstrap", "100"]) == 0
    assert "fewer than 10" in capsys.readouterr().err
    report = json.loads((tmp_path / "mine_report.json").read_text())
    assert report["illustrative_example_data"] is True and len(report["warnings"]) == 6
    assert set(report["viability"]) == {"cytocount_vs_countess", "cytocount_vs_manual", "countess_vs_manual"}

    rows[0]["cytocount_conc"] += 1000.0
    assert "S0" not in iso.example_ids(rows)


def test_countess_design_choices_ignore_held_out_dates(benchmark):
    cv = benchmark("countess_validation")
    dev = {"split": "dev", "r": np.array([9.0, 12.0]), "size_um": np.array([12.0, 16.0])}
    held_out = {"split": "test", "r": np.array([90.0] * 9), "size_um": np.array([1.0] * 9)}
    assert cv.radius_scale([dev, held_out]) == pytest.approx(1.5)
    assert cv.dev_only([dev, held_out]) == [dev]
    with pytest.raises(ValueError):
        cv.radius_scale([held_out])
    assert cv.PRIMARY == "optical_scale" and cv.PX_PER_UM_OPTICAL == 1.1481


def test_countess_bland_altman_diagnostics(benchmark):
    cv = benchmark("countess_validation")
    rng, ref = np.random.default_rng(0), np.geomspace(50, 5000, 80)
    rows = lambda pct: [{"n_ref": x, "n_det": x * (1 + p / 100), "date": f"d{i % 8}"} for i, (x, p) in enumerate(zip(ref, pct))]
    even = cv.ba_diagnostics(rows(rng.normal(0, 3, 80)), n_boot=100)
    assert even["shapiro_p"] > 0.05 and even["breusch_pagan_p"] > 0.05 and even["proportional_bias_p"] > 0.05
    drifting = cv.ba_diagnostics(rows(10 * (np.log10(ref) - 2.7) + rng.normal(0, 1, 80)), n_boot=100)
    assert drifting["proportional_bias_slope_pp_per_decade"] == pytest.approx(10, abs=1)
    fanning = cv.ba_diagnostics(rows(rng.normal(0, 1, 80) * np.linspace(12, 0.5, 80)), n_boot=100)
    assert fanning["breusch_pagan_p"] < 0.01 and fanning["abs_residual_slope_pp_per_decade"] < 0


# ---- FastAPI Integration Tests ----


def test_fastapi_endpoints(tmp_path: Path, monkeypatch):
    from server import app as server_mod
    monkeypatch.setattr(server_mod, "store", SampleStore(tmp_path / "api.db"))
    client = TestClient(server_mod.app)

    assert client.get("/api/health").json()["status"] == "ok"
    assert client.get("/").status_code == 200

    demos = client.get("/api/demos").json()
    assert len(demos) == 8

    # Analyze a demo slide
    demo_res = client.post("/api/demos/02_standard_10x_optimal/analyze")
    assert demo_res.status_code == 200
    payload = demo_res.json()
    assert payload["summary"]["included_total"] > 45
    assert "image_b64" in payload
    assert "blue_map" in payload["debug_layers_b64"]

    # Recompute after toggling first cell
    cells = payload["cells"]
    cells[0]["is_live"] = not cells[0]["is_live"]
    recomp = client.post(
        "/api/recompute",
        json={
            "image_width": payload["image_width"],
            "image_height": payload["image_height"],
            "cells": cells,
            "calibration": payload["calibration"],
            "params": payload["params"],
        },
    )
    assert recomp.status_code == 200

    # Upload an image file
    sc = generate_hemocytometer_image(width=512, height=512, num_live=12, num_dead=4, clump_pairs=1, seed=55)
    buf = io.BytesIO()
    sc.image.save(buf, format="PNG")
    buf.seek(0)
    up = client.post("/api/analyze", files={"file": ("sample.png", buf, "image/png")})
    assert up.status_code == 200

    # Save & list sample
    saved = client.post("/api/samples", json={"name": "API-Sample", "analysis": payload}).json()
    assert len(client.get("/api/samples").json()) == 1
    assert client.delete(f"/api/samples/{saved['id']}").status_code == 200

    # Export PDF & CSV
    pdf_resp = client.post("/api/export/report.pdf", json={"analysis": payload, "image_b64": payload["image_b64"]})
    assert pdf_resp.status_code == 200
    assert pdf_resp.content.startswith(b"%PDF-")

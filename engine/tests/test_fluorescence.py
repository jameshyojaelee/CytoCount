"""Tests for multi-channel fluorescence analysis, plus validation against real Countess 3 FL captures.

Full validation report (all captures, tuning and held-out dates listed separately)::

    .venv/bin/python engine/tests/test_fluorescence.py

The capture folder is read-only and optional; set CYTOCOUNT_COUNTESS_DIR to use another location.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import struct
import sys
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pytest
from PIL import Image
from scipy.spatial import cKDTree

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cytocount import (
    DetectedCell,
    DetectionParams,
    FluorescenceChannelSpec,
    GridMode,
    analyze_brightfield_fluorescence,
    analyze_fluorescence_only,
    channel_preset,
    generate_synthetic_fluorescence,
)
from cytocount.fluorescence import estimate_background, load_fluorescence_image

PX_PER_UM = 1.147  # Countess 3: 2592 px across the 2.26 mm wide counting area


# ---- Helpers ----


def match_count(found: np.ndarray, truth: np.ndarray, max_distance: float) -> int:
    """One-to-one matches between two (N, 2) center arrays, closest pairs first."""
    if len(found) == 0 or len(truth) == 0:
        return 0
    near = cKDTree(found).sparse_distance_matrix(cKDTree(truth), max_distance, output_type="coo_matrix")
    used_a, used_b = set(), set()
    for _, a, b in sorted(zip(near.data, near.row, near.col)):
        if a not in used_a and b not in used_b:
            used_a.add(a)
            used_b.add(b)
    return len(used_a)


def centers(cells: Sequence[Any]) -> np.ndarray:
    return np.array([[c.x, c.y] for c in cells], dtype=float).reshape(-1, 2)


def phenotype_errors(result, synthetic) -> int:
    return sum(
        r.positive_channels != sorted(t.positive_channels, key=list(r.channels).index)
        for r, t in zip(result.cell_results, synthetic.ground_truth)
    )


# ---- Background ----


@pytest.mark.parametrize("shading", [0.0, 0.4])
def test_background_recovers_shading_and_noise(shading):
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 40}, shading=shading, background=100.0)
    bg = estimate_background(s.channels["GFP"], cell_radius_px=8.0)
    h, w = bg.field.shape
    yy, xx = np.mgrid[0:h, 0:w]
    radial = ((xx / w - 0.5) ** 2 + (yy / h - 0.5) ** 2) / 0.5
    expected = 100.0 * (1.0 + shading * (0.5 - radial))
    error = np.abs(bg.field - expected)[20:-20, 20:-20]
    assert np.median(error) < 2.5
    assert np.percentile(error, 95) < 8.0  # signals are 25-140, so cells are not absorbed
    assert bg.noise_sigma == pytest.approx(3.8, rel=0.15)  # 0.38 * sqrt(100)


# ---- Mode A: brightfield + fluorescence ----


def test_single_channel_transduction_efficiency():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 30, (): 50})
    r = analyze_brightfield_fluorescence(None, s.channels, cells=s.detected_cells(), cells_per_ml_per_count=2000)
    gfp = r.summary.channels["GFP"]
    assert phenotype_errors(r, s) == 0
    assert (gfp.positive_count, r.summary.total_count) == (30, 80)
    assert gfp.positive_percent == pytest.approx(37.5)
    assert gfp.positive_concentration_per_ml == pytest.approx(60_000)
    assert r.summary.total_concentration_per_ml == pytest.approx(160_000)
    assert r.summary.coexpression == []
    assert 25 < gfp.median_intensity < 140
    assert gfp.median_snr > 4 and gfp.threshold_is_auto


def test_dual_channel_coexpression_classes():
    counts = {("GFP",): 18, ("RFP",): 12, ("GFP", "RFP"): 9, (): 21}
    s = generate_synthetic_fluorescence(("GFP", "RFP"), counts, clump_pairs=12)
    r = analyze_brightfield_fluorescence(None, s.channels, cells=s.detected_cells())
    assert phenotype_errors(r, s) == 0
    assert {c.label: c.count for c in r.summary.coexpression} == {
        "GFP+ only": 18,
        "RFP+ only": 12,
        "GFP+RFP+ double positive": 9,
        "negative": 21,
    }
    assert sum(c.percent for c in r.summary.coexpression) == pytest.approx(100.0)
    assert r.summary.channels["GFP"].positive_count == 27
    assert r.summary.channels["GFP"].positive_concentration_per_ml is None  # no calibration given


def test_three_channels_16_bit():
    counts = {("CFP",): 8, ("CFP", "RFP"): 7, ("CFP", "GFP", "RFP"): 6, (): 15}
    s = generate_synthetic_fluorescence(("CFP", "GFP", "RFP"), counts, bit_depth=16)
    assert s.channels["CFP"].dtype == np.uint16
    r = analyze_brightfield_fluorescence(None, s.channels, cells=s.detected_cells())
    by_label = {c.label: c.count for c in r.summary.coexpression}
    assert phenotype_errors(r, s) == 0
    assert len(by_label) == 8 and sum(by_label.values()) == 36
    assert by_label["CFP+GFP+RFP+ triple positive"] == 6
    assert by_label["CFP+RFP+ double positive"] == 7
    assert by_label["GFP+ only"] == 0


def test_brightfield_detection_end_to_end():
    s = generate_synthetic_fluorescence(("GFP", "RFP"), clump_pairs=0)
    params = DetectionParams(
        grid_mode=GridMode.FREE_FOV,
        manual_px_per_micron=s.px_per_micron,
        enable_grid_suppression=False,
        dilution_factor=1.0,
    )
    r = analyze_brightfield_fluorescence(s.brightfield, s.channels, params=params)
    truth = s.ground_truth
    assert match_count(centers(r.cells), centers(truth), 6.0) >= 0.9 * len(truth)
    true_percent = 100.0 * sum("GFP" in t.positive_channels for t in truth) / len(truth)
    assert r.summary.channels["GFP"].positive_percent == pytest.approx(true_percent, abs=5.0)
    assert r.summary.total_concentration_per_ml == pytest.approx(r.brightfield.summary.concentration_per_ml)
    json.dumps(r.to_api_dict())


def test_blank_channel_has_no_positives():
    s = generate_synthetic_fluorescence(("GFP", "RFP"), {("GFP",): 20, (): 20})
    s.channels["RFP"] = np.full_like(s.channels["RFP"], 10)  # constant, zero noise
    r = analyze_brightfield_fluorescence(None, s.channels, cells=s.detected_cells())
    assert r.summary.channels["RFP"].positive_percent == 0.0
    assert r.summary.channels["GFP"].positive_count == 20

    noisy = generate_synthetic_fluorescence(("GFP",), {(): 60})
    assert analyze_brightfield_fluorescence(
        None, noisy.channels, cells=noisy.detected_cells()
    ).summary.channels["GFP"].positive_count == 0
    for image in (noisy.channels["GFP"], np.full((300, 300), 10, np.uint8), np.zeros((300, 300))):
        assert analyze_fluorescence_only({"DAPI": image}, px_per_micron=PX_PER_UM).summary.total_count == 0


def test_strong_shading_does_not_create_positives():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 15, (): 45}, shading=0.9, background=90.0)
    r = analyze_brightfield_fluorescence(None, s.channels, cells=s.detected_cells())
    assert any("uneven illumination" in w for w in r.summary.warnings)
    assert abs(r.summary.channels["GFP"].positive_count - 15) <= 1


def test_neighbour_glow_does_not_hide_a_positive_cell():
    """A dim positive ringed by bright cells: plain ring subtraction would call it negative."""
    yy, xx = np.mgrid[0:300, 0:300]
    rng = np.random.default_rng(0)
    img = 50.0 + rng.normal(size=xx.shape) * 2.5
    spots = [(150, 150, 20.0)] + [
        (150 + 21 * np.cos(a), 150 + 21 * np.sin(a), 120.0) for a in np.arange(6) * np.pi / 3
    ]
    cells = []
    for i, (x, y, level) in enumerate(spots):
        img[np.hypot(xx - x, yy - y) <= 9.5] += level
        cells.append(DetectedCell(i, x, y, 10.0, 17.0, 314.0, 1.0, 1.0, True, 1.0))
    image = np.clip(img, 0, 255).astype(np.uint8)
    # An outline larger than the cell pushes the ring onto the neighbours
    r = analyze_brightfield_fluorescence(None, {"GFP": image}, cells=cells)
    center = r.cell_results[0].channels["GFP"]
    assert center.local_snr < 4.0
    assert center.is_positive


def test_manual_threshold_and_histogram():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 30, (): 30})
    cells = s.detected_cells()
    spec = FluorescenceChannelSpec("GFP", "#22c55e", threshold=60.0)
    r = analyze_brightfield_fluorescence(None, [(spec, s.channels["GFP"])], cells=cells)
    gfp = r.summary.channels["GFP"]
    signals = np.array([c.channels["GFP"].signal for c in r.cell_results])
    assert gfp.threshold == 60.0 and not gfp.threshold_is_auto
    assert 0 < gfp.positive_count == int((signals > 60.0).sum()) < 30
    assert len(gfp.histogram.counts) == 32 and len(gfp.histogram.bin_edges) == 33
    assert sum(gfp.histogram.counts) == 60
    assert gfp.histogram.bin_edges[0] <= signals.min() and gfp.histogram.bin_edges[-1] >= signals.max()


def test_excluded_and_dead_cells_in_summary():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 20, (): 20})
    cells = s.detected_cells()
    positive = ["GFP" in t.positive_channels for t in s.ground_truth]
    first, second = [i for i, p in enumerate(positive) if p][:2]
    cells[first].is_included = False
    cells[second].is_live = False
    r = analyze_brightfield_fluorescence(None, s.channels, cells=cells)
    gfp = r.summary.channels["GFP"]
    assert (r.summary.total_count, r.summary.live_count) == (39, 38)
    assert (gfp.positive_count, gfp.positive_live_count) == (19, 18)
    assert gfp.live_positive_percent == pytest.approx(100.0 * 18 / 38)
    assert len(r.cell_results) == 40


def test_no_cells_gives_zeros():
    r = analyze_brightfield_fluorescence(None, {"GFP": np.full((200, 200), 20, np.uint8)}, cells=[])
    gfp = r.summary.channels["GFP"]
    assert (r.summary.total_count, gfp.positive_percent, sum(gfp.histogram.counts)) == (0, 0.0, 0)
    json.dumps(r.to_api_dict())


# ---- Detector radius contract, crowded fields & noise floor ----


def crowded_field(
    coverage: float, positive_fraction: float, detector_radii: bool = False, seed: int = 0
) -> Tuple[np.ndarray, List[DetectedCell], np.ndarray]:
    """Jittered hexagonal lattice of cells covering about ``coverage`` of a 500x500 field."""
    rng = np.random.default_rng(seed)
    size, radius = 500, 8.5
    pitch = np.sqrt(2 * np.pi * radius**2 / (np.sqrt(3) * coverage))
    yy, xx = np.mgrid[0:size, 0:size].astype(float)
    image = np.full((size, size), 45.0)
    cells, truth = [], []
    for row, y0 in enumerate(np.arange(0.6 * pitch, size - 0.4 * pitch, pitch * np.sqrt(3) / 2)):
        for x0 in np.arange(pitch * (0.6 + 0.5 * (row % 2)), size - 0.4 * pitch, pitch):
            x, y = x0 + rng.normal(scale=0.5), y0 + rng.normal(scale=0.5)
            positive = rng.random() < positive_fraction
            level = np.exp(rng.uniform(np.log(25), np.log(140))) if positive else 2.5
            window = np.s_[max(0, int(y) - 24) : int(y) + 25, max(0, int(x) - 24) : int(x) + 25]
            distance = np.hypot(xx[window] - x, yy[window] - y)
            image[window] += level / (1.0 + np.exp((distance - radius) / 1.1))
            cell = DetectedCell(len(cells) + 1, x, y, radius, 15.0, np.pi * radius**2, 1.0, 1.0, True, 1.0)
            if detector_radii:  # what CellDetector stores for live cells
                cell.radius_px, cell.outer_radius_px = 0.43 * radius, radius / 0.84
            cells.append(cell)
            truth.append(positive)
    image += rng.normal(size=image.shape) * 0.38 * np.sqrt(image)
    return np.clip(np.round(image), 0, 255).astype(np.uint8), cells, np.array(truth)


def test_background_ring_uses_outer_radius():
    """The detector reports the bright core as radius_px; the ring must still clear the whole cell."""
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 30, (): 10}, clump_pairs=0, shading=0.0)
    full = s.detected_cells()
    core = s.detected_cells()
    for c in core:
        c.radius_px, c.outer_radius_px = 0.43 * c.radius_px, c.radius_px

    def measure(cells):
        result = analyze_brightfield_fluorescence(None, s.channels, cells=cells)
        return [r.channels["GFP"] for r in result.cell_results], result

    expected, _ = measure(full)
    got, result = measure(core)
    assert got == expected
    assert max(abs(m.ring_background - 45.0) for m in got) < 3.0
    assert result.cell_results[0].radius_px == core[0].radius_px  # the reported radius is unchanged

    # Not measured (0 or None), or no larger than radius_px: radius_px is used
    for outer in (0.0, None, "same"):
        cells = s.detected_cells()
        for c in cells:
            c.outer_radius_px = c.radius_px if outer == "same" else outer
        assert measure(cells)[0] == expected


def test_detected_cells_have_clean_background_rings():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 40}, clump_pairs=0, shading=0.0)
    params = DetectionParams(
        grid_mode=GridMode.FREE_FOV, manual_px_per_micron=s.px_per_micron, enable_grid_suppression=False
    )
    r = analyze_brightfield_fluorescence(s.brightfield, s.channels, params=params)
    assert len(r.cells) >= 36
    assert np.median([c.channels["GFP"].ring_background for c in r.cell_results]) == pytest.approx(45.0, abs=3.0)


@pytest.mark.parametrize("detector_radii", [False, True])
@pytest.mark.parametrize("coverage", [0.7, 0.8, 0.88])
def test_crowded_positive_field_keeps_its_positives(coverage, detector_radii):
    image, cells, truth = crowded_field(coverage, 0.95, detector_radii)
    r = analyze_brightfield_fluorescence(None, {"GFP": image}, cells=cells)
    gfp = r.summary.channels["GFP"]
    assert gfp.positive_percent == pytest.approx(100.0 * truth.mean(), abs=3.0)
    assert gfp.noise_sigma < 4.5  # true noise is 2.5; glow from neighbors is not noise
    assert any("Crowded field" in w for w in r.summary.warnings)


@pytest.mark.parametrize("detector_radii", [False, True])
@pytest.mark.parametrize("positive_fraction", [0.0, 0.5])
def test_crowded_field_does_not_invent_positives(positive_fraction, detector_radii):
    image, cells, truth = crowded_field(0.8, positive_fraction, detector_radii)
    r = analyze_brightfield_fluorescence(None, {"GFP": image}, cells=cells)
    calls = np.array([c.channels["GFP"].is_positive for c in r.cell_results])
    assert calls[~truth].mean() <= 0.02
    assert calls[truth].sum() >= 0.97 * truth.sum()
    assert r.summary.channels["GFP"].noise_sigma == pytest.approx(2.55, rel=0.15)


def test_sparse_field_has_no_crowding_warning():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 30, (): 30})
    r = analyze_brightfield_fluorescence(None, s.channels, cells=s.detected_cells())
    assert r.summary.warnings == []


def test_nonpositive_auto_threshold_warns():
    s = generate_synthetic_fluorescence(("GFP",), {(): 20})
    spec = FluorescenceChannelSpec("GFP", "#22c55e", auto_threshold_sigma=0.0, min_snr=0.0)
    r = analyze_brightfield_fluorescence(None, [(spec, s.channels["GFP"])], cells=s.detected_cells())
    assert any("auto threshold is 0" in w for w in r.summary.warnings)


def test_noise_free_images_do_not_call_unstained_cells_positive():
    s = generate_synthetic_fluorescence(
        ("GFP",), {("GFP",): 15, (): 25}, clump_pairs=0, bit_depth=16,
        noise_scale=0.0, autofluorescence=1.0, shading=0.0, num_debris=0,
    )  # fmt: skip
    image = s.channels["GFP"]
    # Same picture as 16-bit, 12-bit data in uint16, 8-bit and float
    for version in (image, image >> 4, (image / 257).round().astype(np.uint8), image / 65535.0):
        r = analyze_brightfield_fluorescence(None, {"GFP": version}, cells=s.detected_cells())
        assert phenotype_errors(r, s) == 0


def test_noise_floor_does_not_hide_dim_cells_of_a_16_bit_camera():
    """Background 400 and noise 5 counts: 60 counts is a 12 sigma cell, though only 0.2 on an 8-bit scale."""
    rng = np.random.default_rng(3)
    yy, xx = np.mgrid[0:300, 0:300]
    image = 400.0 + rng.normal(size=xx.shape) * 5.0
    cells = []
    for i, (x, y) in enumerate((x, y) for y in range(40, 280, 55) for x in range(40, 280, 55)):
        image[np.hypot(xx - x, yy - y) <= 9] += 8000.0 if i == 0 else 60.0 * (i % 2)
        cells.append(DetectedCell(i, x, y, 9.0, 15.0, 254.0, 1.0, 1.0, True, 1.0))
    r = analyze_brightfield_fluorescence(None, {"GFP": image.round().astype(np.uint16)}, cells=cells)
    assert r.summary.channels["GFP"].noise_sigma == pytest.approx(5.0, rel=0.15)
    assert [c.channels["GFP"].is_positive for c in r.cell_results] == [i == 0 or i % 2 == 1 for i in range(len(cells))]


# ---- Mode B: fluorescence only ----


@pytest.mark.parametrize("seed", [1, 2, 3])
def test_fluorescence_only_counts_and_splits_clumps(seed):
    s = generate_synthetic_fluorescence(("DAPI",), {("DAPI",): 60}, clump_pairs=20, seed=seed)
    r = analyze_fluorescence_only(s.channels, px_per_micron=s.px_per_micron)
    matched = match_count(centers(r.cells), centers(s.ground_truth), 6.0)
    # 40 of 60 cells touch a neighbor; over 18 other seeds 56-60 were found and none were invented
    assert matched >= 56 and len(r.cells) <= 60
    assert sum(c.was_clump_split for c in r.cells) >= 32  # each fused pair loses two
    assert r.summary.channels["DAPI"].positive_percent >= 98.0
    assert np.median([c.diameter_um for c in r.cells]) == pytest.approx(15.0, abs=2.0)

    merged = analyze_fluorescence_only(
        s.channels, params=DetectionParams(split_clumps=False), px_per_micron=s.px_per_micron
    )
    assert len(merged.cells) < 50


def test_wide_saturated_cell_is_not_split():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 30}, clump_pairs=0, seed=5)
    image = s.channels["GFP"].astype(float)
    yy, xx = np.mgrid[0 : image.shape[0], 0 : image.shape[1]]
    spots = [(x, y) for y in range(40, 680, 40) for x in range(40, 880, 40)]
    clearance = [min(np.hypot(c.x - x, c.y - y) for c in s.ground_truth) for x, y in spots]
    x, y = spots[int(np.argmax(clearance))]
    distance = np.hypot(xx - x, yy - y)
    image += 400.0 / (1.0 + np.exp(np.clip((distance - 14.0) / 2.0, -40, 40)))  # 24 um, clipped top
    r = analyze_fluorescence_only({"GFP": np.clip(image, 0, 255).astype(np.uint8)}, px_per_micron=PX_PER_UM)
    assert sum(np.hypot(c.x - x, c.y - y) < 20 for c in r.cells) == 1
    assert len(r.cells) == 31


def test_fluorescence_only_merges_channels():
    counts = {("GFP",): 15, ("RFP",): 12, ("GFP", "RFP"): 8}
    s = generate_synthetic_fluorescence(("GFP", "RFP"), counts, clump_pairs=0)
    r = analyze_fluorescence_only(s.channels, px_per_micron=s.px_per_micron)
    assert {c.label: c.count for c in r.summary.coexpression} == {
        "GFP+ only": 15,
        "RFP+ only": 12,
        "GFP+RFP+ double positive": 8,
        "negative": 0,
    }
    # With one detection channel the denominator is the cells labeled in that channel
    gfp_only = analyze_fluorescence_only(s.channels, px_per_micron=s.px_per_micron, detection_channel="gfp")
    assert gfp_only.summary.total_count == 23
    assert gfp_only.summary.channels["RFP"].positive_count == 8


def test_fluorescence_only_concentration():
    s = generate_synthetic_fluorescence(("GFP",), {("GFP",): 30}, clump_pairs=0)
    calibrated = analyze_fluorescence_only(
        s.channels, params=DetectionParams(dilution_factor=2.0), px_per_micron=s.px_per_micron
    ).summary
    area_mm2 = (900 / s.px_per_micron / 1000) * (700 / s.px_per_micron / 1000)
    expected = 2.0 * calibrated.total_count / (area_mm2 * 0.1 / 1000)
    assert calibrated.total_concentration_per_ml == pytest.approx(expected)
    uncalibrated = analyze_fluorescence_only(s.channels).summary
    assert uncalibrated.total_concentration_per_ml is None
    assert any("calibration" in w for w in uncalibrated.warnings)


# ---- Input handling ----


def test_image_loading_keeps_bit_depth():
    data = (np.arange(64 * 64, dtype=np.uint16) * 15).reshape(64, 64)
    buffer = io.BytesIO()
    Image.fromarray(data).save(buffer, format="TIFF")
    np.testing.assert_array_equal(load_fluorescence_image(buffer.getvalue()), data)
    rgb = np.zeros((64, 64, 3), np.uint8)
    rgb[..., 1] = 77  # pseudo-colored green export
    assert load_fluorescence_image(Image.fromarray(rgb)).max() == 77


def white_is_zero_tiff(displayed: np.ndarray) -> bytes:
    """Little-endian grayscale TIFF with PhotometricInterpretation 0; Pillow cannot write 16-bit ones."""
    top = np.iinfo(displayed.dtype).max
    data = (top - displayed).astype(displayed.dtype.newbyteorder("<")).tobytes()
    height, width = displayed.shape
    tags = [(256, width), (257, height), (258, 8 * displayed.dtype.itemsize), (259, 1), (262, 0),
            (273, 0), (277, 1), (278, height), (279, len(data))]  # fmt: skip
    offset = 8 + 2 + 12 * len(tags) + 4
    ifd = b"".join(struct.pack("<HHII", t, 4, 1, offset if t == 273 else v) for t, v in tags)
    return struct.pack("<2sHI", b"II", 42, 8) + struct.pack("<H", len(tags)) + ifd + struct.pack("<I", 0) + data


@pytest.mark.parametrize("dtype", [np.uint8, np.uint16])
def test_white_is_zero_tiff_is_inverted_once(dtype):
    displayed = (np.arange(64 * 64) * 15 % (np.iinfo(dtype).max + 1)).reshape(64, 64).astype(dtype)
    tiff = white_is_zero_tiff(displayed)
    with Image.open(io.BytesIO(tiff)) as img:
        assert img.tag_v2[262] == 0
        np.testing.assert_array_equal(load_fluorescence_image(img), displayed)
    loaded = load_fluorescence_image(tiff)
    assert loaded.dtype == dtype
    np.testing.assert_array_equal(loaded, displayed)


def test_presets_and_invalid_input():
    assert channel_preset("Texas Red").name == "TexasRed"
    assert channel_preset("mcherry").name == "mCherry"
    assert channel_preset("Hoechst").name == "DAPI"
    assert channel_preset("Cy5").name == "Cy5"
    img = np.full((100, 100), 10, np.uint8)
    with pytest.raises(ValueError, match="differ in size"):
        analyze_fluorescence_only({"GFP": img, "RFP": img[:50]})
    with pytest.raises(ValueError, match="unique"):
        analyze_fluorescence_only([("GFP", img), ("gfp", img)])
    with pytest.raises(ValueError, match="1-3"):
        analyze_fluorescence_only({})
    with pytest.raises(ValueError, match="not one of"):
        analyze_fluorescence_only({"GFP": img}, detection_channel="RFP")
    with pytest.raises(ValueError, match="Provide a brightfield"):
        analyze_brightfield_fluorescence(None, {"GFP": img})
    with pytest.raises(ValueError, match="aligned"):
        analyze_brightfield_fluorescence(Image.new("RGB", (200, 200), "gray"), {"GFP": img})


# ---- Validation against Countess 3 FL ----
#
# Countess is a reference method, not ground truth. Its per-cell call is IsFluorescent[k], where k is
# the cube's FluorescentIndex. Manual brightness gates (IsValid) are ignored on both sides.

_COUNTESS_ENV = os.environ.get("CYTOCOUNT_COUNTESS_DIR", "").strip()
COUNTESS_DIR = Path(_COUNTESS_ENV)
# Dates used to choose the background blend; every other date is held out
TUNING_DATES = {
    "2026-09-14", "2026-09-29", "2026-10-07", "2026-10-16", "2026-10-21", "2026-10-26",
    "2026-10-30", "2026-11-04", "2026-11-14", "2026-11-18", "2026-11-22", "2026-12-03",
}  # fmt: skip


def countess_captures() -> List[Path]:
    """Cloud.json files with their images on disk, without duplicate copies or iCloud placeholders."""
    paths = [p for p in sorted(COUNTESS_DIR.rglob("*_Cloud.json")) if p.stat().st_blocks > 0]
    with ThreadPoolExecutor(8) as pool:
        digests = list(pool.map(lambda p: hashlib.md5(p.read_bytes()).hexdigest(), paths))
    return [p for i, p in enumerate(paths) if digests[i] not in digests[:i]]


def capture_date(path: Path) -> str:
    return path.parent.name[:10]


def _countess_cells(entries: Sequence[Dict[str, Any]]) -> List[DetectedCell]:
    return [
        DetectedCell(
            id=i,
            x=c["PosX"],
            y=c["PosY"],
            radius_px=(c["RadiusMajor"] + c["RadiusMinor"]) / 2.0,
            diameter_um=c["Size"],
            area_px=float(np.pi * c["RadiusMajor"] * c["RadiusMinor"]),
            circularity=c["Circularity"] / 100.0,
            solidity=1.0,
            is_live=bool(c["IsAlive"]),
            confidence=1.0,
        )
        for i, c in enumerate(entries)
    ]


def compare_capture(path: Path) -> List[Dict[str, Any]]:
    """Compare our calls with Countess, one row per channel. Empty for captures without fluorescence."""
    data = {c["CellType"]: c for c in json.loads(path.read_text())["CellTypeResults"]}
    cubes = [c for c in data.values() if c["Cube"]]
    images = {c["Cube"]["Name"]: str(path).replace("_Cloud.json", f"_{c['Cube']['Name']}.tiff") for c in cubes}
    if not cubes or any(Path(p).stat().st_blocks == 0 for p in images.values()):
        return []
    rows: List[Dict[str, Any]] = []
    base = {"capture": path.parent.name, "date": capture_date(path)}

    if "Brightfield" in data:  # Mode A on the cells Countess found, so only the calls are compared
        entries = data["Brightfield"]["Cells"]
        result = analyze_brightfield_fluorescence(None, images, cells=_countess_cells(entries))
        calls = {}
        for cube in cubes:
            name = cube["Cube"]["Name"]
            ours = np.array([r.channels[name].is_positive for r in result.cell_results], dtype=bool)
            theirs = np.array([c["IsFluorescent"][cube["FluorescentIndex"]] for c in entries], dtype=bool)
            calls[name] = (ours, theirs)
        if len(calls) == 2:
            calls["double"] = tuple(np.logical_and(*pair) for pair in zip(*calls.values()))
        for name, (ours, theirs) in calls.items():
            rows.append(
                dict(base, mode="A", channel=name, n=len(ours), ours=100 * ours.mean(), ref=100 * theirs.mean(),
                     tp=int((ours & theirs).sum()), fp=int((ours & ~theirs).sum()), fn=int((~ours & theirs).sum()))
            )  # fmt: skip
    else:  # Fluorescence-only protocol: compare Mode B segmentation with Countess objects
        for cube in cubes:
            name = cube["Cube"]["Name"]
            found = centers(analyze_fluorescence_only({name: images[name]}, px_per_micron=PX_PER_UM).cells)
            ref = _countess_cells(cube["Cells"])
            in_range = [c for c in ref if c.diameter_um >= DetectionParams().min_cell_diameter_um]
            tp = match_count(found, centers(ref), 10.0)
            hit = match_count(found, centers(in_range), 10.0)
            rows.append(
                dict(base, mode="B", channel=name, n=len(ref), found=len(found), ref_sized=len(in_range),
                     precision=tp / max(1, len(found)), recall=hit / max(1, len(in_range)))
            )  # fmt: skip
    return rows


def concordance(rows: Sequence[Dict[str, Any]]) -> Dict[str, float]:
    ours = np.array([r["ours"] for r in rows])
    ref = np.array([r["ref"] for r in rows])
    tp, fp, fn = (sum(r[k] for r in rows) for k in ("tp", "fp", "fn"))
    return {
        "channels": len(rows),
        "cells": sum(r["n"] for r in rows),
        "f1": 2 * tp / max(1, 2 * tp + fp + fn),
        "precision": tp / max(1, tp + fp),
        "recall": tp / max(1, tp + fn),
        "mae_pp": float(np.abs(ours - ref).mean()),
        "bias_pp": float((ours - ref).mean()),
        "max_error_pp": float(np.abs(ours - ref).max()),
        # Agreement with the identity line, not the square of a correlation
        "r2": 1.0 - float(((ours - ref) ** 2).sum() / ((ref - ref.mean()) ** 2).sum()),
    }


@pytest.mark.skipif(not _COUNTESS_ENV or not COUNTESS_DIR.is_dir(), reason="Countess captures not available (set CYTOCOUNT_COUNTESS_DIR)")
def test_agreement_with_countess_on_held_out_dates():
    by_date: Dict[str, List[Path]] = {}
    for path in COUNTESS_DIR.rglob("*_Cloud.json"):
        if path.stat().st_blocks > 0 and capture_date(path) not in TUNING_DATES:
            by_date.setdefault(capture_date(path), []).append(path)
    # Up to two captures per date, from both ends of the day
    picked = [p for paths in by_date.values() for p in sorted({min(paths), max(paths)})]
    with ThreadPoolExecutor(4) as pool:
        rows = [r for rs in pool.map(compare_capture, picked) for r in rs]
    rows = [r for r in rows if r["mode"] == "A" and r["channel"] != "double"]
    if len(rows) < 15:
        pytest.skip("fewer than 15 fluorescence images are on disk")
    stats = concordance(rows)
    print(stats)
    assert stats["f1"] > 0.92
    assert stats["mae_pp"] < 6.0
    assert stats["r2"] > 0.93


def main(out: Optional[str] = None) -> None:
    if not _COUNTESS_ENV or not COUNTESS_DIR.is_dir():
        raise SystemExit("Set CYTOCOUNT_COUNTESS_DIR to the Countess captures directory to run this report.")
    captures = countess_captures()
    with ProcessPoolExecutor(6) as pool:
        rows = [r for rs in pool.map(compare_capture, captures) for r in rs]
    if out:
        Path(out).write_text(json.dumps(rows, indent=1))
    calls = [r for r in rows if r["mode"] == "A"]
    single = [r for r in calls if r["channel"] != "double"]
    held = [r for r in single if r["date"] not in TUNING_DATES]
    groups: List[Tuple[str, List[Dict[str, Any]]]] = [
        ("held-out dates", held),
        ("tuning dates", [r for r in single if r["date"] in TUNING_DATES]),
        ("held-out CFP", [r for r in held if r["channel"] == "CFP"]),
        ("held-out GFP", [r for r in held if r["channel"] == "GFP"]),
        ("held-out RFP", [r for r in held if r["channel"] == "RFP"]),
        ("held-out CFP+ and GFP+/RFP+", [r for r in calls if r["channel"] == "double" and r["date"] not in TUNING_DATES]),
    ]
    for label, group in groups:
        n_captures = len({r["capture"] for r in group})
        print(label, f"({n_captures} captures)", {k: round(v, 4) for k, v in concordance(group).items()})
    print("largest held-out differences:")
    for r in sorted(held, key=lambda r: -abs(r["ours"] - r["ref"]))[:8]:
        print(f"  {r['capture']} {r['channel']} n={r['n']} ours {r['ours']:.1f}% Countess {r['ref']:.1f}%")
    print("Mode B vs Countess fluorescence-only captures:")
    for r in rows:
        if r["mode"] == "B":
            print(f"  {r['capture']} {r['channel']} found {r['found']} Countess {r['n']} ({r['ref_sized']} >= 6 um) "
                  f"precision {r['precision']:.3f} recall {r['recall']:.3f}")  # fmt: skip


if __name__ == "__main__":
    main(*sys.argv[1:2])

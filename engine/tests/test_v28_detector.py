"""CytoCount v2.8 detector: noise floor, crowding without a count, shared focus score, defocus and sample types."""

from __future__ import annotations

import json
import math
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np
import pytest
from PIL import Image
from scipy.optimize import linear_sum_assignment

from cytocount import CellDetector, ChamberType, CountingEngine, DetectedCell, DetectionParams, GridCalibration, GridMode
from cytocount import detector as detector_module
from cytocount.models import WARNING_CODES
from cytocount.preprocessing import ImagePreprocessor

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT / "engine" / "benchmarks") not in sys.path:
    sys.path.insert(0, str(ROOT / "engine" / "benchmarks"))
from wave_simulator import WaveSimConfig, simulate_wave_slide  # noqa: E402

IMAGES = ROOT / "contract" / "images"
FIXTURES = {f["id"]: f for f in json.loads((IMAGES / "manifest.json").read_text(encoding="utf-8"))["fixtures"]}
PBMC = dict(cell_profile="pbmc_mixed", expected_diameter_um=7.5, min_cell_diameter_um=4.0, max_cell_diameter_um=24.0)
# Focus scores of web/engine/cv-core.js at v2.7.2, for machines without Node.js
JS_FOCUS = {"02_standard_10x": 62.17, "06_blurred_defocus": 0.05, "07_small_7_9um": 27.29}


def analyze(fixture: str, **params):
    entry = FIXTURES[fixture]
    return CellDetector.analyze_image(
        str(IMAGES / entry["filename"]), params=DetectionParams.from_dict({**entry["params"], **params})
    )


def wave(**config):
    """A slide rendered with wave optics, and the parameters to analyze it."""
    sim = simulate_wave_slide(WaveSimConfig(**{**dict(width=512, height=512, px_per_micron=1.0, seed=2899), **config}))
    return sim, DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=sim.px_per_micron)


def matched(truth, cells) -> set:
    """Indices of the true cells (x, y, radius) that got a detection of their own."""
    if not truth or not cells:
        return set()
    cost = np.array([[math.hypot(x - c.x, y - c.y) for c in cells] for x, y, _ in truth])
    limit = np.array([max(6.5, 1.25 * r) for _, _, r in truth])[:, None]
    cost = np.where(cost <= limit, cost, 1e6)
    return {int(i) for i, j in zip(*linear_sum_assignment(cost)) if cost[i, j] < 1e5}


def recall(truth, cells, keep) -> float:
    wanted = [i for i, t in enumerate(truth) if keep(t[2])]
    return len(matched(truth, cells) & set(wanted)) / len(wanted)


# ---- Contract fixtures ----


@pytest.mark.parametrize("fixture", sorted(FIXTURES))
def test_contract_images_get_the_expected_range_and_qc(fixture):
    result, expected = analyze(fixture), FIXTURES[fixture]["expected"]
    assert result.summary.range_status == expected["range_status_expected"]
    assert result.quality.qc_status in expected["qc_status_allowed"]


# ---- Noise floor and crowding ----


def test_noise_level_measures_pixel_noise_and_not_cells():
    rng = np.random.default_rng(1)
    yy, xx = np.mgrid[:400, :400]
    noise = rng.normal(0.0, 0.02, (400, 400))
    carpet = 0.4 * np.sin(xx / 4.0) * np.sin(yy / 4.0)  # cells side by side, 12.6 px apart
    mask = np.ones((400, 400), dtype=bool)
    plain, crowded = (ImagePreprocessor.noise_level((1.0 + a).astype(np.float32), mask) for a in (noise, noise + carpet))
    assert plain == pytest.approx(0.02, rel=0.05)
    assert crowded < 2.0 * plain < 0.25 * float(np.std(noise + carpet))
    assert ImagePreprocessor.noise_level(np.ones((8, 8), dtype=np.float32), np.zeros((8, 8), dtype=bool)) == 0.0


@pytest.fixture(scope="module")
def overcrowded():
    """3,000 cells per mm2. Before v2.8 it gave 136 of 786 cells and an "optimal" range."""
    return wave(density_per_mm2=3000.0, cell_diameter_um_range=(16.0, 18.0), defocus_um=-10.0)


def test_overcrowded_slide_is_saturated_and_withholds_viability(overcrowded):
    sim, params = overcrowded
    result = CellDetector.analyze_image(sim.image, params=params)
    summary = result.summary
    assert len(sim.cells) > 700
    assert result.quality.focus_score >= 10
    assert summary.range_status == "saturated"
    assert WARNING_CODES.CROWDING_SATURATED in summary.warning_codes
    assert summary.occupied_pct > 45 and summary.unexplained_pct >= 10
    assert summary.viability_available is False
    assert (summary.viability_ci95_low, summary.viability_ci95_high) == (None, None)
    assert any(w.startswith("Viability withheld") for w in summary.warnings)
    assert not any("no color" in w for w in summary.warnings)
    assert result.quality.qc_status != "pass"


def test_crowding_does_not_depend_on_the_count(overcrowded, monkeypatch):
    """Even a detector that finds nothing at all must not report a nearly empty slide."""
    sim, params = overcrowded
    monkeypatch.setattr(CellDetector, "_nms_circles", staticmethod(lambda cells, iou_threshold: []))
    monkeypatch.setattr(CellDetector, "_whole_cells", staticmethod(lambda *_: []))
    summary = CellDetector.analyze_image(sim.image, params=params).summary
    assert summary.total_count == 0
    assert summary.range_status == "saturated"
    assert summary.unexplained_pct == summary.occupied_pct > 45


def test_large_dark_area_saturates_the_view():
    rng = np.random.default_rng(3)
    yy, xx = np.mgrid[:640, :640]
    photo = np.full((640, 640), 0.82) + rng.normal(0, 0.004, (640, 640))

    def view(radius):
        dark = np.where(np.hypot(xx - 300, yy - 330) < radius, 0.45, 1.0) * photo
        image = Image.fromarray((np.dstack([dark] * 3) * 255).astype(np.uint8))
        return CellDetector.analyze_image(image, params=DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=1.0))

    assert view(0).summary.range_status == "none"
    clump = view(95).summary  # 6.9 % of the view
    assert clump.range_status == "saturated" and clump.unexplained_pct >= 10
    assert WARNING_CODES.LARGE_AREA_IGNORED not in clump.warning_codes  # without a grid, cells there are still counted


def test_blurred_slide_is_judged_by_focus_and_not_by_crowding():
    result = analyze("06_blurred_defocus")
    assert result.quality.qc_status == "fail"
    assert WARNING_CODES.FOCUS_FAIL in result.summary.warning_codes
    assert WARNING_CODES.CROWDING_SATURATED not in result.summary.warning_codes
    assert result.summary.unexplained_pct is result.summary.occupied_pct is None


# ---- Focus score ----


def js_focus(tmp_path) -> dict:
    """Focus scores of the JS engine for the same pixels."""
    if shutil.which("node") is None:
        return JS_FOCUS
    jobs = []
    for name in JS_FOCUS:
        image = Image.open(IMAGES / FIXTURES[name]["filename"]).convert("RGBA")
        raw = tmp_path / f"{name}.rgba"
        raw.write_bytes(image.tobytes())
        jobs.append({"name": name, "raw": str(raw), "w": image.width, "h": image.height, "params": FIXTURES[name]["params"]})
    script = """
      import fs from "node:fs";
      const { analyzeRGBA } = await import("./web/engine/cv-core.js");
      const out = {};
      for (const j of JSON.parse(process.argv[1])) {
        out[j.name] = analyzeRGBA(new Uint8ClampedArray(fs.readFileSync(j.raw)), j.w, j.h, j.params, false).quality.focus_score;
      }
      console.log(JSON.stringify(out));"""
    run = subprocess.run(
        ["node", "--input-type=module", "-e", script, json.dumps(jobs)],
        cwd=ROOT, capture_output=True, text=True, check=True, timeout=120,
    )
    return json.loads(run.stdout)


def test_focus_score_matches_the_js_engine(tmp_path):
    for name, expected in js_focus(tmp_path).items():
        score = analyze(name).quality.focus_score
        assert score == pytest.approx(expected, rel=0.08, abs=1.0), name
        assert (score < 10, score < 25) == (expected < 10, expected < 25), name


def test_focus_score_falls_with_blur_and_ignores_noise():
    sharp = analyze("08_mixed_pbmc_7_15um")
    image = np.asarray(Image.open(IMAGES / FIXTURES["08_mixed_pbmc_7_15um"]["filename"]).convert("RGB")).astype(float)
    noisy = Image.fromarray(np.clip(image + np.random.default_rng(5).normal(0, 4, image.shape), 0, 255).astype(np.uint8))
    params = DetectionParams.from_dict(FIXTURES["08_mixed_pbmc_7_15um"]["params"])
    blurred = Image.fromarray(np.dstack(
        [detector_module.ndimage.gaussian_filter(image[..., c], 3.0) for c in range(3)]
    ).astype(np.uint8))
    assert CellDetector.analyze_image(noisy, params=params).quality.focus_score == pytest.approx(
        sharp.quality.focus_score, rel=0.25)
    assert CellDetector.analyze_image(blurred, params=params).quality.focus_score < 0.2 * sharp.quality.focus_score


# ---- Defocus below the cells ----


@pytest.fixture(scope="module")
def through_focus():
    config = dict(z_jitter_um=1.0, density_per_mm2=260.0, viability_fraction=0.78, cell_diameter_um_range=(12.0, 16.0),
                  clump_size=3, clump_fraction=0.20, jpeg_quality=88)
    return {z: wave(defocus_um=z, **config) for z in (-16.0, 16.0)}


def test_negative_defocus_warns_without_a_grid(through_focus):
    sim, params = through_focus[-16.0]
    result = CellDetector.analyze_image(sim.image, params=params)
    assert WARNING_CODES.INVERTED_PHASE in result.summary.warning_codes
    assert result.quality.qc_status == "warn"
    # Each dark cell used to count two or three times, by the pieces of its bright halo
    assert len(result.cells) == pytest.approx(len(sim.cells), rel=0.2)


def test_positive_defocus_is_not_called_inverted(through_focus):
    sim, params = through_focus[16.0]
    result = CellDetector.analyze_image(sim.image, params=params)
    assert WARNING_CODES.INVERTED_PHASE not in result.summary.warning_codes
    assert len(result.cells) == pytest.approx(len(sim.cells), rel=0.15)


@pytest.mark.parametrize("gray, chamber, judged", [
    (False, ChamberType.NEUBAUER_IMPROVED, True),
    (True, ChamberType.NEUBAUER_IMPROVED, False),
    (False, ChamberType.COUNTESS_3, False),
])
def test_only_color_views_without_a_countess_slide_are_judged_by_whole_cells(through_focus, monkeypatch, gray, chamber, judged):
    sim, params = through_focus[-16.0]
    calls, whole_cells = [], CellDetector._whole_cells
    monkeypatch.setattr(CellDetector, "_whole_cells", staticmethod(lambda *a: calls.append(1) or whole_cells(*a)))
    image = sim.image.convert("L").convert("RGB") if gray else sim.image
    CellDetector.analyze_image(image, params=replace(params, chamber_type=chamber))
    assert bool(calls) == judged


# ---- Mixed cell sizes ----


@pytest.mark.parametrize("profile", [{}, PBMC])
def test_contract_pbmc_mix_keeps_both_sizes(profile):
    result = analyze("08_mixed_pbmc_7_15um", **profile)
    truth = [(c["x"], c["y"], c["radius_px"]) for c in FIXTURES["08_mixed_pbmc_7_15um"]["ground_truth"]["cells"]]
    assert recall(truth, result.cells, lambda r: r < 5.5) >= 0.95
    assert recall(truth, result.cells, lambda r: r >= 5.5) >= 0.95
    assert len(result.cells) <= len(truth) + 2


def test_textured_pbmc_mix_keeps_both_sizes_without_fragments():
    """Cells with granules and halos, which gave 73 hits for 50 cells before."""
    config = next(c for c in __import__("differential_fuzz").build_lhs_configs(16, 2800) if c.seed == 2800 + 100 + 13)
    assert config.bimodal_pbmc
    sim = simulate_wave_slide(config)
    params = DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=sim.px_per_micron, **PBMC)
    cells = CellDetector.analyze_image(sim.image, params=params).cells
    truth = [(c.x, c.y, c.radius_px) for c in sim.cells]
    assert recall(truth, cells, lambda r: r < 5.5) >= 0.7
    assert recall(truth, cells, lambda r: r >= 5.5) >= 0.8
    assert len(cells) <= 1.05 * len(truth)


def make_cell(x, y, diameter_um, contrast) -> DetectedCell:
    r = 0.5 * diameter_um
    return DetectedCell(
        id=0, x=x, y=y, radius_px=r, diameter_um=diameter_um, area_px=math.pi * r * r, circularity=0.9, solidity=0.9,
        is_live=True, confidence=0.9, core_contrast=contrast, outer_radius_px=r,
    )


def test_small_cells_join_whole_cells_only_as_a_population_of_their_own():
    photo = Image.new("RGB", (640, 640), (210, 212, 208))
    params = DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=1.0)
    prep, grid = CellDetector._prepare(photo, params, {})
    whole = [make_cell(60.0 + 100 * (i % 5), 60.0 + 100 * (i // 5), 18.0, 0.4) for i in range(9)]
    inside = [make_cell(c.x + 1, c.y, 12.0, 0.4) for c in whole]
    satellites = [make_cell(c.x + 16, c.y, 7.0, 0.1) for c in whole]
    small = [make_cell(20.0 + 24 * i, 420.0 + 40 * (i % 3), 7.5, 0.35) for i in range(24)]

    def added(hits, cells=whole, **changes):
        return CellDetector._small_cells_between(hits, cells, prep, grid, replace(params, **changes))

    assert {(c.x, c.y) for c in added(inside + satellites + small)} == {(c.x, c.y) for c in small}
    assert added(inside + satellites) == []
    assert added(inside + small[:12]) == []  # a few are dirt
    twice = small + [make_cell(c.x + 3, c.y, 7.5, 0.3) for c in small]
    assert len(added(inside + twice)) == len(small)
    # Halos of textured cells give up to 1.4 small hits per cell: without a grid that is no second population
    more = whole + [make_cell(60.0 + 100 * i, 260.0, 18.0, 0.4) for i in range(5)]
    assert added(inside + small, more) == []
    assert len(added(inside + small, more, grid_mode=GridMode.SINGLE_SQUARE_1MM)) == len(small)
    assert len(added(inside + small, more, expected_diameter_um=7.5)) == len(small)


def test_discs_grow_with_the_expected_diameter_within_limits():
    def scale(um):
        return CellDetector._body_scale(DetectionParams(expected_diameter_um=um))
    assert scale(14.0) == 1.0  # exactly, so the default finds the same cells as before
    assert scale(21.0) == pytest.approx(1.5)
    assert (scale(1.0), scale(200.0)) == (0.65, 1.8)


# ---- Nuclei ----


def test_nuclei_mode_counts_stained_and_unstained_as_targets():
    cells = analyze("08_mixed_pbmc_7_15um")
    nuclei = analyze("08_mixed_pbmc_7_15um", stain_semantics="stained_is_target")
    assert cells.summary.dead_count > 0
    assert nuclei.summary.total_count == cells.summary.total_count == nuclei.summary.live_count
    assert nuclei.summary.dead_count == 0
    assert nuclei.summary.viability_available is False
    assert nuclei.summary.concentration_per_ml == cells.summary.concentration_per_ml
    assert min(c.lab_b for c in nuclei.cells) < -4.5  # the stain itself stays on record
    assert not any(word in w.lower() for w in nuclei.quality.warnings for word in ("viability", "dead", "trypan"))


def test_nuclei_mode_needs_no_color():
    result = analyze("12_grayscale_unruled", stain_semantics="stained_is_target")
    assert result.summary.total_count == FIXTURES["12_grayscale_unruled"]["ground_truth"]["total"]
    assert not any("viability" in w.lower() for w in result.quality.warnings)


def test_nuclei_stain_semantics_forces_viability_not_applicable_on_direct_summarize():
    params = DetectionParams(stain_semantics="stained_is_target")
    assert params.viability_applicable is False
    cal = GridCalibration(1.0, GridMode.FREE_FOV, 0.0, 0.0, 320.0, 320.0)
    summary = CountingEngine.summarize([make_cell(100.0, 100.0, 8.0, 0.3)], cal, params, (320, 320))
    assert summary.viability_available is False
    assert (summary.viability_ci95_low, summary.viability_ci95_high) == (None, None)


def test_ruled_wave_optics_pbmc_recalls_both_lymphocytes_and_monocytes():
    """Ruled wave-optics bimodal PBMC slide keeps high recall on both ~7.5 um lymphocytes and ~15 um monocytes."""
    w = int(round(1.0 * 1000 / 0.72))
    sim = simulate_wave_slide(WaveSimConfig(
        width=w, height=w, px_per_micron=1.0, grid_mode="single_square_1mm", phase_rulings=True,
        bimodal_pbmc=True, defocus_um=14.0, density_per_mm2=100.0, viability_fraction=0.80, num_debris=4, seed=2899,
    ))
    params = DetectionParams(grid_mode=GridMode.SINGLE_SQUARE_1MM, **PBMC)
    cells = CellDetector.analyze_image(sim.image, params=params).cells
    truth = [(c.x, c.y, c.radius_px) for c in sim.cells]
    assert recall(truth, cells, lambda r: r < 5.5) >= 0.85
    assert recall(truth, cells, lambda r: r >= 5.5) >= 0.80
    assert len(cells) <= len(truth) + 2


def test_small_nuclei_are_flagged_without_talk_of_live_and_dead():
    result = analyze("07_small_7_9um", stain_semantics="stained_is_target", expected_diameter_um=6.0)
    assert WARNING_CODES.SMALL_CELL_RES in result.summary.warning_codes
    assert result.quality.qc_status == "warn"
    assert not any("viability" in w.lower() for w in result.quality.warnings)


# ---- Resolution and photo quality ----


@pytest.mark.parametrize("expected_um, warned, viability", [
    (6.51, False, True), (6.49, True, True), (5.51, True, True), (5.49, True, False),
])
def test_small_cells_lose_their_viability_first_by_warning(expected_um, warned, viability):
    summary = analyze("07_small_7_9um", expected_diameter_um=expected_um).summary  # 1 px per um
    assert (WARNING_CODES.SMALL_CELL_RES in summary.warning_codes) == warned
    assert summary.viability_available == viability
    assert (WARNING_CODES.VIABILITY_UNAVAILABLE in summary.warning_codes) == (not viability)
    assert summary.dead_count > 0  # the calls themselves stay
    assert not any("no color" in w for w in summary.warnings)


@pytest.mark.parametrize("change, code, status", [
    ({}, None, "pass"),
    ({"focus_score": 24.9}, "FOCUS_SOFT", "warn"),
    ({"focus_score": 10.0}, "FOCUS_SOFT", "warn"),
    ({"focus_score": 9.9}, "FOCUS_FAIL", "fail"),
    ({"glare_ratio": 0.2}, "GLARE_HIGH", "warn"),
    ({"illumination_uniformity": 0.6}, "UNEVEN_LIGHTING", "warn"),
])
def test_photo_quality_codes(change, code, status):
    params = DetectionParams(grid_mode=GridMode.FREE_FOV, manual_px_per_micron=1.0)
    prep, _ = CellDetector._prepare(Image.new("RGB", (320, 320), (210, 212, 208)), params, {})
    prep = replace(prep, **{"focus_score": 60.0, "glare_ratio": 0.0, "illumination_uniformity": 1.0, **change})
    calibration = GridCalibration(1.0, GridMode.FREE_FOV, 0.0, 0.0, 320.0, 320.0)
    summary = CountingEngine.summarize([], calibration, params, (320, 320), viability_available=True)
    quality = CellDetector._build_quality(prep, params, summary)
    assert quality.qc_status == status
    assert summary.warning_codes == ([code] if code else [])

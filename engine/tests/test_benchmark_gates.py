"""The shared contract files are self-consistent, and the accuracy gates fail when the engine gets worse.

Gate G0 (mutation testing): faults are injected into ``CellDetector.analyze_image`` and the gate must return a
non-zero exit code for each of them, for the reason the fault should trigger, and 0 for the real engine.
"""

from __future__ import annotations

import copy
import importlib
import json
import math
import os
import shutil
import subprocess
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import pytest
import yaml

from cytocount import (
    CellDetector,
    ChamberType,
    CountingEngine,
    DetectedCell,
    DetectionParams,
    GridCalibration,
    GridMode,
)
from cytocount import counting
from cytocount.models import CHAMBER_SPECS
from cytocount.synthetic import build_benchmark_suite

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / "contract"
BASELINE = CONTRACT / "benchmark_baseline.json"
if str(ROOT / "engine" / "benchmarks") not in sys.path:
    sys.path.insert(0, str(ROOT / "engine" / "benchmarks"))
bench = importlib.import_module("run_benchmark")
iso = importlib.import_module("iso_validation")


def load(name: str) -> dict:
    return json.loads((CONTRACT / name).read_text(encoding="utf-8"))


SPEC, CAPABILITIES, VECTORS = load("spec.json"), load("capabilities.json"), load("math/math_vectors.json")


def cases(section: str):
    return [pytest.param(c, id=c["id"]) for c in VECTORS[section]["cases"]]


def close(value: float):
    return pytest.approx(value, rel=1e-9, abs=1e-9)


# ---- Contract: spec.json and capabilities.json ----


pytestmark = pytest.mark.xdist_group("benchmark_gates")


def test_contract_spec_has_every_section():
    assert set(SPEC["chambers"]) == {c.value for c in ChamberType}
    assert set(SPEC["grid_modes"]) == {m.value for m in GridMode}
    assert set(SPEC["cell_profiles"]) == {"cell_line", "pbmc_mixed", "large_primary", "small_yeast", "nuclei"}
    chamber_keys = {"label", "depth_mm", "ruling_um", "double_line_um", "default_px_per_micron", "default_image_size"}
    assert all(set(c) == chamber_keys for c in SPEC["chambers"].values())
    for profile in SPEC["cell_profiles"].values():
        assert 0 < profile["min_cell_diameter_um"] < profile["expected_diameter_um"] < profile["max_cell_diameter_um"]
        assert profile["stain_semantics"] in ("trypan_live_dead", "stained_is_target")
        # Where stain marks the target, it says nothing about viability
        assert profile["viability_applicable"] == (profile["stain_semantics"] == "trypan_live_dead")


def test_contract_spec_codes_and_thresholds_are_consistent():
    codes, columns = SPEC["warning_codes"], SPEC["summary_csv_required_columns"]
    assert len(codes) == len(set(codes)) == 18
    assert len(columns) == len(set(columns)) == 29
    assert set(SPEC["verdict_priority"]) <= set(codes)
    assert len(SPEC["verdict_priority"]) == len(set(SPEC["verdict_priority"]))
    t, focus = SPEC["range_thresholds"], SPEC["focus_scale"]
    assert 0 < t["low_severe_n"] < t["low_caution_n"]
    assert 0 < t["unexplained_caution_pct"] < t["unexplained_saturated_pct"] < 100
    assert 0 < t["packing_caution"] < t["packing_high"] < 1
    assert focus["min"] < focus["fail_below"] < focus["soft_below"] < focus["max"]


def test_contract_spec_matches_the_python_engine():
    for key, spec in SPEC["chambers"].items():
        engine = CHAMBER_SPECS[ChamberType(key)]
        assert engine.depth_mm == spec["depth_mm"], key
        assert engine.double_line_um == spec["double_line_um"], key
        assert engine.default_px_per_micron == spec["default_px_per_micron"], key
        assert list(engine.default_image_size or []) == (spec["default_image_size"] or []), key
        if spec["ruling_um"]:  # empty: the slide has no ruling, and the engine value is never used
            assert list(engine.ruling_um) == pytest.approx(spec["ruling_um"]), key
    for key, spec in SPEC["grid_modes"].items():
        mode = GridMode(key)
        assert (mode.squares_per_side, mode.square_um) == (spec["squares_per_side"], spec["square_um"]), key
        cal = GridCalibration(px_per_micron=0.1, grid_mode=mode, origin_x=0, origin_y=0, grid_width_px=300, grid_height_px=300)
        summary = CountingEngine.summarize([], cal, DetectionParams(grid_mode=mode), (300, 300))
        assert [s.index for s in summary.per_square if s.selected] == spec["default_selected_squares"], key


@pytest.mark.parametrize("key, constant", [
    ("packing_caution", "PACKING_CROWDED_THRESHOLD"),
    ("packing_high", "PACKING_SATURATED_THRESHOLD"),
    ("unexplained_caution_pct", "UNEXPLAINED_CAUTION_PCT"),
    ("unexplained_saturated_pct", "UNEXPLAINED_SATURATED_PCT"),
    ("occupied_caution_pct", "OCCUPIED_CROWDED_PCT"),
])
def test_contract_spec_thresholds_match_the_python_engine(key, constant):
    assert getattr(counting, constant) == SPEC["range_thresholds"][key]


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_contract_spec_matches_the_js_engine():
    script = "import('./web/engine/cv-core.js').then((m) => console.log(JSON.stringify(m.CHAMBER_SPECS)))"
    out = subprocess.run(["node", "-e", script], cwd=ROOT, capture_output=True, text=True, check=True, timeout=60)
    engine = json.loads(out.stdout)
    assert set(engine) == set(SPEC["chambers"])
    for key, spec in SPEC["chambers"].items():
        assert engine[key]["depth_mm"] == spec["depth_mm"], key
        if "double_line_um" in engine[key]:
            assert engine[key]["double_line_um"] == spec["double_line_um"], key
        else:
            assert bool(engine[key].get("double_ruled")) == (spec["double_line_um"] is not None), key
        assert engine[key].get("default_px_per_micron") == spec["default_px_per_micron"], key
        img_size = (
            engine[key]["default_image_size"]
            if "default_image_size" in engine[key]
            else engine[key].get("default_frame_px")
        )
        assert img_size == spec["default_image_size"], key
        if spec["ruling_um"]:
            assert engine[key]["ruling_um"] == pytest.approx(spec["ruling_um"]), key


@pytest.mark.parametrize("fixture", load("images/manifest.json")["fixtures"], ids=lambda f: f["id"])
def test_contract_image_gives_the_expected_status(fixture):
    """Range, quality and viability, as test_contract.mjs checks them for the JS engine."""
    image, params, want = CONTRACT / "images" / fixture["filename"], dict(fixture["params"]), fixture["expected"]
    params["grid_mode"], params["chamber_type"] = GridMode(params["grid_mode"]), ChamberType(params["chamber_type"])
    result = CellDetector.analyze_image(str(image), DetectionParams(**params))
    assert result.summary.range_status == want["range_status_expected"]
    assert result.quality.qc_status in want["qc_status_allowed"]
    assert result.summary.viability_available is want["viability_available"]
    if result.quality.qc_status == "fail" or result.summary.range_status == "saturated":
        assert result.summary.viability_available is False


def test_contract_capabilities_cover_every_engine_and_feature():
    features = set(CAPABILITIES["features"])
    assert features == {"brightfield", "fluorescence", "nuclei_mode", "focus_stack", "chromium_10x",
                        "unexplained_foreground", "stage_cache", "cli_runner"}
    assert set(CAPABILITIES["engines"]) == {"js", "python", "swift"}
    for engine, entries in CAPABILITIES["engines"].items():
        assert set(entries) == features, engine
        for feature, entry in entries.items():
            if entry["supported"] is True:
                assert (ROOT / entry["evidence"]).is_file(), f"{engine}.{feature}: {entry['evidence']} does not exist"
            else:
                assert entry["supported"] is False and entry["reason"].strip(), f"{engine}.{feature}"


# ---- Contract: math_vectors.json, re-derived by a second route ----


def poisson_cdf(k: int, mean: float) -> float:
    """P(X <= k), summed term by term."""
    return math.fsum(math.exp(i * math.log(mean) - mean - math.lgamma(i + 1)) for i in range(k + 1))


@pytest.mark.parametrize("case", cases("poisson_ci"))
def test_math_poisson_limits_leave_2_5_percent_in_each_tail(case):
    n, low, high = case["n"], case["low"], case["high"]
    assert low <= n < high
    assert poisson_cdf(n, high) == pytest.approx(0.025, rel=1e-9)
    if n == 0:
        assert (low, high) == (0.0, close(-math.log(0.025)))
    else:
        assert 1.0 - poisson_cdf(n - 1, low) == pytest.approx(0.025, rel=1e-9)


def test_math_poisson_limits_rise_with_the_count():
    limits = [(c["n"], c["low"], c["high"]) for c in VECTORS["poisson_ci"]["cases"]]
    assert {0, 1, 15, 100} <= {n for n, _, _ in limits}
    for column in zip(*limits):
        assert list(column) == sorted(set(column))


def check_wilson(live: int, n: int, low, high) -> None:
    """The limits are the proportions exactly z standard errors away from the observed one (score test)."""
    if n == 0:
        assert (low, high) == (None, None)
        return
    z, p = VECTORS["constants"]["z_two_sided_95"], live / n
    assert math.erf(z / math.sqrt(2)) == close(0.95)
    assert 0 <= low <= 100 * p <= high <= 100
    for limit, trivial in ((low / 100, live == 0), (high / 100, live == n)):
        if trivial:
            assert limit == p
        else:
            assert (p - limit) ** 2 == pytest.approx(z * z * limit * (1 - limit) / n, rel=1e-9)


@pytest.mark.parametrize("case", cases("viability_ci"))
def test_math_wilson_limits_solve_the_score_equation(case):
    n = case["live"] + case["dead"]
    assert case["viability_percent"] == (close(100 * case["live"] / n) if n else None)
    check_wilson(case["live"], n, case["low_percent"], case["high_percent"])


def square_at(cal: dict, x: float, y: float):
    """Square that owns a point, found by testing every square: top and left edges in, bottom and right out."""
    if cal["is_partial_grid"]:
        rows, cols, step = cal["sub_grid_rows"], cal["sub_grid_cols"], cal["sub_square_step_x"]
        assert cal["sub_square_step_y"] == step
    else:
        mode = SPEC["grid_modes"][cal["grid_mode"]]
        rows = cols = mode["squares_per_side"]
        step = mode["square_um"] * cal["px_per_micron"]
    for i in range(rows * cols):
        left, top = cal["origin_x"] + (i % cols) * step, cal["origin_y"] + (i // cols) * step
        if left <= x < left + step and top <= y < top + step:
            return i
    return None


@pytest.mark.parametrize("case", cases("border_inclusion"))
def test_math_border_points_belong_to_one_square(case):
    points = case["points"]
    assert {p["square"] for p in points} >= {0, None}
    for p in points:
        assert square_at(case["calibration"], p["x"], p["y"]) == p["square"], p


@pytest.mark.parametrize("case", cases("summarize"))
def test_math_summaries_follow_from_the_cells(case):
    cal, params, want = case["calibration"], case["params"], case["expected"]
    selected = want["selected_squares"]
    whole_field = cal["grid_mode"] == "free_fov"
    live, dead, per_square = 0, 0, dict.fromkeys(selected, 0)
    for cell in case["cells"]:
        square = 0 if whole_field else square_at(cal, cell["x"], cell["y"])
        if square in per_square:
            per_square[square] += cell["repeat"]
            live, dead = (live + cell["repeat"], dead) if cell["is_live"] else (live, dead + cell["repeat"])
    n = live + dead
    assert (want["included_live"], want["included_dead"], want["included_total"]) == (live, dead, n)
    assert want["total_count"] == want["live_count"] + want["dead_count"] == sum(c["repeat"] for c in case["cells"]) >= n
    assert want["squares_counted"] == len(selected)

    # Visible area, measured from the photo's edges instead of read from square_coverages
    if whole_field:
        area = case["image_width"] * case["image_height"] / (1000 * cal["px_per_micron"]) ** 2
        squares_in_view = area
    else:
        step = cal["sub_square_step_x"] if cal["is_partial_grid"] else (
            SPEC["grid_modes"][cal["grid_mode"]]["square_um"] * cal["px_per_micron"])
        cols = cal["sub_grid_cols"] if cal["is_partial_grid"] else SPEC["grid_modes"][cal["grid_mode"]]["squares_per_side"]
        visible = []
        for i in selected:
            left, top = cal["origin_x"] + (i % cols) * step, cal["origin_y"] + (i // cols) * step
            width = min(case["image_width"], left + step) - max(0, left)
            height = min(case["image_height"], top + step) - max(0, top)
            visible.append(width * height / step ** 2)
        if "square_coverages" in cal:
            assert [cal["square_coverages"][i] for i in selected] == pytest.approx(visible)
        area = math.fsum(visible) * (step / cal["px_per_micron"] / 1000) ** 2
        squares_in_view = area if cal["is_partial_grid"] else math.fsum(visible)
    assert want["counted_area_mm2"] == close(area)
    assert want["mean_per_large_square"] == close(n / squares_in_view)

    # cells / volume in mL, then undo the dilution
    depth_mm = params["custom_depth_mm"] or SPEC["chambers"][params["chamber_type"]]["depth_mm"]
    volume_ml = area * depth_mm / 1000
    assert want["concentration_per_ml"] == close(n / volume_ml * params["dilution_factor"])
    for key, tail in (("concentration_ci95_low", "low"), ("concentration_ci95_high", "high")):
        cells = want[key] * volume_ml / params["dilution_factor"]
        if n == 0 and tail == "low":
            assert cells == 0
        else:
            cdf = poisson_cdf(n, cells) if tail == "high" else 1.0 - poisson_cdf(n - 1, cells)
            assert cdf == pytest.approx(0.025, rel=1e-8)
    assert want["poisson_cv_percent"] == close(100 / math.sqrt(n) if n else 0.0)

    assert want["viability_available"] is not case["is_grayscale"]
    if case["is_grayscale"] or n == 0:
        assert [want[k] for k in ("viability_percent", "viability_ci95_low", "viability_ci95_high")] == [None] * 3
    else:
        assert want["viability_percent"] == close(100 * live / n)
        check_wilson(live, n, want["viability_ci95_low"], want["viability_ci95_high"])

    # An outlier is far from the median of the others; the clear cases here need no exact MAD
    counts = sorted(per_square.values())
    median = counts[len(counts) // 2]
    for square, count in per_square.items():
        far = abs(count - median) > 10 * math.sqrt(max(median, 1)) or (count == 0 and median > 20)
        assert (square in want["outlier_squares"]) == (len(counts) >= 4 and not cal["is_partial_grid"] and far)


def test_math_summaries_cover_the_required_situations():
    summaries = VECTORS["summarize"]["cases"]
    assert {0, 1, 15, 100} <= {c["expected"]["included_total"] for c in summaries}
    assert any(c["is_grayscale"] for c in summaries)
    assert any(c["calibration"]["is_partial_grid"] for c in summaries)
    assert {c["calibration"]["grid_mode"] for c in summaries} == set(SPEC["grid_modes"])
    clipped = [c for c in summaries if min(c["calibration"].get("square_coverages", [1])) < 1
               and not c["calibration"]["is_partial_grid"]]
    # Once with clipped squares left out, once with them counted by their visible part
    assert {min(c["calibration"]["square_coverages"][i] for i in c["expected"]["selected_squares"]) for c in clipped} == {1.0, 0.5}


@pytest.mark.parametrize("case", cases("pooling"))
def test_math_pooling_is_total_cells_over_total_volume(case):
    photos, want = case["photos"], case["expected"]
    n = len(photos)
    volumes = [p["counted_area_mm2"] * p["chamber_depth_mm"] / 1000 for p in photos]  # mL
    totals = [p["included_live"] + p["included_dead"] for p in photos]
    for p, cells, volume in zip(photos, totals, volumes):
        assert p["concentration_per_ml"] == close(cells / volume * p["dilution_factor"])
    # Undiluted cells over the whole volume. Equals the weighted mean only if the weights are the volumes.
    mean = math.fsum(c * p["dilution_factor"] for c, p in zip(totals, photos)) / math.fsum(volumes)
    assert want["concentration_per_ml"] == close(mean)
    assert want["weights"] == pytest.approx([v / math.fsum(volumes) for v in volumes])
    assert (want["replicate_count"], want["included_total"]) == (n, sum(totals))

    conc = [p["concentration_per_ml"] for p in photos]
    if n == 1:
        assert (want["between_photo_sd"], want["between_photo_cv_percent"], want["spread_half_width"]) == (None, None, 0)
    else:
        # Sample variance from all pairwise differences, without the mean
        variance = math.fsum((a - b) ** 2 for a in conc for b in conc) / (2 * n * (n - 1))
        assert want["between_photo_sd"] == close(math.sqrt(variance))
        assert want["between_photo_cv_percent"] == (close(100 * math.sqrt(variance) / mean) if mean else None)
        # Closed forms of the 97.5 % t quantile for 1 and 2 degrees of freedom, a table value for 3
        t = {2: math.tan(0.475 * math.pi), 3: 0.95 * math.sqrt(2 / (1 - 0.95 ** 2)), 4: 3.182446305284263}[n]
        assert want["spread_half_width"] == close(t * math.sqrt(variance * math.fsum(w * w for w in want["weights"])))
    # Each cell stands for dilution / total volume, so the counting variance is the sum of its squares
    counting = 1.96 * math.sqrt(math.fsum(c * p["dilution_factor"] ** 2 for c, p in zip(totals, photos))) / math.fsum(volumes)
    assert want["counting_half_width"] == close(counting)
    low, high = want["concentration_ci95_low"], want["concentration_ci95_high"]
    if sum(totals):
        half = max(want["counting_half_width"], want["spread_half_width"])
        assert (low, high) == (close(max(0, mean - half)), close(mean + half))
    else:
        undiluted_ml = math.fsum(v / p["dilution_factor"] for v, p in zip(volumes, photos))
        assert (low, high) == (0, close(-math.log(0.025) / undiluted_ml))

    colored = [p for p in photos if p["viability_available"]]
    live, dead = (sum(p[k] for p in colored) for k in ("included_live", "included_dead"))
    assert (want["viability_live"], want["viability_dead"]) == (live, dead)
    assert want["viability_percent"] == (close(100 * live / (live + dead)) if live + dead else None)
    check_wilson(live, live + dead, want["viability_ci95_low"], want["viability_ci95_high"])


def test_math_photo_outliers_need_three_photos_and_a_clear_difference():
    flagged = {c["id"]: c["expected"]["outlier_photos"] for c in VECTORS["pooling"]["cases"]}
    assert {k: v for k, v in flagged.items() if v} == {"three_photos_one_outlier": [2]}
    limits = VECTORS["constants"]
    assert (limits["outlier_threshold"], limits["outlier_min_photos"], limits["outlier_min_squares"]) == (2.8, 3, 4)
    # 50, 52, 200 cells of 2e4 each: median 52, MAD 2, counting noise sqrt(52) = 7.2, so the limit is 20 cells
    assert abs(50 - 52) < 2.8 * math.sqrt(52) < abs(200 - 52)
    # 50, 51, 60: the MAD alone (1 cell) would flag 60; counting noise does not
    assert 2.8 * 1.4826 * 1 < abs(60 - 51) < 2.8 * math.sqrt(51)


@pytest.mark.parametrize("case", cases("seeding"))
def test_math_seeding_balances_cells_and_volume(case):
    given, want = case["input"], case["expected"]
    wells = given["num_wells"] * (1 + given["overage_percent"] / 100)
    usable = given["concentration_per_ml"] * (given["viability_percent"] / 100 if given["use_live_only"] else 1)
    assert want["total_cells_needed"] == close(wells * given["target_cells_per_well"])
    assert want["total_final_volume_ml"] == close(wells * given["volume_per_well_ml"])
    assert want["cell_suspension_ml"] * usable == close(want["total_cells_needed"] if usable else 0.0)
    if want["feasible"]:
        assert want["cell_suspension_ml"] + want["fresh_media_ml"] == close(want["total_final_volume_ml"])
    else:
        assert usable == 0 or want["cell_suspension_ml"] > want["total_final_volume_ml"]


# ---- Gate G0: the benchmark gate catches injected faults ----


def _analyze(job):
    image, params = job
    return CellDetector.analyze_image(image, params=params)


@pytest.fixture(scope="module")
def slides():
    return build_benchmark_suite()


@pytest.fixture(scope="module")
def real_results(slides):
    """The real engine's result for every benchmark slide, by image identity."""
    jobs = [(s.image, DetectionParams(grid_mode=s.grid_mode, dilution_factor=s.dilution_factor)) for s in slides]
    with ProcessPoolExecutor(max_workers=min(4, max(1, (os.cpu_count() or 2) // 2))) as pool:
        return {id(s.image): r for s, r in zip(slides, pool.map(_analyze, jobs))}


@pytest.fixture
def run_gate(slides, real_results, monkeypatch, tmp_path, capsys):
    """Runs ``run_benchmark.py --check`` with a faulty engine; returns its exit code and its report."""
    def run(fault):
        def analyze_image(source, params=None, **_):
            result = copy.deepcopy(real_results[id(source)])
            return fault(result, source, params) or result
        monkeypatch.setattr(CellDetector, "analyze_image", staticmethod(analyze_image))
        monkeypatch.setattr(bench, "build_benchmark_suite", lambda: slides)
        for name in ("_save_visual_plate", "_save_metrics_chart"):
            monkeypatch.setattr(bench, name, lambda *_: None)
        code = bench.main(["--check", str(BASELINE), "--output-dir", str(tmp_path)])
        return code, capsys.readouterr().err
    return run


def zero_cells(result, image, params):
    result.cells = []


def double_counts(result, image, params):
    result.cells = result.cells + copy.deepcopy(result.cells)


def swapped_live_dead(result, image, params):
    for cell in result.cells:
        cell.is_live = not cell.is_live


def scale_5_percent_high(result, image, params):
    result.calibration.px_per_micron *= 1.05


def scale_5_percent_low(result, image, params):
    result.calibration.px_per_micron *= 0.95


def touching_cells_merged(result, image, params):
    """No clump splitting at all: each touching pair becomes one cell halfway between the two."""
    def reach(cell):
        return max(cell.radius_px, cell.outer_radius_px)  # live cells: out to the dark rim, not the bright core

    merged = []
    for cell in result.cells:
        partner = next((m for m in merged if math.hypot(m.x - cell.x, m.y - cell.y) < 1.1 * (reach(m) + reach(cell))), None)
        if partner is None:
            merged.append(cell)
        else:
            partner.x, partner.y = (partner.x + cell.x) / 2, (partner.y + cell.y) / 2
    result.cells = merged


def one_cell_on_blank(result, image, params):
    if not result.cells:
        result.cells = [DetectedCell(id=1, x=300.0, y=300.0, radius_px=5.0, diameter_um=14.0, area_px=78.5,
                                     circularity=0.9, solidity=0.95, is_live=False, confidence=0.6)]


@pytest.mark.parametrize("fault, scenario, metric", [
    (zero_cells, "02_standard_10x_optimal", "F1"),
    (double_counts, "02_standard_10x_optimal", "count"),
    (swapped_live_dead, "02_standard_10x_optimal", "live/dead accuracy"),
    (scale_5_percent_high, "01_blank_control", "scale error"),
    (scale_5_percent_low, "08_full_3x3_grid_4x", "scale error"),
    (touching_cells_merged, "03_clumped_doublets", "count"),
    (one_cell_on_blank, "01_blank_control", "blank false positives"),
])
def test_gate_fails_on_every_injected_fault(run_gate, fault, scenario, metric):
    code, report = run_gate(fault)
    assert code == 1, f"{fault.__name__} was not caught"
    assert "BENCHMARK GATE: FAIL" in report
    assert f"{scenario}: {metric} " in report, report


def test_gate_fails_when_the_real_clump_splitting_is_off(run_gate, slides, real_results):
    """The engine's own switch, on the slide full of doublets. Only the count shows it: the F1 drop stays under 2 pp."""
    doublets = next(s for s in slides if s.name == "03_clumped_doublets")
    params = DetectionParams(grid_mode=doublets.grid_mode, dilution_factor=doublets.dilution_factor, split_clumps=False)
    unsplit = CellDetector.analyze_image(doublets.image, params=params)
    code, report = run_gate(lambda result, image, _: unsplit if image is doublets.image else None)
    assert code == 1
    assert "03_clumped_doublets: count " in report, report


def test_gate_passes_the_real_engine(run_gate):
    code, report = run_gate(lambda *_: None)
    assert (code, report) == (0, "")


# ---- The gate's own limits ----


@pytest.fixture
def baseline():
    return bench.load_baseline(BASELINE)


def summary_like(baseline: dict, **changes) -> dict:
    """A run equal to the baseline, except for ``changes`` to the slide of doublets."""
    rows = [{"name": name, **{source: base[key] for key, source in bench.BASELINE_FIELDS.items()}}
            for name, base in baseline.items()]
    next(r for r in rows if r["name"] == "03_clumped_doublets").update(changes)
    return {"scenarios": rows}


def test_baseline_covers_the_whole_suite(baseline, slides):
    assert [(s.name, len(s.ground_truth)) for s in slides] == [(k, v["gt_count"]) for k, v in baseline.items()]
    assert baseline["01_blank_control"]["count"] == baseline["01_blank_control"]["blank_fp"] == 0
    assert all(v["f1"] >= 0.9 for v in baseline.values())
    assert bench.gate_failures(summary_like(baseline), baseline) == []


@pytest.mark.parametrize("key, field, inside, outside", [
    ("f1", "f1", -0.0199, -0.0201),
    ("f1", "f1", +0.01, math.nan),
    ("count", "pred_count", -3, -4),  # 5 % of 68 cells is 3.4
    ("count", "pred_count", +3, +4),
    ("viability_cell_acc", "viability_cell_acc", -0.049, -0.051),
    ("slide_viab_err", "viability_mae_pp", 1.9, 2.1),
    ("scale_err_pct", "scale_err_pct", 0.9, 1.1),
])
def test_gate_limits_are_where_they_should_be(baseline, key, field, inside, outside):
    value = baseline["03_clumped_doublets"][key]
    assert bench.gate_failures(summary_like(baseline, **{field: value + inside}), baseline) == []
    failures = bench.gate_failures(summary_like(baseline, **{field: value + outside}), baseline)
    assert len(failures) == 1 and failures[0].startswith("03_clumped_doublets: ")


def test_gate_uses_two_cells_for_small_counts(baseline):
    baseline["03_clumped_doublets"]["count"] = 10
    assert bench.gate_failures(summary_like(baseline, pred_count=12), baseline) == []
    assert len(bench.gate_failures(summary_like(baseline, pred_count=13), baseline)) == 1


def test_gate_fails_when_scenarios_and_baseline_differ(baseline):
    run = summary_like(baseline)
    assert "not in this run" in bench.gate_failures({"scenarios": run["scenarios"][1:]}, baseline)[0]
    first = next(iter(baseline))
    assert "not in the baseline" in bench.gate_failures(run, {k: v for k, v in baseline.items() if k != first})[0]


@pytest.mark.parametrize("text", [None, "not json", "{}", '{"scenarios": {}}', '{"scenarios": {"01_blank_control": {"f1": 1}}}'])
def test_gate_fails_on_an_unusable_baseline(tmp_path, monkeypatch, capsys, text):
    monkeypatch.setattr(bench, "run_benchmark", lambda *_: pytest.fail("the run should not start"))
    path = tmp_path / "baseline.json"
    if text is not None:
        path.write_text(text)
    assert bench.main(["--check", str(path)]) == 1
    assert "BENCHMARK GATE: FAIL" in capsys.readouterr().err


# ---- ISO gate ----


@pytest.fixture
def run_iso(monkeypatch, tmp_path, capsys):
    """Runs ``iso_validation.py --check`` on made-up slide results: perfect ones, changed by ``fault``."""
    class InlinePool:
        def __init__(self, **_): pass
        def __enter__(self): return self
        def __exit__(self, *_): return False
        map = staticmethod(map)

    def run(fault, argv=("--check",)):
        def analyze_slide(job):
            n = job["gen"]["num_live"] + job["gen"]["num_dead"]
            viability = 100 * job["gen"]["num_live"] / n
            row = {**{k: v for k, v in job.items() if k != "gen"}, "true_cells": n, "true_conc": n * iso.CONC_FACTOR,
                   "true_viability": viability, "measured_cells": n, "measured_conc": n * iso.CONC_FACTOR,
                   "measured_viability": viability, "tp": n, "fp": 0, "fn": 0, "f1": 1.0, "viability_calls_correct": n}
            fault(row)
            return row
        monkeypatch.setattr(iso, "ProcessPoolExecutor", InlinePool)
        monkeypatch.setattr(iso, "analyze_slide", analyze_slide)
        monkeypatch.setattr(iso, "plot_validation", lambda *_: None)
        code = iso.main([*argv, "--output-dir", str(tmp_path), "--bootstrap", "100"])
        return code, capsys.readouterr().err
    return run


@pytest.mark.parametrize("label, fault", [
    ("dilution R2", lambda r: r.update(measured_conc=r["true_conc"] * (1.5 if r["replicate"] % 2 else 0.6)) if r["study"] == "A" else None),
    ("dilution slope", lambda r: r.update(measured_conc=r["true_conc"] * 1.06)),
    ("dilution slope", lambda r: r.update(measured_conc=r["true_conc"] * 0.94)),
    ("viability R2", lambda r: r.update(measured_viability=r["true_viability"] + (12 if r["replicate"] % 2 else -12)) if r["study"] == "B" else None),
    ("viability MAE (pp)", lambda r: r.update(measured_viability=r["true_viability"] + 2.1)),
    ("baseline F1", lambda r: r.update(f1=0.94)),
])
def test_iso_gate_fails_on_each_missed_limit(run_iso, label, fault):
    code, report = run_iso(fault)
    assert code == 1
    assert f"  - {label} is " in report, report


def test_iso_gate_passes_perfect_slides_and_only_acts_with_check(run_iso):
    assert run_iso(lambda r: None) == (0, "")
    assert run_iso(lambda r: r.update(f1=0.1), argv=())[0] == 0


def test_iso_gate_fails_on_nan():
    good, bad = {"ols": {"r2": 1.0, "slope": 1.0}, "mae_pp": 0.0}, {"ols": {"r2": math.nan, "slope": math.nan}, "mae_pp": math.nan}
    assert iso.gate_failures(good, good, {"baseline": {"f1_mean": 1.0}}) == []
    assert len(iso.gate_failures(bad, bad, {"baseline": {"f1_mean": math.nan}})) == len(iso.ISO_GATES) == 5


# ---- CI wiring ----


def test_pages_deploys_only_after_ci_passed_on_main():
    ci = yaml.safe_load((ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
    pages = yaml.safe_load((ROOT / ".github/workflows/pages.yml").read_text(encoding="utf-8"))
    triggers = pages[True]  # YAML 1.1 reads the key "on" as true
    assert set(triggers) == {"workflow_run", "workflow_dispatch"}
    # A renamed CI workflow would silently stop all deploys
    assert triggers["workflow_run"] == {"workflows": [ci["name"]], "types": ["completed"], "branches": ["main"]}
    deploy = pages["jobs"]["deploy"]
    assert "github.event.workflow_run.conclusion == 'success'" in deploy["if"]
    # Pull requests from a fork's own "main" branch also match branches: [main]
    assert "github.event.workflow_run.event == 'push'" in deploy["if"]
    assert "github.event.workflow_run.head_sha" in deploy["steps"][0]["with"]["ref"]


def test_ci_runs_the_benchmark_as_a_gate():
    ci = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
    runs = [line for line in ci.splitlines() if "run_benchmark.py" in line]
    assert runs and all("--check contract/benchmark_baseline.json" in line for line in runs)

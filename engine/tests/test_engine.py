"""Comprehensive unit & integration test suite for CytoCount 2.0."""

from __future__ import annotations

import io
import math
from pathlib import Path

import pytest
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
from cytocount.export import export_detections_csv, export_pdf_report, export_summary_csv
from cytocount.preprocessing import perspective_warp_rgb
from cytocount.storage import SampleStore
from cytocount.synthetic import build_benchmark_suite, generate_hemocytometer_image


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


# ---- CV Engine End-to-End Tests ----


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

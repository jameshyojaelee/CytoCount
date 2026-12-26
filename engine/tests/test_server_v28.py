"""Tests for CytoCount v2.8 FastAPI server parameters, CSV export, and fluorescence Wilson CIs."""

from __future__ import annotations

import csv
import io
import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ENGINE_ROOT = Path(__file__).resolve().parents[1]
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))

from cytocount import (  # noqa: E402
    CountingEngine,
    analyze_brightfield_fluorescence,
    generate_synthetic_fluorescence,
)
from cytocount.fluorescence import _wilson_ci95, regate_and_summarize  # noqa: E402
from cytocount.synthetic import generate_hemocytometer_image  # noqa: E402
from server.app import app  # noqa: E402

client = TestClient(app)


def _sample_png_bytes() -> bytes:
    sc = generate_hemocytometer_image(
        name="server_v28_test",
        width=480,
        height=480,
        num_live=24,
        num_dead=8,
        clump_pairs=2,
        eyepiece_vignette=False,
        noise_std=0.005,
        seed=2828,
    )
    buf = io.BytesIO()
    sc.image.save(buf, format="PNG")
    return buf.getvalue()


SAMPLE_PNG = _sample_png_bytes()


# ---- FastAPI /api/analyze parameter validation & v2.8 summary fields ----


def test_analyze_default_returns_v28_summary_fields_and_csv_export():
    resp = client.post(
        "/api/analyze",
        files={"file": ("slide.png", SAMPLE_PNG, "image/png")},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    summary = body["summary"]
    params = body["params"]

    # Default v2.8 sample-type parameters
    assert params["cell_profile"] == "cell_line"
    assert params["expected_diameter_um"] == pytest.approx(14.0)
    assert params["stain_semantics"] == "trypan_live_dead"
    assert params["viability_applicable"] is True

    # New v2.8 summary fields present
    for key in (
        "range_status",
        "range_reason",
        "warning_codes",
        "viability_ci95_low",
        "viability_ci95_high",
        "packing_fraction",
        "unexplained_pct",
        "occupied_pct",
    ):
        assert key in summary, f"Missing summary key: {key}"

    assert isinstance(summary["warning_codes"], list)
    assert summary["range_status"] in ("none", "low_severe", "low_caution", "optimal", "crowded", "saturated")
    if summary["included_total"] > 0 and summary["viability_available"]:
        assert summary["viability_ci95_low"] is not None
        assert summary["viability_ci95_high"] is not None
        assert 0.0 <= summary["viability_ci95_low"] <= summary["viability_percent"] <= summary["viability_ci95_high"] <= 100.0

    # Both /api/export/summary.csv and /api/export/csv work and include v2.8 columns
    for endpoint in ("/api/export/summary.csv", "/api/export/csv"):
        csv_resp = client.post(
            endpoint,
            json={"analysis": body, "sample_name": "v28_check"},
        )
        assert csv_resp.status_code == 200, csv_resp.text
        rows = list(csv.DictReader(io.StringIO(csv_resp.text)))
        assert len(rows) == 1
        row = rows[0]
        for col in ("live_count", "dead_count", "total_count", "range_status", "range_reason", "unexplained_pct", "engine", "engine_version"):
            assert col in row, f"{endpoint} missing column {col}"
        assert row["engine"] == "python"


def test_analyze_nuclei_mode_via_form_and_json():
    # Form-field Nuclei mode
    resp_form = client.post(
        "/api/analyze",
        files={"file": ("nuclei.png", SAMPLE_PNG, "image/png")},
        data={"cell_profile": "nuclei"},
    )
    assert resp_form.status_code == 200, resp_form.text
    p_form = resp_form.json()["params"]
    s_form = resp_form.json()["summary"]
    assert p_form["cell_profile"] == "nuclei"
    assert p_form["expected_diameter_um"] == pytest.approx(8.0)
    assert p_form["stain_semantics"] == "stained_is_target"
    assert p_form["viability_applicable"] is False
    # Nuclei mode suppresses viability CIs when viability is not applicable
    assert s_form["viability_ci95_low"] is None
    assert s_form["viability_ci95_high"] is None

    # JSON params_json with explicit override of expected_diameter_um
    resp_json = client.post(
        "/api/analyze",
        files={"file": ("pbmc.png", SAMPLE_PNG, "image/png")},
        data={
            "params_json": json.dumps(
                {
                    "cell_profile": "pbmc_mixed",
                    "expected_diameter_um": 9.5,
                    "stain_semantics": "trypan_live_dead",
                    "viability_applicable": True,
                }
            )
        },
    )
    assert resp_json.status_code == 200, resp_json.text
    p_json = resp_json.json()["params"]
    assert p_json["cell_profile"] == "pbmc_mixed"
    assert p_json["expected_diameter_um"] == pytest.approx(9.5)
    assert p_json["stain_semantics"] == "trypan_live_dead"
    assert p_json["viability_applicable"] is True


@pytest.mark.parametrize(
    "bad_payload",
    [
        {"cell_profile": "unknown_organism"},
        {"cell_profile": ""},
        {"stain_semantics": "invalid_stain"},
        {"expected_diameter_um": -5.0},
        {"expected_diameter_um": 0.0},
        {"viability_applicable": "not_a_bool"},
    ],
)
def test_analyze_rejects_invalid_v28_params_with_400(bad_payload):
    resp = client.post(
        "/api/analyze",
        files={"file": ("slide.png", SAMPLE_PNG, "image/png")},
        data={"params_json": json.dumps(bad_payload)},
    )
    assert resp.status_code == 400, f"Expected 400 for {bad_payload}, got {resp.status_code}: {resp.text}"


def test_analyze_rejects_invalid_form_cell_profile_and_stain_semantics():
    resp_profile = client.post(
        "/api/analyze",
        files={"file": ("slide.png", SAMPLE_PNG, "image/png")},
        data={"cell_profile": "bogus_profile"},
    )
    assert resp_profile.status_code == 400

    resp_stain = client.post(
        "/api/analyze",
        files={"file": ("slide.png", SAMPLE_PNG, "image/png")},
        data={"stain_semantics": "bogus_stain"},
    )
    assert resp_stain.status_code == 400


# ---- Python Fluorescence Wilson Score 95% CI Parity ----


def test_wilson_ci95_matches_counting_engine_and_handles_zero():
    assert _wilson_ci95(0, 0) == (None, None)
    for pos, tot in ((0, 15), (13, 15), (15, 15), (30, 80), (90, 100)):
        fl_lo, fl_hi = _wilson_ci95(pos, tot)
        cnt_lo, cnt_hi = CountingEngine.wilson_viability_ci95(pos, tot)
        assert fl_lo == cnt_lo
        assert fl_hi == cnt_hi
        assert 0.0 <= fl_lo <= (100.0 * pos / tot) <= fl_hi <= 100.0


def test_fluorescence_channel_and_coexpression_wilson_cis():
    counts = {("GFP",): 18, ("RFP",): 12, ("GFP", "RFP"): 9, (): 21}
    synth = generate_synthetic_fluorescence(("GFP", "RFP"), counts, clump_pairs=8)
    res = analyze_brightfield_fluorescence(None, synth.channels, cells=synth.detected_cells())

    total = res.summary.total_count
    assert total == 60

    gfp = res.summary.channels["GFP"]
    exp_gfp_lo, exp_gfp_hi = _wilson_ci95(gfp.positive_count, total)
    assert gfp.percent_ci95_low == exp_gfp_lo
    assert gfp.percent_ci95_high == exp_gfp_hi
    assert gfp.percent_ci95_low < gfp.positive_percent < gfp.percent_ci95_high

    rfp = res.summary.channels["RFP"]
    exp_rfp_lo, exp_rfp_hi = _wilson_ci95(rfp.positive_count, total)
    assert rfp.percent_ci95_low == exp_rfp_lo
    assert rfp.percent_ci95_high == exp_rfp_hi

    # Coexpression classes (including negative) carry exact Wilson 95% CIs
    assert len(res.summary.coexpression) == 4
    for cls in res.summary.coexpression:
        c_lo, c_hi = _wilson_ci95(cls.count, total)
        assert cls.percent_ci95_low == c_lo
        assert cls.percent_ci95_high == c_hi
        assert 0.0 <= cls.percent_ci95_low <= cls.percent <= cls.percent_ci95_high <= 100.0

    # Serialization includes the new CI fields cleanly
    api_summary = res.to_api_dict()["summary"]
    assert api_summary["channels"]["GFP"]["percent_ci95_low"] == exp_gfp_lo
    assert api_summary["channels"]["GFP"]["percent_ci95_high"] == exp_gfp_hi
    assert all("percent_ci95_low" in c and "percent_ci95_high" in c for c in api_summary["coexpression"])

    # Re-gating preserves and recomputes Wilson CIs cleanly
    regated = regate_and_summarize(res.cell_results, res.summary, thresholds={"GFP": 1e9})
    assert regated.channels["GFP"].positive_count == 0
    assert regated.channels["GFP"].percent_ci95_low == 0.0
    assert regated.channels["GFP"].percent_ci95_high == _wilson_ci95(0, total)[1]


def test_fluorescence_zero_cells_gives_none_wilson_ci():
    synth = generate_synthetic_fluorescence(("GFP", "RFP"), {(): 0})
    res = analyze_brightfield_fluorescence(None, synth.channels, cells=[])
    assert res.summary.total_count == 0
    for ch in res.summary.channels.values():
        assert ch.percent_ci95_low is None
        assert ch.percent_ci95_high is None
        assert ch.live_percent_ci95_low is None
        assert ch.live_percent_ci95_high is None
    for cls in res.summary.coexpression:
        assert cls.percent_ci95_low is None
        assert cls.percent_ci95_high is None

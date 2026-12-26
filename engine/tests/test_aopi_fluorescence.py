"""Unit tests for AO/PI dual-fluorescence nucleated viability in Python engine."""

from __future__ import annotations

import numpy as np
import pytest

from cytocount.fluorescence import (
    analyze_brightfield_fluorescence,
    channel_preset,
    regate_and_summarize,
)
from cytocount.models import DetectedCell


def _make_aopi_scene():
    h = w = 240
    rng = np.random.default_rng(29)
    ao = rng.normal(14.0, 1.0, (h, w)).clip(0, 255).astype(np.uint8)
    pi = rng.normal(14.0, 1.0, (h, w)).clip(0, 255).astype(np.uint8)
    yy, xx = np.ogrid[:h, :w]

    # 12 live (AO+ PI-), 2 dead (AO+ PI+), 2 FRET-quenched dead (AO- PI+), 4 anucleate RBCs (AO- PI-)
    specs = (
        [("live", 105.0, 0.0)] * 12
        + [("dead_both", 70.0, 110.0)] * 2
        + [("dead_quenched", 0.0, 115.0)] * 2
        + [("rbc", 0.0, 0.0)] * 4
    )
    cells = []
    for i, (_kind, a_amp, p_amp) in enumerate(specs):
        cx = 28 + (i % 5) * 46
        cy = 30 + (i // 5) * 55
        disk = (xx - cx) ** 2 + (yy - cy) ** 2 <= 6**2
        ao[disk] = np.clip(ao[disk].astype(float) + a_amp, 0, 255).astype(np.uint8)
        pi[disk] = np.clip(pi[disk].astype(float) + p_amp, 0, 255).astype(np.uint8)
        cells.append(
            DetectedCell(
                id=i + 1,
                x=float(cx),
                y=float(cy),
                radius_px=6.0,
                diameter_um=12.0,
                area_px=113.0,
                circularity=0.95,
                solidity=0.98,
                is_live=True,
                confidence=0.95,
            )
        )
    return ao, pi, cells


def test_aopi_channel_presets():
    assert channel_preset("AO").name == "AO"
    assert channel_preset("Acridine Orange").name == "AO"
    assert channel_preset("PI").name == "PI"
    assert channel_preset("Propidium Iodide").name == "PI"


def test_aopi_excludes_rbcs_and_handles_pi_fret_quenching():
    ao, pi, cells = _make_aopi_scene()
    res = analyze_brightfield_fluorescence(
        None, {"AO": ao, "PI": pi}, cells=cells, cells_per_ml_per_count=10000.0
    )
    aopi = res.summary.aopi
    assert aopi is not None
    assert aopi.live_nucleated == 12
    assert aopi.dead_nucleated == 4
    assert aopi.double_positive_dead == 2
    assert aopi.pi_only_quenched_dead == 2
    assert aopi.total_nucleated == 16
    assert aopi.rbc_or_unlabeled_ignored == 4
    assert aopi.viability_percent == pytest.approx(75.0, abs=0.05)
    assert aopi.viability_ci95_low is not None and aopi.viability_ci95_low < 75.0
    assert aopi.viability_ci95_high is not None and aopi.viability_ci95_high > 75.0
    assert aopi.nucleated_concentration_per_ml == pytest.approx(160000.0)
    assert aopi.live_nucleated_concentration_per_ml == pytest.approx(120000.0)
    assert aopi.dead_nucleated_concentration_per_ml == pytest.approx(40000.0)

    # Re-gating PI above signal moves AO+PI+ dead to live and leaves AO-PI+ as unlabeled
    updated = regate_and_summarize(res.cell_results, res.summary, thresholds={"PI": 999.0})
    assert updated.aopi is not None
    assert updated.aopi.dead_nucleated == 0
    assert updated.aopi.live_nucleated == 14
    assert updated.aopi.viability_percent == pytest.approx(100.0)

"""Notebook search on a temporary database with fabricated records."""

import pytest

from cytocount.storage import SampleStore


@pytest.mark.parametrize("query", ["  run_01 ", "5%", "id_7", "O'Brien!_%", "%", "_", "!_"])
def test_history_search_treats_punctuation_literally(tmp_path, query):
    store = SampleStore(tmp_path / "notebook.db")
    analysis = {
        "image_width": 1,
        "image_height": 1,
        "summary": {
            "chamber_type": "", "grid_mode": "", "dilution_factor": 1,
            "included_live": 0, "included_dead": 0, "included_total": 0,
            "concentration_per_ml": 0, "mean_per_large_square": 0, "poisson_cv_percent": 0,
        },
        "quality": {"qc_status": ""},
    }
    store.save_sample(analysis, name="Run_01", project="Lot 5%", operator="ID_7", notes="O'Brien!_%")
    store.save_sample(analysis, name="RunX01", project="Lot 50", operator="IDX7", notes="O'Brien!XY")

    assert [row["name"] for row in store.list_samples(query)] == ["Run_01"]

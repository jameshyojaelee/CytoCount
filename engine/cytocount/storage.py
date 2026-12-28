"""Local SQLite persistence for saved cell count samples and detections."""

from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional


class SampleStore:
    """Thread-safe SQLite store for CytoCount lab history."""

    def __init__(self, db_path: str | Path = "data/samples.db") -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS samples (
                    id TEXT PRIMARY KEY,
                    created_at TEXT NOT NULL,
                    name TEXT NOT NULL,
                    project TEXT NOT NULL DEFAULT '',
                    operator TEXT NOT NULL DEFAULT '',
                    notes TEXT NOT NULL DEFAULT '',
                    chamber_type TEXT NOT NULL,
                    grid_mode TEXT NOT NULL,
                    dilution_factor REAL NOT NULL,
                    live_count INTEGER NOT NULL,
                    dead_count INTEGER NOT NULL,
                    total_count INTEGER NOT NULL,
                    viability_percent REAL,
                    concentration_per_ml REAL NOT NULL,
                    mean_per_square REAL NOT NULL,
                    poisson_cv_percent REAL NOT NULL,
                    qc_status TEXT NOT NULL,
                    image_width INTEGER NOT NULL,
                    image_height INTEGER NOT NULL,
                    thumbnail_b64 TEXT,
                    payload_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_samples_created ON samples(created_at DESC);
                """
            )

    def save_sample(
        self,
        analysis: Dict[str, Any],
        name: str = "Untitled Sample",
        project: str = "",
        operator: str = "",
        notes: str = "",
        thumbnail_b64: Optional[str] = None,
    ) -> Dict[str, Any]:
        sample_id = str(uuid.uuid4())
        created_at = datetime.now(timezone.utc).isoformat()
        summary = analysis["summary"]
        quality = analysis["quality"]

        stained = summary.get("viability_available", True)
        viab_val = float(summary["viability_percent"]) if stained and summary.get("viability_percent") is not None else None

        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO samples (
                    id, created_at, name, project, operator, notes,
                    chamber_type, grid_mode, dilution_factor,
                    live_count, dead_count, total_count,
                    viability_percent, concentration_per_ml, mean_per_square,
                    poisson_cv_percent, qc_status,
                    image_width, image_height, thumbnail_b64, payload_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    sample_id,
                    created_at,
                    name,
                    project,
                    operator,
                    notes,
                    summary["chamber_type"],
                    summary["grid_mode"],
                    float(summary["dilution_factor"]),
                    int(summary["included_live"]),
                    int(summary["included_dead"]),
                    int(summary["included_total"]),
                    viab_val,
                    float(summary["concentration_per_ml"]),
                    float(summary["mean_per_large_square"]),
                    float(summary["poisson_cv_percent"]),
                    quality["qc_status"],
                    int(analysis["image_width"]),
                    int(analysis["image_height"]),
                    thumbnail_b64,
                    json.dumps(analysis),
                ),
            )
        return self.get_sample(sample_id)  # type: ignore[return-value]

    def list_samples(self, query: str = "", limit: int = 100) -> List[Dict[str, Any]]:
        query = query.strip()
        with self._connect() as conn:
            if query:
                # History searches for literal text. Escape the escape character first.
                literal = query.replace("!", "!!").replace("%", "!%").replace("_", "!_")
                like = f"%{literal}%"
                rows = conn.execute(
                    """
                    SELECT id, created_at, name, project, operator, notes,
                           chamber_type, grid_mode, dilution_factor,
                           live_count, dead_count, total_count,
                           viability_percent, concentration_per_ml, mean_per_square,
                           poisson_cv_percent, qc_status, image_width, image_height, thumbnail_b64
                    FROM samples
                    WHERE name LIKE ? ESCAPE '!' OR project LIKE ? ESCAPE '!'
                       OR operator LIKE ? ESCAPE '!' OR notes LIKE ? ESCAPE '!'
                    ORDER BY created_at DESC LIMIT ?
                    """,
                    (like, like, like, like, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT id, created_at, name, project, operator, notes,
                           chamber_type, grid_mode, dilution_factor,
                           live_count, dead_count, total_count,
                           viability_percent, concentration_per_ml, mean_per_square,
                           poisson_cv_percent, qc_status, image_width, image_height, thumbnail_b64
                    FROM samples
                    ORDER BY created_at DESC LIMIT ?
                    """,
                    (limit,),
                ).fetchall()
        return [dict(r) for r in rows]

    def get_sample(self, sample_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM samples WHERE id = ?", (sample_id,)).fetchone()
        if not row:
            return None
        d = dict(row)
        d["analysis"] = json.loads(d.pop("payload_json"))
        if d["analysis"].get("summary", {}).get("viability_available") is False:
            d["viability_percent"] = None
        return d

    def delete_sample(self, sample_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM samples WHERE id = ?", (sample_id,))
        return cur.rowcount > 0

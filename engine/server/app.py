"""FastAPI backend + static Web Lab App for CytoCount 2.7."""

from __future__ import annotations

import base64
import io
import json
import math
import os
import re
from dataclasses import replace
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel

import cytocount
from cytocount import (
    CellDetector,
    CountingEngine,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
)
from cytocount.export import (
    export_detections_csv,
    export_pdf_report,
    export_summary_csv,
    render_annotated_image,
)
from cytocount.models import CountSummary
from cytocount.storage import SampleStore
from cytocount.synthetic import build_benchmark_suite

MAX_UPLOAD_BYTES = 30 * 1024 * 1024
MAX_IMAGE_PIXELS = 50_000_000
# Whole request body: JSON routes carry images as base64 (4/3 larger) next to the cell list
MAX_BODY_BYTES = 2 * MAX_UPLOAD_BYTES


def _repo_root() -> Optional[Path]:
    """The source checkout this file runs from, or None when installed from a wheel."""
    root = Path(__file__).resolve().parents[2]
    is_checkout = (root / "pyproject.toml").is_file() and (root / "engine" / "server" / "app.py").is_file()
    return root if is_checkout else None


def _resolve_web_dir() -> Path:
    root = _repo_root()
    if root and (root / "web" / "index.html").is_file():
        return root / "web"
    return Path(cytocount.__file__).resolve().parent / "_web"


def _resolve_data_dir() -> Path:
    override = os.environ.get("CYTOCOUNT_DATA_DIR", "").strip()
    if override:
        return Path(override).expanduser()
    root = _repo_root()
    if root:
        data = root / "data"
        if os.access(data if data.exists() else root, os.W_OK):
            return data
    return Path.home() / ".local" / "share" / "cytocount"


WEB_DIR = _resolve_web_dir()
DATA_DIR = _resolve_data_dir()


class BodySizeLimitMiddleware:
    """Reject oversized bodies before they are spooled to disk or held in memory."""

    def __init__(self, app: Any, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        detail = f"Request body exceeds {self.max_bytes // (1024 * 1024)} MB"
        declared = dict(scope["headers"]).get(b"content-length", b"")
        if declared.isdigit() and int(declared) > self.max_bytes:
            await JSONResponse({"detail": detail}, status_code=413)(scope, receive, send)
            return

        received = 0

        async def limited_receive() -> Any:
            # Chunked uploads declare no length, so count what arrives
            nonlocal received
            message = await receive()
            received += len(message.get("body", b""))
            if received > self.max_bytes:
                raise HTTPException(status_code=413, detail=detail)
            return message

        await self.app(scope, limited_receive, send)


app = FastAPI(title="CytoCount 2.7", version=cytocount.__version__)
app.add_middleware(BodySizeLimitMiddleware, max_bytes=MAX_BODY_BYTES)
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"http://(127\.0\.0\.1|localhost)(:[0-9]+)?",
    allow_methods=["*"],
    allow_headers=["*"],
)

store = SampleStore(DATA_DIR / "samples.db")

# In-memory cache of the most recent session image per client/session for fast export/layer rendering
_DEMO_CACHE: Dict[str, Any] = {}


def _get_demo_scenarios():
    if not _DEMO_CACHE:
        for sc in build_benchmark_suite():
            _DEMO_CACHE[sc.name] = sc
    return _DEMO_CACHE


def _img_to_b64_png(img: Image.Image, max_dim: Optional[int] = None) -> str:
    work = img
    if max_dim and max(img.size) > max_dim:
        scale = max_dim / float(max(img.size))
        work = img.resize((max(1, int(img.width * scale)), max(1, int(img.height * scale))), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    work.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _array_to_b64_png(arr) -> str:
    pil = Image.fromarray(arr, mode="L")
    return _img_to_b64_png(pil)


def _check_image_limits(raw: bytes) -> None:
    """Raise 413 or 400 for an image that is too large, reading only its header."""
    if len(raw) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail=f"Image exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MB")
    try:
        with Image.open(io.BytesIO(raw)) as img:
            width, height = img.size
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Cannot read image: {exc}") from exc
    if width * height > MAX_IMAGE_PIXELS:
        raise HTTPException(
            status_code=400,
            detail=f"Image is {width * height / 1e6:.0f} MP; the limit is {MAX_IMAGE_PIXELS // 1_000_000} MP",
        )


def _decode_b64_image(data_url: str) -> Image.Image:
    raw = data_url.split(",", 1)[1] if "," in data_url else data_url
    try:
        data = base64.b64decode(raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="image_b64 is not valid base64") from exc
    _check_image_limits(data)
    try:
        return Image.open(io.BytesIO(data)).convert("RGB")
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Cannot read image: {exc}") from exc


CELL_PROFILE_DEFAULTS: Dict[str, Dict[str, Any]] = {
    "cell_line": {
        "min_cell_diameter_um": 6.0,
        "max_cell_diameter_um": 34.0,
        "expected_diameter_um": 14.0,
        "min_circularity": 0.42,
        "min_solidity": 0.68,
        "max_aspect_ratio": 2.1,
        "stain_semantics": "trypan_live_dead",
        "viability_applicable": True,
    },
    "pbmc_mixed": {
        "min_cell_diameter_um": 4.0,
        "max_cell_diameter_um": 24.0,
        "expected_diameter_um": 7.5,
        "min_circularity": 0.42,
        "min_solidity": 0.68,
        "max_aspect_ratio": 2.1,
        "stain_semantics": "trypan_live_dead",
        "viability_applicable": True,
    },
    "large_primary": {
        "min_cell_diameter_um": 10.0,
        "max_cell_diameter_um": 50.0,
        "expected_diameter_um": 20.0,
        "min_circularity": 0.30,
        "min_solidity": 0.58,
        "max_aspect_ratio": 2.8,
        "stain_semantics": "trypan_live_dead",
        "viability_applicable": True,
    },
    "small_yeast": {
        "min_cell_diameter_um": 3.0,
        "max_cell_diameter_um": 12.0,
        "expected_diameter_um": 5.0,
        "min_circularity": 0.42,
        "min_solidity": 0.68,
        "max_aspect_ratio": 2.1,
        "stain_semantics": "trypan_live_dead",
        "viability_applicable": True,
    },
    "nuclei": {
        "min_cell_diameter_um": 4.0,
        "max_cell_diameter_um": 16.0,
        "expected_diameter_um": 8.0,
        "min_circularity": 0.42,
        "min_solidity": 0.68,
        "max_aspect_ratio": 2.1,
        "stain_semantics": "stained_is_target",
        "viability_applicable": False,
    },
}
VALID_STAIN_SEMANTICS = ("trypan_live_dead", "stained_is_target")


def _parse_params(data: Any, **defaults: Any) -> DetectionParams:
    """Build DetectionParams from a dict or JSON text; bad values are the caller's error, not a 500."""
    try:
        if isinstance(data, str):
            data = json.loads(data)
        if not isinstance(data, dict):
            raise ValueError("expected a JSON object")

        merged: Dict[str, Any] = {**defaults, **data}

        if "cell_profile" in merged and merged["cell_profile"] is not None:
            profile = merged["cell_profile"]
            if not isinstance(profile, str) or profile not in CELL_PROFILE_DEFAULTS:
                raise ValueError(
                    f"cell_profile must be one of {tuple(CELL_PROFILE_DEFAULTS)}, got {profile!r}"
                )
            # Apply profile defaults only for fields the caller did not explicitly provide
            profile_base = CELL_PROFILE_DEFAULTS[profile]
            merged = {**profile_base, **merged}

        if "stain_semantics" in merged and merged["stain_semantics"] is not None:
            sem = merged["stain_semantics"]
            if not isinstance(sem, str) or sem not in VALID_STAIN_SEMANTICS:
                raise ValueError(
                    f"stain_semantics must be one of {VALID_STAIN_SEMANTICS}, got {sem!r}"
                )

        if "expected_diameter_um" in merged and merged["expected_diameter_um"] is not None:
            val = merged["expected_diameter_um"]
            if isinstance(val, bool):
                raise ValueError(f"expected_diameter_um must be a positive number, got {val!r}")
            fval = float(val)
            if not math.isfinite(fval) or fval <= 0.0:
                raise ValueError(f"expected_diameter_um must be a positive finite number, got {val!r}")
            merged["expected_diameter_um"] = fval

        if "viability_applicable" in merged and merged["viability_applicable"] is not None:
            va = merged["viability_applicable"]
            if not isinstance(va, bool):
                raise ValueError(f"viability_applicable must be a boolean, got {va!r}")

        return DetectionParams.from_dict(merged)
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid parameters: {exc}") from exc


def _parse_corners(corners_json: Optional[str]) -> Optional[List[Tuple[float, float]]]:
    if not corners_json:
        return None
    try:
        corners = json.loads(corners_json)
        if not corners or len(corners) != 4:
            return None
        points = [(float(c[0]), float(c[1])) for c in corners]
        tl, tr, br, bl = points
        # Same output size as perspective_warp_rgb, which allocates it from the corners alone
        pixels = max(64, math.dist(tl, tr), math.dist(bl, br)) * max(64, math.dist(tl, bl), math.dist(tr, br))
    except (IndexError, KeyError, OverflowError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid corners: {exc}") from exc
    if not all(math.isfinite(v) for point in points for v in point) or pixels > MAX_IMAGE_PIXELS:
        raise HTTPException(status_code=400, detail="Corners are not finite or span more pixels than the image limit")
    return points


class RecomputeRequest(BaseModel):
    image_width: int
    image_height: int
    cells: List[Dict[str, Any]]
    calibration: Dict[str, Any]
    params: Dict[str, Any]
    unexplained_pct: Optional[float] = None
    occupied_pct: Optional[float] = None
    viability_available: Optional[bool] = None


class SeedingRequest(BaseModel):
    concentration_per_ml: float
    target_cells_per_well: float
    num_wells: int = 6
    volume_per_well_ml: float = 2.0
    overage_percent: float = 10.0
    use_live_only: bool = True
    viability_percent: float = 100.0


class SaveSampleRequest(BaseModel):
    name: str = "Untitled Sample"
    project: str = ""
    operator: str = ""
    notes: str = ""
    analysis: Dict[str, Any]
    thumbnail_b64: Optional[str] = None


class ExportRequest(BaseModel):
    analysis: Dict[str, Any]
    sample_name: str = "CytoCount"
    project: str = ""
    operator: str = ""
    notes: str = ""
    image_b64: Optional[str] = None


@app.get("/api/health")
def health() -> Dict[str, str]:
    return {"status": "ok", "version": cytocount.__version__}


@app.get("/api/demos")
def list_demos() -> List[Dict[str, Any]]:
    scenarios = _get_demo_scenarios()
    return [
        {
            "name": sc.name,
            "description": sc.description,
            "grid_mode": sc.grid_mode.value,
            "gt_count": len(sc.ground_truth),
            "gt_live": sum(1 for g in sc.ground_truth if g.is_live),
            "gt_dead": sum(1 for g in sc.ground_truth if not g.is_live),
        }
        for sc in scenarios.values()
    ]


@app.post("/api/demos/{demo_name}/analyze")
def analyze_demo(
    demo_name: str,
    params_json: Optional[str] = Form(default=None),
    cell_profile: Optional[str] = Form(default=None),
    expected_diameter_um: Optional[float] = Form(default=None),
    stain_semantics: Optional[str] = Form(default=None),
    viability_applicable: Optional[bool] = Form(default=None),
) -> Dict[str, Any]:
    scenarios = _get_demo_scenarios()
    if demo_name not in scenarios:
        raise HTTPException(status_code=404, detail=f"Demo '{demo_name}' not found")
    sc = scenarios[demo_name]
    raw_params: Any = params_json or {}
    if isinstance(raw_params, str):
        try:
            raw_params = json.loads(raw_params)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid parameters: {exc}") from exc
        if not isinstance(raw_params, dict):
            raise HTTPException(status_code=400, detail="Invalid parameters: expected a JSON object")
    else:
        raw_params = dict(raw_params)
    for k, v in (
        ("cell_profile", cell_profile),
        ("expected_diameter_um", expected_diameter_um),
        ("stain_semantics", stain_semantics),
        ("viability_applicable", viability_applicable),
    ):
        if v is not None:
            raw_params[k] = v
    params = _parse_params(raw_params, grid_mode=sc.grid_mode.value)

    res = CellDetector.analyze_image(sc.image, params=params, return_debug_layers=True)
    payload = res.to_api_dict()
    payload["image_b64"] = _img_to_b64_png(sc.image)
    payload["thumbnail_b64"] = _img_to_b64_png(sc.image, max_dim=180)
    payload["debug_layers_b64"] = {k: _array_to_b64_png(v) for k, v in res.debug_layers.items()}
    payload["demo_meta"] = {
        "name": sc.name,
        "description": sc.description,
        "gt_count": len(sc.ground_truth),
        "gt_live": sum(1 for g in sc.ground_truth if g.is_live),
        "gt_dead": sum(1 for g in sc.ground_truth if not g.is_live),
    }
    return payload


@app.post("/api/analyze")
def analyze_upload(
    file: UploadFile = File(...),
    params_json: Optional[str] = Form(default=None),
    corners_json: Optional[str] = Form(default=None),
    cell_profile: Optional[str] = Form(default=None),
    expected_diameter_um: Optional[float] = Form(default=None),
    stain_semantics: Optional[str] = Form(default=None),
    viability_applicable: Optional[bool] = Form(default=None),
) -> Dict[str, Any]:
    # Plain def: FastAPI runs it in a worker thread, so the CPU-heavy analysis does not block the event loop
    raw = file.file.read(MAX_UPLOAD_BYTES + 1)
    if not raw:
        raise HTTPException(status_code=400, detail="Empty file uploaded")
    _check_image_limits(raw)
    raw_params: Any = params_json or {}
    if isinstance(raw_params, str):
        try:
            raw_params = json.loads(raw_params)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"Invalid parameters: {exc}") from exc
        if not isinstance(raw_params, dict):
            raise HTTPException(status_code=400, detail="Invalid parameters: expected a JSON object")
    else:
        raw_params = dict(raw_params)
    for k, v in (
        ("cell_profile", cell_profile),
        ("expected_diameter_um", expected_diameter_um),
        ("stain_semantics", stain_semantics),
        ("viability_applicable", viability_applicable),
    ):
        if v is not None:
            raw_params[k] = v
    params = _parse_params(raw_params)
    corners = _parse_corners(corners_json)

    try:
        from cytocount.preprocessing import load_image_rgb, perspective_warp_rgb
        img = load_image_rgb(raw)
        if corners:
            img = perspective_warp_rgb(img, corners)
        res = CellDetector.analyze_image(img, params=params, return_debug_layers=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Image analysis failed: {exc}") from exc

    payload = res.to_api_dict()
    payload["image_b64"] = _img_to_b64_png(img, max_dim=1600)
    payload["thumbnail_b64"] = _img_to_b64_png(img, max_dim=180)
    payload["debug_layers_b64"] = {k: _array_to_b64_png(v) for k, v in res.debug_layers.items()}
    return payload


@app.post("/api/recompute")
def recompute_counts(req: RecomputeRequest) -> Dict[str, Any]:
    params = _parse_params(req.params)
    if req.image_width <= 0 or req.image_height <= 0:
        raise HTTPException(status_code=400, detail="image_width and image_height must be positive")
    try:
        cal_d = dict(req.calibration)
        cal_d["grid_mode"] = GridMode(cal_d["grid_mode"]) if isinstance(cal_d.get("grid_mode"), str) else params.grid_mode
        cal = GridCalibration(**{k: v for k, v in cal_d.items() if k in GridCalibration.__dataclass_fields__})

        cells = [
            DetectedCell(**{k: v for k, v in c.items() if k in DetectedCell.__dataclass_fields__})
            for c in req.cells
        ]
        for field_name in ("unexplained_pct", "occupied_pct"):
            val = getattr(req, field_name)
            if val is not None and not math.isfinite(float(val)):
                raise ValueError(f"{field_name} must be finite")

        def summarize(withheld: bool) -> CountSummary:
            return CountingEngine.summarize(
                cells=cells,
                calibration=cal,
                params=replace(params, viability_applicable=False) if withheld else params,
                image_size=(req.image_width, req.image_height),
                viability_available=True if withheld else req.viability_available,
                unexplained_pct=req.unexplained_pct,
                occupied_pct=req.occupied_pct,
            )

        # Viability that crowding, blur or small cells ruled out stays out. Only cells without color show a gray photo.
        summary = summarize(req.viability_available is False and not CountingEngine._cells_are_colorless(cells))
        if summary.viability_available and summary.range_status == "saturated":
            summary = summarize(True)
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid recompute request: {exc}") from exc
    return {
        "cells": [c.to_dict() for c in cells],
        "summary": summary.to_dict(),
    }


@app.post("/api/seeding")
def compute_seeding(req: SeedingRequest) -> Dict[str, Any]:
    try:
        for field_name in (
            "concentration_per_ml",
            "target_cells_per_well",
            "volume_per_well_ml",
            "overage_percent",
            "viability_percent",
        ):
            if not math.isfinite(getattr(req, field_name)):
                raise ValueError(f"{field_name} must be finite")
        plan = CountingEngine.seeding_plan(
            concentration_per_ml=req.concentration_per_ml,
            target_cells_per_well=req.target_cells_per_well,
            num_wells=req.num_wells,
            volume_per_well_ml=req.volume_per_well_ml,
            overage_percent=req.overage_percent,
            use_live_only=req.use_live_only,
            viability_percent=req.viability_percent,
        )
    except (TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid seeding request: {exc}") from exc
    return plan.to_dict()


@app.get("/api/samples")
def list_samples(q: str = Query(default="")) -> List[Dict[str, Any]]:
    return store.list_samples(query=q)


@app.post("/api/samples")
def save_sample(req: SaveSampleRequest) -> Dict[str, Any]:
    try:
        return store.save_sample(
            analysis=req.analysis,
            name=req.name,
            project=req.project,
            operator=req.operator,
            notes=req.notes,
            thumbnail_b64=req.thumbnail_b64,
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid sample payload: {exc}") from exc


@app.get("/api/samples/{sample_id}")
def get_sample(sample_id: str) -> Dict[str, Any]:
    item = store.get_sample(sample_id)
    if not item:
        raise HTTPException(status_code=404, detail="Sample not found")
    return item


@app.delete("/api/samples/{sample_id}")
def delete_sample(sample_id: str) -> Dict[str, bool]:
    ok = store.delete_sample(sample_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Sample not found")
    return {"deleted": True}


def _content_disposition(filename: str) -> str:
    clean = re.sub(r"[\r\n\"\\/]+", "_", filename).strip() or "cytocount_export"
    ascii_name = re.sub(r"[^\x20-\x7e]+", "_", clean)
    return f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(clean, errors="replace")}'


@app.post("/api/export/csv")
@app.post("/api/export/summary.csv")
def download_summary_csv(req: ExportRequest) -> Response:
    try:
        csv_text = export_summary_csv(
            req.analysis,
            sample_name=req.sample_name,
            project=req.project,
            operator=req.operator,
            notes=req.notes,
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid analysis payload: {exc}") from exc
    return Response(
        content=csv_text.encode("utf-8", errors="replace"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": _content_disposition(f"{req.sample_name}_summary.csv")},
    )


@app.post("/api/export/detections.csv")
def download_detections_csv(req: ExportRequest) -> Response:
    try:
        csv_text = export_detections_csv(req.analysis)
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid analysis payload: {exc}") from exc
    return Response(
        content=csv_text.encode("utf-8", errors="replace"),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": _content_disposition(f"{req.sample_name}_detections.csv")},
    )


@app.post("/api/export/report.pdf")
def download_pdf_report(req: ExportRequest) -> Response:
    img = _decode_b64_image(req.image_b64) if req.image_b64 else None
    try:
        pdf_bytes = export_pdf_report(
            req.analysis,
            image=img,
            sample_name=req.sample_name,
            project=req.project,
            operator=req.operator,
            notes=req.notes,
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid analysis payload: {exc}") from exc
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": _content_disposition(f"{req.sample_name}_report.pdf")},
    )


@app.post("/api/export/annotated.png")
def download_annotated_png(req: ExportRequest) -> Response:
    if not req.image_b64:
        raise HTTPException(status_code=400, detail="image_b64 is required")
    img = _decode_b64_image(req.image_b64)
    try:
        ann = render_annotated_image(img, req.analysis)
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"Invalid analysis payload: {exc}") from exc
    buf = io.BytesIO()
    ann.save(buf, format="PNG")
    return Response(
        content=buf.getvalue(),
        media_type="image/png",
        headers={"Content-Disposition": _content_disposition(f"{req.sample_name}_annotated.png")},
    )


@app.get("/", response_class=HTMLResponse)
def index() -> HTMLResponse:
    index_path = WEB_DIR / "index.html"
    if not index_path.exists():
        return HTMLResponse("<h1>CytoCount</h1><p>Static UI missing.</p>")
    return HTMLResponse(index_path.read_text(encoding="utf-8"))


if WEB_DIR.exists():
    app.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")


def main() -> None:
    import uvicorn
    # The API has no login: set CYTOCOUNT_HOST=0.0.0.0 only on a network you trust
    host = os.environ.get("CYTOCOUNT_HOST", "").strip() or "127.0.0.1"
    uvicorn.run("server.app:app", host=host, port=8765, reload=False)


if __name__ == "__main__":
    main()

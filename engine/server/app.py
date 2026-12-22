"""FastAPI backend + static Web Lab App for CytoCount 2.0."""

from __future__ import annotations

import base64
import io
import json
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel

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
from cytocount.storage import SampleStore
from cytocount.synthetic import build_benchmark_suite

WEB_DIR = Path(__file__).resolve().parents[2] / "web"
DATA_DIR = Path(__file__).resolve().parents[2] / "data"

app = FastAPI(title="CytoCount 2.0", version="2.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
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


def _decode_b64_image(data_url: str) -> Image.Image:
    raw = data_url.split(",", 1)[1] if "," in data_url else data_url
    return Image.open(io.BytesIO(base64.b64decode(raw))).convert("RGB")


class RecomputeRequest(BaseModel):
    image_width: int
    image_height: int
    cells: List[Dict[str, Any]]
    calibration: Dict[str, Any]
    params: Dict[str, Any]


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
    return {"status": "ok", "version": "2.0.0"}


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
) -> Dict[str, Any]:
    scenarios = _get_demo_scenarios()
    if demo_name not in scenarios:
        raise HTTPException(status_code=404, detail=f"Demo '{demo_name}' not found")
    sc = scenarios[demo_name]
    p_dict = json.loads(params_json) if params_json else {}
    if "grid_mode" not in p_dict:
        p_dict["grid_mode"] = sc.grid_mode.value
    params = DetectionParams.from_dict(p_dict)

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
async def analyze_upload(
    file: UploadFile = File(...),
    params_json: Optional[str] = Form(default=None),
    corners_json: Optional[str] = Form(default=None),
) -> Dict[str, Any]:
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="Empty file uploaded")

    p_dict = json.loads(params_json) if params_json else {}
    params = DetectionParams.from_dict(p_dict)
    corners = json.loads(corners_json) if corners_json else None

    try:
        from cytocount.preprocessing import load_image_rgb, perspective_warp_rgb
        img = load_image_rgb(raw)
        if corners and len(corners) == 4:
            img = perspective_warp_rgb(img, [(float(c[0]), float(c[1])) for c in corners])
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
    params = DetectionParams.from_dict(req.params)
    cal_d = dict(req.calibration)
    cal_d["grid_mode"] = GridMode(cal_d["grid_mode"]) if isinstance(cal_d.get("grid_mode"), str) else params.grid_mode
    cal = GridCalibration(**{k: v for k, v in cal_d.items() if k in GridCalibration.__dataclass_fields__})

    cells = [
        DetectedCell(**{k: v for k, v in c.items() if k in DetectedCell.__dataclass_fields__})
        for c in req.cells
    ]
    summary = CountingEngine.summarize(
        cells=cells,
        calibration=cal,
        params=params,
        image_size=(req.image_width, req.image_height),
    )
    return {
        "cells": [c.to_dict() for c in cells],
        "summary": summary.to_dict(),
    }


@app.post("/api/seeding")
def compute_seeding(req: SeedingRequest) -> Dict[str, Any]:
    plan = CountingEngine.seeding_plan(
        concentration_per_ml=req.concentration_per_ml,
        target_cells_per_well=req.target_cells_per_well,
        num_wells=req.num_wells,
        volume_per_well_ml=req.volume_per_well_ml,
        overage_percent=req.overage_percent,
        use_live_only=req.use_live_only,
        viability_percent=req.viability_percent,
    )
    return plan.to_dict()


@app.get("/api/samples")
def list_samples(q: str = Query(default="")) -> List[Dict[str, Any]]:
    return store.list_samples(query=q)


@app.post("/api/samples")
def save_sample(req: SaveSampleRequest) -> Dict[str, Any]:
    return store.save_sample(
        analysis=req.analysis,
        name=req.name,
        project=req.project,
        operator=req.operator,
        notes=req.notes,
        thumbnail_b64=req.thumbnail_b64,
    )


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


@app.post("/api/export/summary.csv")
def download_summary_csv(req: ExportRequest) -> Response:
    csv_text = export_summary_csv(
        req.analysis,
        sample_name=req.sample_name,
        project=req.project,
        operator=req.operator,
    )
    return Response(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{req.sample_name}_summary.csv"'},
    )


@app.post("/api/export/detections.csv")
def download_detections_csv(req: ExportRequest) -> Response:
    csv_text = export_detections_csv(req.analysis)
    return Response(
        content=csv_text,
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{req.sample_name}_detections.csv"'},
    )


@app.post("/api/export/report.pdf")
def download_pdf_report(req: ExportRequest) -> Response:
    img = _decode_b64_image(req.image_b64) if req.image_b64 else None
    pdf_bytes = export_pdf_report(
        req.analysis,
        image=img,
        sample_name=req.sample_name,
        project=req.project,
        operator=req.operator,
        notes=req.notes,
    )
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{req.sample_name}_report.pdf"'},
    )


@app.post("/api/export/annotated.png")
def download_annotated_png(req: ExportRequest) -> Response:
    if not req.image_b64:
        raise HTTPException(status_code=400, detail="image_b64 is required")
    img = _decode_b64_image(req.image_b64)
    ann = render_annotated_image(img, req.analysis)
    buf = io.BytesIO()
    ann.save(buf, format="PNG")
    return Response(
        content=buf.getvalue(),
        media_type="image/png",
        headers={"Content-Disposition": f'attachment; filename="{req.sample_name}_annotated.png"'},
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
    uvicorn.run("server.app:app", host="127.0.0.1", port=8765, reload=False)


if __name__ == "__main__":
    main()

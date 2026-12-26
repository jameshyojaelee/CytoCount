"""Zero-label metamorphic invariance and directional consistency suite for CytoCount.

Runs invariance transforms (90/180/270 deg rotations, horizontal/vertical flips, JPEG q75
recompression, +/-8% brightness shift, mild warm/cool white-balance shift) and directional
checks (4-quadrant split additivity + zero-count dummy detector negative control) on any
directory of images (defaulting to contract/images/ in CI or local photos via --dir).

Supports --check mode enforcing Gate G3:
  - median count shift <= 2%
  - 95th percentile count shift <= 5%
  - viability shift <= 2 pp
  - directional consistency and non-triviality (dummy zero-count detector fails)
"""

from __future__ import annotations

import argparse
import io
import json
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageOps

REPO_ROOT = Path(__file__).resolve().parents[2]
ENGINE_ROOT = REPO_ROOT / "engine"
if str(ENGINE_ROOT) not in sys.path:
    sys.path.insert(0, str(ENGINE_ROOT))
BENCH_ROOT = Path(__file__).resolve().parent
if str(BENCH_ROOT) not in sys.path:
    sys.path.insert(0, str(BENCH_ROOT))

from cytocount import CellDetector, DetectionParams  # noqa: E402
from cytocount.models import GridMode  # noqa: E402
from cytocount.synthetic import generate_hemocytometer_image  # noqa: E402
from tri_engine_runner import (  # noqa: E402
    DEFAULT_CV_CORE_JS,
    JS_BROWSER_MAX_SIDE,
    SWIFT_IOS_MAX_DIM,
    JsNodeRunner,
    load_manifest,
    resolve_swift_cli,
    run_python_engine,
    run_swift_engine,
)

DEFAULT_IMAGE_DIR = REPO_ROOT / "contract" / "images"
SUPPORTED_EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp", ".webp"}

# Gate G3 thresholds
GATE_G3_MEDIAN_COUNT_SHIFT_PCT = 2.0
GATE_G3_P95_COUNT_SHIFT_PCT = 5.0
GATE_G3_VIABILITY_SHIFT_PP = 2.0
QUADRANT_REL_TOLERANCE_PCT = 20.0
QUADRANT_ABS_TOLERANCE = 6


# --------------------------------------------------------------------------- transforms


def _jpeg_roundtrip(img: Image.Image, quality: int = 75) -> Image.Image:
    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=quality, subsampling=2)
    buf.seek(0)
    with Image.open(buf) as decoded:
        return decoded.convert("RGB")


def _brightness_shift(img: Image.Image, factor: float) -> Image.Image:
    arr = np.asarray(img.convert("RGB"), dtype=np.float32) * factor
    return Image.fromarray(np.clip(np.rint(arr), 0, 255).astype(np.uint8), mode="RGB")


def _white_balance_shift(img: Image.Image, gains: Tuple[float, float, float]) -> Image.Image:
    arr = np.asarray(img.convert("RGB"), dtype=np.float32)
    arr[..., 0] *= gains[0]
    arr[..., 1] *= gains[1]
    arr[..., 2] *= gains[2]
    return Image.fromarray(np.clip(np.rint(arr), 0, 255).astype(np.uint8), mode="RGB")


INVARIANCE_TRANSFORMS: List[Tuple[str, Callable[[Image.Image], Image.Image]]] = [
    ("rot90", lambda im: im.transpose(Image.Transpose.ROTATE_90)),
    ("rot180", lambda im: im.transpose(Image.Transpose.ROTATE_180)),
    ("rot270", lambda im: im.transpose(Image.Transpose.ROTATE_270)),
    ("flip_h", lambda im: im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)),
    ("flip_v", lambda im: im.transpose(Image.Transpose.FLIP_TOP_BOTTOM)),
    ("jpeg_q75", lambda im: _jpeg_roundtrip(im, quality=75)),
    ("bright_plus8", lambda im: _brightness_shift(im, 1.08)),
    ("bright_minus8", lambda im: _brightness_shift(im, 0.92)),
    ("wb_warm", lambda im: _white_balance_shift(im, (1.04, 1.00, 0.96))),
    ("wb_cool", lambda im: _white_balance_shift(im, (0.96, 1.00, 1.04))),
]


def split_into_quadrants(img: Image.Image) -> List[Image.Image]:
    w, h = img.size
    mx = w // 2
    my = h // 2
    return [
        img.crop((0, 0, mx, my)),
        img.crop((mx, 0, w, my)),
        img.crop((0, my, mx, h)),
        img.crop((mx, my, w, h)),
    ]


# --------------------------------------------------------------------------- image discovery & detector wrapper


def discover_inputs(
    image_dir: Path,
    manifest_path: Optional[Path] = None,
    max_images: Optional[int] = None,
) -> List[Dict[str, Any]]:
    mf = manifest_path or (image_dir / "manifest.json")
    if mf.exists():
        entries = load_manifest(mf)
    else:
        if not image_dir.exists():
            raise FileNotFoundError(f"Input directory not found: {image_dir}")
        files = sorted(
            p for p in image_dir.iterdir() if p.is_file() and p.suffix.lower() in SUPPORTED_EXTS
        )
        entries = [
            {"id": p.stem, "path": str(p.resolve()), "px_per_micron": None, "params": {}}
            for p in files
        ]

    if max_images is not None and max_images > 0:
        entries = entries[:max_images]
    return entries


class EngineInvoker:
    """Thin wrapper running Python, JS, JS-1600, Swift, or a dummy zero-count detector on PIL images."""

    def __init__(
        self,
        engine: str = "python",
        swift_cli: Optional[Path] = None,
        cv_core_js: Path = DEFAULT_CV_CORE_JS,
    ) -> None:
        self.engine = engine.strip().lower()
        self.swift_cli = resolve_swift_cli(swift_cli) if self.engine == "swift" else None
        self.cv_core_js = cv_core_js
        self._js_runner: Optional[JsNodeRunner] = None
        self._tmpdir: Optional[tempfile.TemporaryDirectory[str]] = None
        self._counter = 0

    def __enter__(self) -> "EngineInvoker":
        self._tmpdir = tempfile.TemporaryDirectory(prefix="cytocount_meta_")
        if self.engine in ("js", "js_1600"):
            self._js_runner = JsNodeRunner(cv_core_path=self.cv_core_js)
            self._js_runner.__enter__()
        elif self.engine == "swift" and self.swift_cli is None:
            raise FileNotFoundError("CytoCountCLI binary not found for swift metamorphic run")
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._js_runner is not None:
            self._js_runner.__exit__(exc_type, exc, tb)
            self._js_runner = None
        if self._tmpdir is not None:
            self._tmpdir.cleanup()
            self._tmpdir = None

    def analyze_pil(self, img: Image.Image, params: Dict[str, Any]) -> Dict[str, Any]:
        if self.engine == "dummy_zero":
            return {
                "included_total": 0,
                "included_live": 0,
                "included_dead": 0,
                "total_count": 0,
                "viability_percent": None,
                "viability_available": True,
                "px_per_micron": float(params.get("manual_px_per_micron") or 0.7),
                "qc_status": "pass",
            }
        if self.engine == "python":
            dp = DetectionParams.from_dict(params)
            res = CellDetector.analyze_image(img, params=dp, return_debug_layers=False)
            return {
                "included_total": res.summary.included_total,
                "included_live": res.summary.included_live,
                "included_dead": res.summary.included_dead,
                "total_count": res.summary.total_count,
                "viability_percent": res.summary.viability_percent if res.summary.included_total > 0 else None,
                "viability_available": res.summary.viability_available,
                "px_per_micron": res.calibration.px_per_micron,
                "qc_status": res.quality.qc_status,
            }

        assert self._tmpdir is not None
        self._counter += 1
        tmp_path = Path(self._tmpdir.name) / f"img_{self._counter:05d}.png"
        img.convert("RGB").save(tmp_path, format="PNG")

        if self.engine == "js":
            assert self._js_runner is not None
            return self._js_runner.run(tmp_path, params, max_side=None, engine_label="js")
        if self.engine == "js_1600":
            assert self._js_runner is not None
            return self._js_runner.run(tmp_path, params, max_side=JS_BROWSER_MAX_SIDE, engine_label="js_1600")
        if self.engine == "swift":
            assert self.swift_cli is not None
            return run_swift_engine(self.swift_cli, tmp_path, params, max_dimension=SWIFT_IOS_MAX_DIM)

        raise ValueError(f"Unsupported engine for metamorphic suite: {self.engine}")


# --------------------------------------------------------------------------- core suite


def _evaluate_detector(
    invoker: EngineInvoker,
    images: Sequence[Tuple[str, Image.Image, Dict[str, Any]]],
    transforms: Sequence[Tuple[str, Callable[[Image.Image], Image.Image]]] = INVARIANCE_TRANSFORMS,
    run_quadrant_test: bool = True,
) -> Dict[str, Any]:
    invariance_records: List[Dict[str, Any]] = []
    populated_rel_shifts: List[float] = []
    viability_shifts_pp: List[float] = []
    blank_abs_shifts: List[int] = []
    quadrant_records: List[Dict[str, Any]] = []
    nonzero_base_images = 0

    for img_id, base_img, raw_params in images:
        params = dict(raw_params or {})
        base = invoker.analyze_pil(base_img, params)
        base_count = int(base["included_total"])
        base_viab = base.get("viability_percent")
        base_viab_ok = bool(base.get("viability_available", True)) and base_viab is not None and base_count > 0
        if base_count > 0:
            nonzero_base_images += 1

        # 1) Invariance transforms
        for t_name, t_fn in transforms:
            t_img = t_fn(base_img)
            t_res = invoker.analyze_pil(t_img, params)
            t_count = int(t_res["included_total"])
            abs_diff = abs(t_count - base_count)
            rel_shift_pct = (100.0 * abs_diff / base_count) if base_count > 0 else None

            viab_shift_pp: Optional[float] = None
            t_viab = t_res.get("viability_percent")
            if base_viab_ok and t_res.get("viability_available", True) and t_viab is not None and t_count > 0:
                viab_shift_pp = abs(float(t_viab) - float(base_viab))
                viability_shifts_pp.append(viab_shift_pp)

            if base_count > 0 and rel_shift_pct is not None:
                populated_rel_shifts.append(rel_shift_pct)
            elif base_count == 0:
                blank_abs_shifts.append(abs_diff)

            invariance_records.append(
                {
                    "id": img_id,
                    "transform": t_name,
                    "base_count": base_count,
                    "transformed_count": t_count,
                    "abs_diff": abs_diff,
                    "rel_shift_pct": round(rel_shift_pct, 3) if rel_shift_pct is not None else None,
                    "base_viability_pct": round(float(base_viab), 2) if base_viab is not None else None,
                    "transformed_viability_pct": round(float(t_viab), 2) if t_viab is not None else None,
                    "viability_shift_pp": round(viab_shift_pp, 3) if viab_shift_pp is not None else None,
                }
            )

        # 2) Directional 4-quadrant additivity test (using free_fov at the calibrated scale so
        # full image vs sum of 4 tiles cover the exact same area without losing grid rulings).
        if run_quadrant_test:
            px_per_um = float(base.get("px_per_micron") or params.get("manual_px_per_micron") or 0.7)
            fov_params = dict(params)
            fov_params["grid_mode"] = "free_fov"
            fov_params["manual_px_per_micron"] = px_per_um
            fov_params["enable_grid_suppression"] = False
            fov_params["auto_deskew"] = False

            full_fov = invoker.analyze_pil(base_img, fov_params)
            full_count = int(full_fov["included_total"])
            quad_counts = [
                int(invoker.analyze_pil(q_img, fov_params)["included_total"])
                for q_img in split_into_quadrants(base_img)
            ]
            sum_quads = sum(quad_counts)
            abs_err = abs(sum_quads - full_count)
            rel_err_pct = (100.0 * abs_err / full_count) if full_count > 0 else (0.0 if sum_quads == 0 else 100.0)
            within_tol = abs_err <= max(QUADRANT_ABS_TOLERANCE, full_count * (QUADRANT_REL_TOLERANCE_PCT / 100.0))
            quadrant_records.append(
                {
                    "id": img_id,
                    "full_free_fov_count": full_count,
                    "quadrant_counts": quad_counts,
                    "quadrant_sum": sum_quads,
                    "abs_diff": abs_err,
                    "rel_diff_pct": round(rel_err_pct, 2),
                    "within_tolerance": bool(within_tol),
                }
            )

    # 3) Non-triviality directional probe: synthetic populated slide (~40 cells) vs synthetic blank (0 cells)
    # Ensures a constant/zero detector cannot pass by returning identical zeros on every image.
    probe_pop = generate_hemocytometer_image(
        name="meta_probe_populated",
        width=640,
        height=640,
        grid_mode=GridMode.SINGLE_SQUARE_1MM,
        num_live=32,
        num_dead=8,
        clump_pairs=2,
        eyepiece_vignette=False,
        seed=777,
    )
    probe_blank = generate_hemocytometer_image(
        name="meta_probe_blank",
        width=640,
        height=640,
        grid_mode=GridMode.SINGLE_SQUARE_1MM,
        num_live=0,
        num_dead=0,
        clump_pairs=0,
        eyepiece_vignette=False,
        seed=778,
    )
    probe_params = {
        "grid_mode": "free_fov",
        "manual_px_per_micron": probe_pop.px_per_micron,
        "enable_grid_suppression": False,
        "auto_deskew": False,
    }
    probe_pop_count = int(invoker.analyze_pil(probe_pop.image, probe_params)["included_total"])
    probe_blank_count = int(invoker.analyze_pil(probe_blank.image, probe_params)["included_total"])
    probe_quads = [
        int(invoker.analyze_pil(q, probe_params)["included_total"])
        for q in split_into_quadrants(probe_pop.image)
    ]
    nontrivial_ok = (probe_pop_count >= 15) and (probe_pop_count > probe_blank_count + 10) and (sum(probe_quads) >= 10)

    median_count_shift = float(np.median(populated_rel_shifts)) if populated_rel_shifts else None
    p95_count_shift = float(np.percentile(populated_rel_shifts, 95)) if populated_rel_shifts else None
    max_count_shift = float(np.max(populated_rel_shifts)) if populated_rel_shifts else None

    median_viab_shift = float(np.median(viability_shifts_pp)) if viability_shifts_pp else None
    p95_viab_shift = float(np.percentile(viability_shifts_pp, 95)) if viability_shifts_pp else None
    max_viab_shift = float(np.max(viability_shifts_pp)) if viability_shifts_pp else None

    # Per-transform breakdown
    by_transform: Dict[str, Any] = {}
    for t_name, _ in transforms:
        t_shifts = [r["rel_shift_pct"] for r in invariance_records if r["transform"] == t_name and r["rel_shift_pct"] is not None]
        t_vshifts = [r["viability_shift_pp"] for r in invariance_records if r["transform"] == t_name and r["viability_shift_pp"] is not None]
        by_transform[t_name] = {
            "n_populated": len(t_shifts),
            "median_count_shift_pct": round(float(np.median(t_shifts)), 3) if t_shifts else None,
            "p95_count_shift_pct": round(float(np.percentile(t_shifts, 95)), 3) if t_shifts else None,
            "median_viability_shift_pp": round(float(np.median(t_vshifts)), 3) if t_vshifts else None,
            "max_viability_shift_pp": round(float(np.max(t_vshifts)), 3) if t_vshifts else None,
        }

    quad_pass_rate = (
        sum(1 for q in quadrant_records if q["within_tolerance"]) / len(quadrant_records)
        if quadrant_records
        else 1.0
    )

    reasons: List[str] = []
    if not nontrivial_ok:
        reasons.append(
            f"Directional non-triviality failed (populated_probe={probe_pop_count}, "
            f"blank_probe={probe_blank_count}, probe_quad_sum={sum(probe_quads)})"
        )
    if nonzero_base_images == 0 and len(images) > 0:
        reasons.append("Detector returned 0 cells on all input images")
    if median_count_shift is not None and median_count_shift > GATE_G3_MEDIAN_COUNT_SHIFT_PCT:
        reasons.append(
            f"Median count shift {median_count_shift:.2f}% > {GATE_G3_MEDIAN_COUNT_SHIFT_PCT:.1f}%"
        )
    if p95_count_shift is not None and p95_count_shift > GATE_G3_P95_COUNT_SHIFT_PCT:
        reasons.append(
            f"95th percentile count shift {p95_count_shift:.2f}% > {GATE_G3_P95_COUNT_SHIFT_PCT:.1f}%"
        )
    if median_viab_shift is not None and median_viab_shift > GATE_G3_VIABILITY_SHIFT_PP:
        reasons.append(
            f"Median viability shift {median_viab_shift:.2f} pp > {GATE_G3_VIABILITY_SHIFT_PP:.1f} pp"
        )
    if quadrant_records and quad_pass_rate < 0.80:
        reasons.append(f"Quadrant additivity pass rate {quad_pass_rate * 100:.1f}% < 80%")

    return {
        "n_images": len(images),
        "n_nonzero_base_images": nonzero_base_images,
        "n_populated_pairs": len(populated_rel_shifts),
        "n_blank_pairs": len(blank_abs_shifts),
        "median_count_shift_pct": round(median_count_shift, 3) if median_count_shift is not None else None,
        "p95_count_shift_pct": round(p95_count_shift, 3) if p95_count_shift is not None else None,
        "max_count_shift_pct": round(max_count_shift, 3) if max_count_shift is not None else None,
        "median_viability_shift_pp": round(median_viab_shift, 3) if median_viab_shift is not None else None,
        "p95_viability_shift_pp": round(p95_viab_shift, 3) if p95_viab_shift is not None else None,
        "max_viability_shift_pp": round(max_viab_shift, 3) if max_viab_shift is not None else None,
        "blank_max_abs_shift": int(max(blank_abs_shifts)) if blank_abs_shifts else 0,
        "by_transform": by_transform,
        "quadrant_additivity": {
            "pass_rate": round(quad_pass_rate, 4),
            "tolerance_pct": QUADRANT_REL_TOLERANCE_PCT,
            "tolerance_abs": QUADRANT_ABS_TOLERANCE,
            "records": quadrant_records,
        },
        "nontrivial_probe": {
            "populated_count": probe_pop_count,
            "blank_count": probe_blank_count,
            "quadrant_counts": probe_quads,
            "passed": nontrivial_ok,
        },
        "gate_g3_passed": len(reasons) == 0,
        "gate_g3_failures": reasons,
        "invariance_records": invariance_records,
    }


def run_metamorphic_suite(
    images: Sequence[Tuple[str, Image.Image, Dict[str, Any]]],
    engine: str = "python",
    swift_cli: Optional[Path] = None,
    verify_dummy_control: bool = True,
) -> Dict[str, Any]:
    with EngineInvoker(engine=engine, swift_cli=swift_cli) as invoker:
        result = _evaluate_detector(invoker, images, transforms=INVARIANCE_TRANSFORMS, run_quadrant_test=True)

    dummy_control: Dict[str, Any] = {"checked": False}
    if verify_dummy_control:
        with EngineInvoker(engine="dummy_zero") as dummy_invoker:
            dummy_res = _evaluate_detector(
                dummy_invoker,
                images[:1],
                transforms=INVARIANCE_TRANSFORMS[:2],
                run_quadrant_test=True,
            )
        dummy_failed_as_expected = not dummy_res["gate_g3_passed"]
        dummy_control = {
            "checked": True,
            "dummy_failed_as_expected": dummy_failed_as_expected,
            "dummy_failure_reasons": dummy_res["gate_g3_failures"],
        }
        if not dummy_failed_as_expected:
            result["gate_g3_passed"] = False
            result["gate_g3_failures"].append("Negative control failed: dummy zero-count detector was not rejected")

    return {
        "schema_version": "1.0",
        "engine": engine,
        "thresholds": {
            "median_count_shift_pct": GATE_G3_MEDIAN_COUNT_SHIFT_PCT,
            "p95_count_shift_pct": GATE_G3_P95_COUNT_SHIFT_PCT,
            "viability_shift_pp": GATE_G3_VIABILITY_SHIFT_PP,
        },
        "result": result,
        "dummy_detector_control": dummy_control,
    }


def format_report_summary(report: Dict[str, Any]) -> str:
    r = report["result"]
    dc = report["dummy_detector_control"]
    status = "PASS" if r["gate_g3_passed"] else "FAIL"
    lines = [
        f"Metamorphic Suite [{report['engine']}] Gate G3: {status} ({r['n_images']} images, {r['n_populated_pairs']} populated pairs)",
        f"  Count shift: median={r['median_count_shift_pct']}% (<= {GATE_G3_MEDIAN_COUNT_SHIFT_PCT}%) | "
        f"p95={r['p95_count_shift_pct']}% (<= {GATE_G3_P95_COUNT_SHIFT_PCT}%) | max={r['max_count_shift_pct']}%",
        f"  Viability shift: median={r['median_viability_shift_pp']} pp (<= {GATE_G3_VIABILITY_SHIFT_PP} pp) | "
        f"p95={r['p95_viability_shift_pp']} pp | max={r['max_viability_shift_pp']} pp",
        f"  Quadrant additivity pass rate: {r['quadrant_additivity']['pass_rate'] * 100:.1f}% | "
        f"Non-trivial probe: pop={r['nontrivial_probe']['populated_count']} vs blank={r['nontrivial_probe']['blank_count']}",
    ]
    if dc.get("checked"):
        lines.append(
            f"  Dummy zero-count detector control: {'REJECTED (OK)' if dc['dummy_failed_as_expected'] else 'UNEXPECTED PASS'}"
        )
    if r["gate_g3_failures"]:
        for reason in r["gate_g3_failures"]:
            lines.append(f"  [failure] {reason}")
    return "\n".join(lines)


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run zero-label metamorphic invariance and directional consistency tests."
    )
    parser.add_argument(
        "--dir",
        dest="image_dir",
        type=Path,
        default=DEFAULT_IMAGE_DIR,
        help=f"Directory of images (default: {DEFAULT_IMAGE_DIR}).",
    )
    parser.add_argument("--manifest", type=Path, default=None, help="Optional explicit manifest JSON path.")
    parser.add_argument(
        "--engine",
        default="python",
        choices=("python", "js", "js_1600", "swift"),
        help="Engine under test (default: python).",
    )
    parser.add_argument("--swift-cli", type=Path, default=None, help="Explicit path to CytoCountCLI binary.")
    parser.add_argument("--max-images", type=int, default=None, help="Optional cap on number of images to test.")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Enforce Gate G3 thresholds and exit non-zero on failure.",
    )
    parser.add_argument("--output", "-o", type=Path, default=None, help="Optional path to save JSON report.")
    args = parser.parse_args(argv)

    entries = discover_inputs(args.image_dir, manifest_path=args.manifest, max_images=args.max_images)
    loaded: List[Tuple[str, Image.Image, Dict[str, Any]]] = []
    for e in entries:
        with Image.open(e["path"]) as raw:
            im = ImageOps.exif_transpose(raw).convert("RGB")
        params = dict(e.get("params") or {})
        if params.get("grid_mode") == "free_fov" and params.get("manual_px_per_micron") is None and e.get("px_per_micron"):
            params["manual_px_per_micron"] = float(e["px_per_micron"])
        loaded.append((e["id"], im, params))

    report = run_metamorphic_suite(
        images=loaded,
        engine=args.engine,
        swift_cli=args.swift_cli,
        verify_dummy_control=True,
    )
    print(format_report_summary(report))

    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    if args.check and not report["result"]["gate_g3_passed"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

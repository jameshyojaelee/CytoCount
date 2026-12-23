"""Multi-scale brightfield & Trypan Blue cell detector with watershed clump splitting."""

from __future__ import annotations

import time
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree
from skimage.segmentation import watershed

from .counting import CountingEngine
from .grid import GridAnalysis, GridDetector
from .models import (
    AnalysisResult,
    DetectionParams,
    DetectedCell,
    GridMode,
    QualityMetrics,
)
from .preprocessing import (
    ImagePreprocessor,
    PreprocessedImage,
    load_image_rgb,
    perspective_warp_rgb,
    rgb_to_hsv_array,
    rgb_to_lab_array,
)


# Live-cell size and ghost rules. The two TRUE_* / OUTER_* ratios were measured on synthetic ground truth
# and real Countess 3 captures; the rest were tuned on the Countess development dates.
TRUE_TO_OUTER_RADIUS = 0.84      # cell radius / radius where the dark rim has half recovered
OUTER_TO_RING_MAX = 1.5          # typical value 1.3; larger means the profile ran into a neighbor
GHOST_CENTER_DIST = 0.7          # outer radii: a weaker hit this close is a second hit on the same cell
GHOST_FAINT_DIST = 2.0           # outer radii: a hit this close ...
GHOST_FAINT_RATIO = 0.3          # ... with less than this fraction of the contrast is a halo artifact
NEUTRAL_RING_LAB_B = -2.0        # the dark ring of a live cell is above this; a gap between dead cells has a blue ring
INSIDE_DIST = 0.8                # outer radii: a dark hit this close is centered inside the live cell itself
FRINGE_MIRROR = 0.35             # b* on the opposite side of the live cell, relative to the hit, that marks a fringe
DARK_GHOST_DIST = 1.5            # outer radii: unstained dark hits this close are pieces of the rim
FRINGE_LAB_B = -12.0             # stained hits within 1 outer radius of a live cell and paler than this are color fringes

# Finding cells always uses the default stain thresholds, so the user's thresholds only decide live or dead.
STAIN_DEFAULTS = DetectionParams()
STAINED_SECTORS = 6              # of 8: stain surrounds a dead cell, but fringes and neighbors are one-sided

# Small cells: below about 7 working px the bright core of a live cell blurs away, but stain stays visible
HIGH_RES_DIM = 2048
MIN_WORKING_DIAMETER_PX = 6.5    # if the smallest accepted cell is below this, work at up to HIGH_RES_DIM ...
TUNED_PX_PER_UM = 0.57           # ... but no finer than the Countess tuning scale: 1.6x finer added 15% ghosts there
SMALL_CELL_PX = 7.0
TYPICAL_CELL_UM = 12.0           # expected size when nothing was detected
SMALL_CELL_WARNING = (
    "Cells are very small at this magnification (<7 px); live/dead viability may underestimate live cells "
    "- use 10x for viability."
)

# Images without usable color
GRAY_SPREAD = 4.0 / 255.0        # 99th percentile of max - min over the raw channels
MONO_CHROMA = 0.02               # 95th percentile of max - min after white balance
SATURATED = 0.94                 # raw level (slightly blurred) above which a pixel's color is false
DARK_CHANNEL = 0.06              # a channel with a darker background holds no usable signal
CLEAR_TINT_RATIO = 0.87          # darkest / brightest channel of the background: above this it is lamp color, not a filter
DEEP_TINT_RATIO = 0.5            # ... and below this the weak channels are too noisy to judge stain at all


class CellDetector:
    """Classical, deterministic, physics-grounded hemocytometer cell detector."""

    @staticmethod
    def analyze_image(
        source: Image.Image | str | bytes,
        params: Optional[DetectionParams] = None,
        corners: Optional[List[Tuple[float, float]]] = None,
        roi: Optional[Tuple[float, float, float, float]] = None,
        return_debug_layers: bool = False,
    ) -> AnalysisResult:
        t_start = time.perf_counter()
        p = params or DetectionParams()
        timings: Dict[str, float] = {}

        # 1) Load & normalize EXIF orientation
        t0 = time.perf_counter()
        img = load_image_rgb(source)
        if corners and len(corners) == 4:
            img = perspective_warp_rgb(img, corners)
        elif roi is not None:
            x, y, rw, rh = roi
            x0 = max(0, int(round(x)))
            y0 = max(0, int(round(y)))
            x1 = min(img.width, int(round(x + rw)))
            y1 = min(img.height, int(round(y + rh)))
            if x1 - x0 >= 32 and y1 - y0 >= 32:
                img = img.crop((x0, y0, x1, y1))
        timings["load_and_crop"] = round((time.perf_counter() - t0) * 1000.0, 2)

        # 2) Preprocess (FOV vignette, flat-fielding, focus/glare QC) and 3) grid detection & calibration
        prep, grid = CellDetector._prepare(img, p, timings)

        # 4) Cell detection + clump splitting + viability classification
        t0 = time.perf_counter()
        cells, debug_layers = CellDetector._detect_cells(
            prep=prep,
            grid=grid,
            params=p,
            return_debug_layers=return_debug_layers,
        )
        timings["cell_detection"] = round((time.perf_counter() - t0) * 1000.0, 2)

        # 5) Hemocytometer counting & QC
        t0 = time.perf_counter()
        has_color = CellDetector._shows_stain_color(img, prep, cells)
        if not has_color:
            for cell in cells:
                # Drop the camera tint, so a later recount from these cells also finds no color
                cell.is_live = True
                cell.hue = cell.saturation = cell.lab_a = cell.lab_b = 0.0
        summary = CountingEngine.summarize(
            cells=cells,
            calibration=grid.calibration,
            params=p,
            image_size=prep.original_size,
            viability_available=has_color,
        )
        diameters = [c.diameter_um for c in cells]
        cell_um = float(np.median(diameters)) if diameters else TYPICAL_CELL_UM
        if cell_um * grid.calibration.px_per_micron * prep.scale_factor < SMALL_CELL_PX:
            summary.warnings.append(SMALL_CELL_WARNING)
        quality = CellDetector._build_quality(prep, p, summary.warnings)
        timings["counting"] = round((time.perf_counter() - t0) * 1000.0, 2)
        timings["total"] = round((time.perf_counter() - t_start) * 1000.0, 2)

        return AnalysisResult(
            image_width=prep.original_size[0],
            image_height=prep.original_size[1],
            cells=cells,
            calibration=grid.calibration,
            quality=quality,
            summary=summary,
            params=p,
            timings_ms=timings,
            debug_layers=debug_layers if return_debug_layers else {},
        )

    @staticmethod
    def _prepare(
        img: Image.Image, p: DetectionParams, timings: Dict[str, float]
    ) -> Tuple[PreprocessedImage, GridAnalysis]:
        """Preprocess and calibrate, at a higher working resolution when cells would be only a few pixels wide."""
        def run(max_dim: int) -> Tuple[PreprocessedImage, GridAnalysis]:
            t0 = time.perf_counter()
            prep = ImagePreprocessor.preprocess(img, max_dim=max_dim)
            t1 = time.perf_counter()
            grid = GridDetector.analyze(
                flat_luma=prep.flat_luma,
                fov_mask=prep.fov_mask,
                grid_mode=p.grid_mode,
                manual_px_per_micron=p.manual_px_per_micron,
                enable_suppression=p.enable_grid_suppression,
                auto_deskew=p.auto_deskew,
                scale_factor=prep.scale_factor,
                chamber_type=p.chamber_type,
            )
            t2 = time.perf_counter()
            timings["preprocess"] = round(timings.get("preprocess", 0.0) + (t1 - t0) * 1000.0, 2)
            timings["grid_detection"] = round(timings.get("grid_detection", 0.0) + (t2 - t1) * 1000.0, 2)
            return prep, grid

        if p.grid_mode == GridMode.FULL_GRID_3MM:
            return run(max(p.max_processing_dim, HIGH_RES_DIM))  # 3 mm across 2048 px is the tuning scale
        prep, grid = run(p.max_processing_dim)
        px_per_um = grid.calibration.px_per_micron * prep.scale_factor
        if p.min_cell_diameter_um * px_per_um < MIN_WORKING_DIAMETER_PX and px_per_um > 0:
            finer_dim = min(HIGH_RES_DIM, max(img.size), int(max(prep.flat_luma.shape) * TUNED_PX_PER_UM / px_per_um))
            if finer_dim > 1.1 * p.max_processing_dim:
                prep, grid = run(finer_dim)
        return prep, grid

    @staticmethod
    def _detect_cells(
        prep: PreprocessedImage,
        grid: GridAnalysis,
        params: DetectionParams,
        return_debug_layers: bool = False,
    ) -> Tuple[List[DetectedCell], Dict[str, np.ndarray]]:
        h, w = prep.flat_luma.shape
        px_per_um_work = grid.calibration.px_per_micron * prep.scale_factor

        # Expected cell radius range in working pixels
        min_r = max(1.5, (params.min_cell_diameter_um * 0.5) * px_per_um_work)
        max_r = max(min_r + 2.2, (params.max_cell_diameter_um * 0.5) * px_per_um_work)
        max_r = min(max_r, min(h, w) * 0.12)

        # Color conversions on flat-fielded RGB (normalized around 0.80 so values fit [0, 1] without clipping bright halos)
        norm_rgb = np.clip(prep.flat_rgb * 0.80, 0.0, 1.0)
        hsv_h, hsv_s, hsv_v = rgb_to_hsv_array(norm_rgb)
        lab_l, lab_a, lab_b = rgb_to_lab_array(norm_rgb)
        signed_excess = prep.flat_rgb[..., 2] - prep.flat_rgb[..., 0]
        # Where the sensor saturates, the color is false: a bright live core under a warm lamp clips red and looks blue
        false_color = ndimage.maximum_filter(ndimage.gaussian_filter(prep.rgb.max(axis=2), sigma=1.0), size=3) >= SATURATED
        white = np.median(prep.rgb[prep.fov_mask], axis=0) if prep.fov_mask.any() else np.ones(3)
        if white.min() < CLEAR_TINT_RATIO * white.max():
            # JPEG keeps color at low resolution, so under a tinted lamp every bright spot shifts to blue.
            # Stain only darkens: anything brighter than the background says nothing about it.
            false_color |= prep.flat_luma > 1.02
        lab_b[false_color] = np.nan  # left out of every color average
        signed_excess[false_color] = 0.0

        # Signal channels
        luma = CellDetector._remove_rulings(prep, grid) if params.enable_grid_suppression else grid.inpainted_luma
        bright_core = np.clip(luma - 1.0, 0.0, 1.0)
        dark_body = np.clip(1.0 - luma, 0.0, 1.0)
        # Trypan blue excess from flat-fielded RGB (immune to gray grid lines!)
        blue_excess = np.clip(signed_excess, 0.0, 1.0)
        blue_lab_strength = np.nan_to_num(np.clip((-lab_b - 2.0) / 28.0, 0.0, 1.0))
        blue_signal = np.clip(blue_excess * 2.2 + 0.55 * blue_lab_strength, 0.0, 1.0)

        # Estimate background noise robustly inside FOV
        fov_vals = luma[prep.fov_mask]
        if fov_vals.size < 64:
            return [], {}
        bg_med = float(np.median(fov_vals))
        bg_mad = float(np.median(np.abs(fov_vals - bg_med)) * 1.4826)
        noise_sigma = max(0.012, bg_mad)

        # Pixel noise of the signed blue excess, for judging stain that is no darker than the background
        excess_vals = signed_excess[prep.fov_mask]
        excess_noise = float(np.median(np.abs(excess_vals - np.median(excess_vals))) * 1.4826)

        # Multi-scale LoG scales spanning [min_r, max_r]
        # For a circular blob of radius R, scale-normalized LoG peaks at sigma = R / sqrt(2)
        min_sigma = max(0.85, (min_r * 0.65) / np.sqrt(2.0))
        max_sigma = max(min_sigma + 0.6, (max_r * 0.80) / np.sqrt(2.0))
        max_sigma = min(max_sigma, 14.0)
        num_scales = int(np.clip(round(np.log2(max_sigma / min_sigma) * 2.4) + 2, 4, 6))
        sigmas = np.geomspace(min_sigma, max_sigma, num_scales)

        # Compute scale-normalized LoG stacks for:
        #   (A) Bright-core live cells: -sigma^2 * LoG(luma)
        #   (B) Dark/blue dead (or dark-mode) cells: -sigma^2 * LoG(dark_plus_blue)
        dark_combined = np.maximum(dark_body, blue_signal * 0.9)

        live_max_resp = np.zeros((h, w), dtype=np.float32)
        live_best_sigma = np.full((h, w), sigmas[0], dtype=np.float32)
        dark_max_resp = np.zeros((h, w), dtype=np.float32)
        dark_best_sigma = np.full((h, w), sigmas[0], dtype=np.float32)

        for s in sigmas:
            sf = float(s)
            log_live = -(sf * sf) * ndimage.gaussian_laplace(luma, sigma=sf)
            log_dark = -(sf * sf) * ndimage.gaussian_laplace(dark_combined, sigma=sf)

            better_live = log_live > live_max_resp
            live_max_resp = np.where(better_live, log_live, live_max_resp)
            live_best_sigma = np.where(better_live, sf, live_best_sigma)

            better_dark = log_dark > dark_max_resp
            dark_max_resp = np.where(better_dark, log_dark, dark_max_resp)
            dark_best_sigma = np.where(better_dark, sf, dark_best_sigma)

        # Zero out outside valid FOV (erode slightly so rim artifacts never trigger)
        border_margin = max(2, int(round(min_r * 0.6)))
        inner_fov = ndimage.binary_erosion(prep.fov_mask, iterations=border_margin)
        if not np.any(inner_fov):
            inner_fov = prep.fov_mask

        live_max_resp *= inner_fov
        dark_max_resp *= inner_fov

        # Sensitivity mapping: higher sensitivity lowers thresholds smoothly
        sens_scale = float(np.clip(1.65 - 1.18 * params.sensitivity, 0.45, 1.85))
        live_thresh = max(0.055 * sens_scale, noise_sigma * 2.6 * sens_scale)
        dark_thresh = max(0.072 * sens_scale, noise_sigma * 3.1 * sens_scale)

        # Foreground cell body mask (NO global fill_holes: avoids filling enclosed grid squares!)
        dark_fg_thresh = max(0.11 * sens_scale, noise_sigma * 3.6 * sens_scale)
        dark_fg = (dark_combined > dark_fg_thresh) & prep.fov_mask
        # Only morphologically open when cells are large enough not to be erased (skip at 4x!)
        if min_r >= 3.2:
            dark_fg = ndimage.binary_opening(dark_fg, iterations=1)
        dark_fg = ndimage.binary_closing(dark_fg, iterations=1)

        fg_mask = ((bright_core > max(0.050 * sens_scale, noise_sigma * 2.4)) | dark_fg) & prep.fov_mask

        raw_candidates: List[Dict[str, float]] = []

        # Local peak suppression window proportional to min_r
        peak_min_dist = max(2, int(round(min_r * 1.0)))
        peak_footprint = peak_min_dist * 2 + 1

        # (A) Bright-core live peaks: must actually be brighter than background (rejects dark-fiber sidelobes!)
        live_core_min = bg_med + max(0.036 * sens_scale, noise_sigma * 1.7)
        live_is_max = (
            (live_max_resp == ndimage.maximum_filter(live_max_resp, size=peak_footprint))
            & (live_max_resp >= live_thresh)
            & (luma >= live_core_min)
        )
        # Keep a mask of validated live-cell halo zones so their dark Becke rings don't spawn ghost dark detections!
        live_halo_exclusion = np.zeros((h, w), dtype=bool)
        stained_body_exclusion = np.zeros((h, w), dtype=bool)
        ly, lx = np.where(live_is_max)
        for y, x in zip(ly, lx):
            score = float(live_max_resp[y, x])
            r_est = float(live_best_sigma[y, x] * np.sqrt(2.0))
            raw_candidates.append({
                "x": float(x),
                "y": float(y),
                "r": r_est,
                "score": score,
                "channel": 0.0,  # bright-core
                "split": 0.0,
            })

        # First validate bright-core live candidates so we know exact live halo rings before dark-channel pass
        inv_scale = 1.0 / max(prep.scale_factor, 1e-6)
        sector_angles = np.linspace(0.0, 2.0 * np.pi, 8, endpoint=False)
        # The user's live/dead call for each validated cell, held back until the set of cells is final.
        # Until then ``cell.id`` indexes this list and ``cell.is_live`` means "not stained by the default thresholds".
        dead_calls: List[bool] = []
        validated_live: List[DetectedCell] = []
        live_work_circles: List[Tuple[float, float, float]] = []

        for cand in raw_candidates:
            cx, cy, r_w = cand["x"], cand["y"], cand["r"]
            if r_w < min_r * 0.60 or r_w > max_r * 1.25:
                continue
            cell = CellDetector._validate_candidate(
                cand=cand,
                luma=luma,
                prep=prep,
                grid=grid,
                fg_mask=fg_mask,
                hsv=(hsv_h, hsv_s, hsv_v),
                lab=(lab_l, lab_a, lab_b),
                params=params,
                sens_scale=sens_scale,
                noise_sigma=noise_sigma,
                live_thresh=live_thresh,
                inv_scale=inv_scale,
                sector_angles=sector_angles,
                is_bright_channel=True,
                live_work_circles=[],
                signed_excess=signed_excess,
                excess_noise=excess_noise,
                min_r=min_r,
                dead_calls=dead_calls,
            )
            if cell is not None:
                validated_live.append(cell)
                live_work_circles.append((cx, cy, r_w))
                # Mark the live cell's Becke ring (up to 1.25*r) in exclusion mask for non-blue dark channel
                rr = int(np.ceil(r_w * 1.25))
                x0, x1 = max(0, int(round(cx)) - rr), min(w, int(round(cx)) + rr + 1)
                y0, y1 = max(0, int(round(cy)) - rr), min(h, int(round(cy)) + rr + 1)
                yy_e, xx_e = np.mgrid[y0:y1, x0:x1]
                exclusion = live_halo_exclusion if cell.is_live else stained_body_exclusion
                exclusion[y0:y1, x0:x1] |= ((xx_e - cx) ** 2 + (yy_e - cy) ** 2) <= (r_w * 1.25) ** 2

        # (B) Dark / Trypan Blue peaks + Watershed clump splitting
        # Exclude non-blue pixels belonging to validated live cells' dark Becke rings!
        is_blue_pixel = (blue_excess >= STAIN_DEFAULTS.blue_excess_threshold * 0.8) | (lab_b <= STAIN_DEFAULTS.blue_lab_b_threshold * 0.85)
        dark_fg_clean = dark_fg & ((~live_halo_exclusion) | is_blue_pixel) & ~stained_body_exclusion
        edt = ndimage.distance_transform_edt(dark_fg_clean).astype(np.float32)

        dark_candidates: List[Dict[str, float]] = []
        if params.split_clumps and np.any(dark_fg_clean):
            edt_norm = edt / max(float(max_r), 1.0)
            dark_elevation = dark_max_resp + 0.14 * edt_norm
            dark_is_max = (
                (dark_elevation == ndimage.maximum_filter(dark_elevation, size=peak_footprint))
                & (dark_max_resp >= dark_thresh)
                & dark_fg_clean
            )
            markers, n_seeds = ndimage.label(dark_is_max)
            cc_labels, _ = ndimage.label(dark_fg_clean)
            if n_seeds > 0:
                ws_labels = watershed(-dark_elevation, markers, mask=dark_fg_clean)
                cc_seed_counts: Dict[int, int] = {}
                cc_shapes: Dict[int, Tuple[float, float]] = {}
                ws_slices = ndimage.find_objects(ws_labels)
                for idx, sl in enumerate(ws_slices, start=1):
                    if sl is None:
                        continue
                    sub = ws_labels[sl] == idx
                    cc_id = int(cc_labels[sl][sub][0])
                    cc_seed_counts[cc_id] = cc_seed_counts.get(cc_id, 0) + 1

                # Precompute aspect ratio of original connected components to reject dust fibers
                cc_slices = ndimage.find_objects(cc_labels)
                for cc_id, csl in enumerate(cc_slices, start=1):
                    if csl is None:
                        continue
                    cmask = cc_labels[csl] == cc_id
                    cc_shapes[cc_id] = CellDetector._region_shape(cmask)

                for idx, sl in enumerate(ws_slices, start=1):
                    if sl is None:
                        continue
                    sub_mask = ws_labels[sl] == idx
                    area = int(sub_mask.sum())
                    min_area = max(5, int(np.pi * (min_r * 0.55) ** 2))
                    if area < min_area:
                        continue
                    r_eq = float(np.sqrt(area / np.pi))
                    if r_eq < min_r * 0.60 or r_eq > max_r * 1.45:
                        continue

                    ys_sub, xs_sub = np.where(sub_mask)
                    cy = float(sl[0].start + np.mean(ys_sub))
                    cx = float(sl[1].start + np.mean(xs_sub))
                    sub_resp = dark_max_resp[sl][sub_mask]
                    score = float(np.max(sub_resp))
                    if score < dark_thresh:
                        continue

                    circ, aspect = CellDetector._region_shape(sub_mask)
                    if circ < params.min_circularity * 0.85 or aspect > params.max_aspect_ratio:
                        continue

                    cc_id = int(cc_labels[sl][sub_mask][0])
                    n_in_cc = cc_seed_counts.get(cc_id, 1)
                    was_split = 1.0 if n_in_cc > 1 else 0.0

                    # If unsplit parent component is a long thin dust fiber (and not blue), skip!
                    cc_circ, cc_aspect = cc_shapes.get(cc_id, (circ, aspect))
                    sub_blue = float(np.mean(blue_excess[sl][sub_mask]))
                    if sub_blue < STAIN_DEFAULTS.blue_excess_threshold * 0.7 and cc_aspect > 2.35 and cc_circ < 0.45:
                        continue

                    best_s = float(dark_best_sigma[int(round(cy)), int(round(cx))])
                    r_log = best_s * np.sqrt(2.0)
                    r_est = float(np.clip(0.55 * r_eq + 0.45 * r_log, min_r * 0.75, max_r * 1.15))

                    dark_candidates.append({
                        "x": cx,
                        "y": cy,
                        "r": r_est,
                        "score": score,
                        "channel": 1.0,  # dark/blue
                        "split": was_split,
                        "circularity": circ,
                    })
        else:
            dark_is_max = (
                (dark_max_resp == ndimage.maximum_filter(dark_max_resp, size=peak_footprint))
                & (dark_max_resp >= dark_thresh)
                & dark_fg_clean
            )
            dy, dx = np.where(dark_is_max)
            for y, x in zip(dy, dx):
                score = float(dark_max_resp[y, x])
                r_est = float(dark_best_sigma[y, x] * np.sqrt(2.0))
                dark_candidates.append({
                    "x": float(x),
                    "y": float(y),
                    "r": r_est,
                    "score": score,
                    "channel": 1.0,
                    "split": 0.0,
                })

        validated_dark: List[DetectedCell] = []
        for cand in dark_candidates:
            cx, cy, r_w = cand["x"], cand["y"], cand["r"]
            if r_w < min_r * 0.65 or r_w > max_r * 1.25:
                continue
            cell = CellDetector._validate_candidate(
                cand=cand,
                luma=luma,
                prep=prep,
                grid=grid,
                fg_mask=fg_mask,
                hsv=(hsv_h, hsv_s, hsv_v),
                lab=(lab_l, lab_a, lab_b),
                params=params,
                sens_scale=sens_scale,
                noise_sigma=noise_sigma,
                live_thresh=live_thresh,
                inv_scale=inv_scale,
                sector_angles=sector_angles,
                is_bright_channel=False,
                live_work_circles=live_work_circles,
                signed_excess=signed_excess,
                excess_noise=excess_noise,
                min_r=min_r,
                dead_calls=dead_calls,
            )
            if cell is not None:
                validated_dark.append(cell)

        # Remove ghosts between and beside live cells, using each cell's measured outer radius
        validated_live = CellDetector._refine_live_cells(validated_live, luma, bg_med, prep.scale_factor, px_per_um_work, params)
        validated_live = CellDetector._drop_gaps(validated_live, validated_dark, lab_b, prep.scale_factor)
        validated = validated_live + CellDetector._drop_rim_fragments(validated_dark, validated_live, lab_b, prep.scale_factor)

        # Circle-overlap Non-Maximum Suppression (deduplicate bright/dark double-hits)
        kept = CellDetector._nms_circles(validated, iou_threshold=params.nms_iou_threshold)

        # Cells are final: only now apply the user's stain thresholds, so changing them never adds or removes a cell
        for cell in kept:
            cell.is_live = not dead_calls[cell.id]

        # Assign stable IDs sorted top-to-bottom, left-to-right
        kept.sort(key=lambda c: (round(c.y / 20.0), c.x))
        for i, cell in enumerate(kept, start=1):
            cell.id = i

        debug_layers: Dict[str, np.ndarray] = {}
        if return_debug_layers:
            debug_layers = {
                "illumination": np.clip(prep.illumination * 255.0, 0, 255).astype(np.uint8),
                "flat_luma": np.clip(prep.flat_luma * 180.0, 0, 255).astype(np.uint8),
                "grid_mask": (grid.grid_mask.astype(np.uint8) * 255),
                "blue_map": np.clip(blue_signal * 255.0, 0, 255).astype(np.uint8),
                "fov_mask": (prep.fov_mask.astype(np.uint8) * 255),
                "log_response": np.clip(np.maximum(live_max_resp, dark_max_resp) * 600.0, 0, 255).astype(np.uint8),
            }

        return kept, debug_layers

    @staticmethod
    def _validate_candidate(
        cand: Dict[str, float],
        luma: np.ndarray,
        prep: PreprocessedImage,
        grid: GridAnalysis,
        fg_mask: np.ndarray,
        hsv: Tuple[np.ndarray, np.ndarray, np.ndarray],
        lab: Tuple[np.ndarray, np.ndarray, np.ndarray],
        params: DetectionParams,
        sens_scale: float,
        noise_sigma: float,
        live_thresh: float,
        inv_scale: float,
        sector_angles: np.ndarray,
        is_bright_channel: bool,
        live_work_circles: List[Tuple[float, float, float]],
        signed_excess: np.ndarray,
        excess_noise: float,
        min_r: float,
        dead_calls: List[bool],
    ) -> Optional[DetectedCell]:
        h, w = luma.shape
        hsv_h, hsv_s, hsv_v = hsv
        lab_l, lab_a, lab_b = lab
        cx, cy, r_w = cand["x"], cand["y"], cand["r"]

        patch_r = max(5, int(np.ceil(r_w * 1.85)))
        x0, x1 = max(0, int(round(cx)) - patch_r), min(w, int(round(cx)) + patch_r + 1)
        y0, y1 = max(0, int(round(cy)) - patch_r), min(h, int(round(cy)) + patch_r + 1)
        if x1 - x0 < 5 or y1 - y0 < 5:
            return None

        yy, xx = np.mgrid[y0:y1, x0:x1]
        dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
        angles = np.arctan2(yy - cy, xx - cx)

        core_mask = dist <= max(1.1, r_w * 0.58)
        body_mask = dist <= max(1.8, r_w * 1.12)
        ring_mask = (dist >= max(1.2, r_w * 0.72)) & (dist <= max(2.6, r_w * 1.32))
        bg_ring_mask = (dist >= max(2.2, r_w * 1.32)) & (dist <= max(4.2, r_w * 1.82))

        if not np.any(core_mask) or not np.any(bg_ring_mask):
            return None

        patch_luma = luma[y0:y1, x0:x1]
        patch_raw_luma = prep.flat_luma[y0:y1, x0:x1]
        patch_excess = signed_excess[y0:y1, x0:x1]
        patch_fg = fg_mask[y0:y1, x0:x1]
        patch_grid = grid.grid_mask[y0:y1, x0:x1]

        core_luma = float(np.mean(patch_luma[core_mask]))
        bg_luma = float(np.median(patch_luma[bg_ring_mask]))
        core_contrast = core_luma - bg_luma

        # Angular surround check using continuous sector bins (works cleanly even at small 4x radii!)
        sector_idx = np.floor(((angles + np.pi) / (2.0 * np.pi)) * 8.0).astype(int) % 8

        # Color features, always from the original flat-fielded RGB, never from the image without ruling lines
        mean_h = float(CellDetector._circular_hue_mean(hsv_h[y0:y1, x0:x1][core_mask]))
        mean_s = float(np.mean(hsv_s[y0:y1, x0:x1][core_mask]))
        mean_v = float(np.mean(hsv_v[y0:y1, x0:x1][core_mask]))
        mean_lab_l = float(np.mean(lab_l[y0:y1, x0:x1][core_mask]))
        mean_lab_a = float(np.mean(lab_a[y0:y1, x0:x1][core_mask]))
        patch_lab_b = lab_b[y0:y1, x0:x1]
        true_color = np.isfinite(patch_lab_b)
        core_color = core_mask & true_color
        core_lab_b = float(np.mean(patch_lab_b[core_color])) if np.any(core_color) else 0.0
        core_excess = float(np.mean(patch_excess[core_color])) if np.any(core_color) else 0.0

        # Stain anywhere in the body counts, so a dead cell with a bright center is still dead. For a bright hit
        # the radius is that of the bright center, and the body reaches further out.
        whole_body = true_color & (dist <= r_w * (1.5 if is_bright_channel else 1.12))
        body_lab_b = CellDetector._surrounding_mean(patch_lab_b, whole_body, sector_idx)
        body_excess = -CellDetector._surrounding_mean(-patch_excess, whole_body, sector_idx)
        stain_lab_b, stain_excess = core_lab_b, core_excess
        if is_bright_channel or core_lab_b > STAIN_DEFAULTS.blue_lab_b_threshold:
            stain_lab_b, stain_excess = min(core_lab_b, body_lab_b), max(core_excess, body_excess)

        def has_stain(t: DetectionParams) -> bool:
            """Blue b* is required, plus either a blue excess or a blue hue."""
            lo, hi = t.blue_hue_min, t.blue_hue_max
            in_hue = (lo <= mean_h <= hi) if lo <= hi else (mean_h >= lo or mean_h <= hi)
            return stain_lab_b <= t.blue_lab_b_threshold and (
                stain_excess >= t.blue_excess_threshold or (in_hue and mean_s >= t.min_blue_saturation)
            )

        is_stained = has_stain(STAIN_DEFAULTS)
        # A stained cell with a bright center can match the background in brightness, but not in blue excess
        excess_contrast = stain_excess - float(np.median(patch_excess[bg_ring_mask]))
        stands_out_by_color = is_stained and r_w >= min_r and excess_contrast >= max(
            0.07 * sens_scale, 6.0 * excess_noise / np.sqrt(np.count_nonzero(core_mask))
        )

        ring_luma = float(np.mean(patch_luma[ring_mask])) if np.any(ring_mask) else bg_luma
        halo_contrast = core_luma - ring_luma

        if is_bright_channel and not (is_stained and core_contrast < -0.04):
            if core_contrast < max(0.032 * sens_scale, noise_sigma * 1.6):
                return None
            dark_sectors = 0
            sector_thresh = core_luma - max(0.065 * sens_scale, noise_sigma * 2.3)
            for s in range(8):
                sm = ring_mask & (sector_idx == s)
                if np.any(sm) and float(np.min(patch_luma[sm])) < sector_thresh:
                    dark_sectors += 1
            if dark_sectors < 6:
                return None
        else:
            # Dark / dead channel
            stands_out_by_luma = -core_contrast >= max(0.09 * sens_scale, noise_sigma * 3.2)
            if not (stands_out_by_luma or stands_out_by_color):
                return None
            # Non-blue dark candidates right next to a validated live cell are almost always dark Becke-ring fragments!
            if not is_stained:
                for lx, ly, lr in live_work_circles:
                    if np.hypot(cx - lx, cy - ly) < (lr + r_w) * 0.95:
                        return None
                # Also reject non-blue dark candidates whose local neighborhood is elongated (dust fibers!)
                wide_mask = dist <= max(3.5, r_w * 1.85)
                dark_weights = np.clip(bg_luma - patch_luma, 0.0, 1.0) * wide_mask
                wide_aspect, _, _ = CellDetector._patch_morphology(dark_weights, patch_fg, body_mask, None)
                if wide_aspect > 1.75:
                    return None
                # Non-blue dark candidates (defocused live cells) must be strictly dark & round, never bright-cored
                if float(np.max(patch_luma[core_mask])) > bg_luma + 0.04:
                    return None
                # Require higher contrast & all-around surround for non-blue dark hits to prevent fiber end-caps
                if -core_contrast < max(0.16 * sens_scale, noise_sigma * 4.8):
                    return None

            bright_sectors = 0
            outer_thresh = core_luma + max(0.075 * sens_scale, noise_sigma * 2.5)
            for s in range(8):
                sm = bg_ring_mask & (sector_idx == s)
                if not np.any(sm):
                    continue
                if stands_out_by_luma:
                    bright_sectors += float(np.max(patch_luma[sm])) > outer_thresh
                else:
                    bright_sectors += float(np.mean(patch_excess[sm])) < stain_excess - 0.5 * excess_contrast
            min_bright_sec = 5 if is_stained else 7
            if bright_sectors < min_bright_sec:
                return None

        # Morphology checks on candidate body
        patch_dev = np.abs(patch_luma - bg_luma) * body_mask
        aspect, solidity, circ = CellDetector._patch_morphology(patch_dev, patch_fg, body_mask, cand.get("circularity"))
        if aspect > params.max_aspect_ratio:
            return None
        if circ < params.min_circularity or solidity < params.min_solidity:
            return None

        # Guard against residual grid line / intersection false positives
        grid_overlap = float(np.mean(patch_grid[core_mask]))
        if grid_overlap > 0.45 and core_contrast < 0.04 and not is_stained:
            non_grid_body = body_mask & (~patch_grid)
            if not np.any(non_grid_body):
                return None
            off_line_dev = float(np.mean(np.abs(patch_raw_luma[non_grid_body] - bg_luma)))
            if off_line_dev < max(0.06, noise_sigma * 2.8):
                return None

        # Confidence score in [0.5, 0.99]
        base_conf = float(np.clip(cand["score"] / max(live_thresh * 2.2, 0.12), 0.35, 0.96))
        if is_stained:
            stain_boost = float(np.clip((-stain_lab_b) / 25.0, 0.0, 0.18))
            conf = float(np.clip(0.55 + 0.35 * base_conf + stain_boost, 0.50, 0.99))
        else:
            halo_boost = float(np.clip(halo_contrast * 0.8, 0.0, 0.18))
            conf = float(np.clip(0.52 + 0.35 * base_conf + halo_boost, 0.50, 0.99))

        orig_x = cx * inv_scale
        orig_y = cy * inv_scale
        orig_r = r_w * inv_scale
        diam_um = (2.0 * orig_r) / max(grid.calibration.px_per_micron, 1e-6)

        dead_calls.append(has_stain(params))
        return DetectedCell(
            id=len(dead_calls) - 1,
            x=round(float(orig_x), 2),
            y=round(float(orig_y), 2),
            radius_px=round(float(orig_r), 2),
            diameter_um=round(float(diam_um), 2),
            area_px=round(float(np.pi * orig_r * orig_r), 1),
            circularity=round(float(circ), 3),
            solidity=round(float(solidity), 3),
            is_live=not is_stained,
            confidence=round(conf, 3),
            hue=round(mean_h, 1),
            saturation=round(mean_s, 3),
            value=round(mean_v, 3),
            lab_l=round(mean_lab_l, 2),
            lab_a=round(mean_lab_a, 2),
            lab_b=round(stain_lab_b, 2),
            core_contrast=round(core_contrast, 3),
            was_clump_split=bool(cand["split"] > 0.5),
        )

    @staticmethod
    def _surrounding_mean(values: np.ndarray, mask: np.ndarray, sector_idx: np.ndarray) -> float:
        """Lowest level that ``STAINED_SECTORS`` of the 8 sector means reach.

        Averaging each sector from center to edge also cancels fringes caused by blue blur, which only move
        blue light outward within the sector.
        """
        idx = sector_idx[mask]
        counts = np.bincount(idx, minlength=8)
        means = np.bincount(idx, weights=values[mask], minlength=8) / np.maximum(counts, 1)
        means = np.sort(np.where(counts > 0, means, 0.0))
        return float(means[STAINED_SECTORS - 1])

    @staticmethod
    def _remove_rulings(prep: PreprocessedImage, grid: GridAnalysis) -> np.ndarray:
        """Flat luma with ruling lines divided out, which keeps the cells that lie on them.

        A ruling dims whatever is on it by a constant factor along its length. The median along the line gives
        that factor, because a cell covers only a small part of the window. It is taken relative to the
        background beside the line, so shading near a vignette stays out of it. At a crossing both lines apply.
        Where a line ends its level is unclear, and those pixels keep the inpainted value.
        """
        flat = prep.flat_luma
        rows, cols = np.nonzero(grid.grid_mask)
        if not rows.size:
            return grid.inpainted_luma
        beside = (~grid.grid_mask & prep.fov_mask).astype(np.float32)
        background = ndimage.gaussian_filter(flat * beside, sigma=5.0) / np.maximum(ndimage.gaussian_filter(beside, sigma=5.0), 1e-3)
        relative = np.where(background > 0.1, flat / np.maximum(background, 0.1), 1.0).astype(np.float32)
        px_per_um = grid.calibration.px_per_micron * prep.scale_factor
        reach = float(np.clip(60.0 * px_per_um, 24.0, 80.0))
        steps = np.linspace(-reach, reach, 31)
        angle = np.deg2rad(grid.rotation_deg)
        along, across = steps * np.cos(angle), steps * np.sin(angle)
        factor = np.ones(rows.size, dtype=np.float32)
        clear = np.ones(rows.size, dtype=bool)
        for d_row, d_col in ((-across, along), (along, across)):  # horizontal, then vertical rulings
            line = ndimage.map_coordinates(relative, [rows[:, None] + d_row, cols[:, None] + d_col], order=1, mode="nearest")
            factor *= np.clip(np.median(line, axis=1), 0.2, 1.0)
            # Two windows, slightly shifted along the line, differ only where the line ends
            depth = 1.0 - np.stack([np.median(line[:, :-2], axis=1), np.median(line[:, 2:], axis=1)])
            clear &= (depth.max(axis=0) < 0.08) | (depth.min(axis=0) > 0.35 * depth.max(axis=0))
        out = grid.inpainted_luma.copy()
        restored = np.clip(flat[rows, cols] / np.maximum(factor, 0.2), 0.0, 2.0)
        out[rows, cols] = np.where(clear, restored, out[rows, cols])
        return out

    @staticmethod
    def _shows_stain_color(img: Image.Image, prep: PreprocessedImage, cells: List[DetectedCell]) -> bool:
        """False if Trypan Blue cannot be seen: gray images, and gray images with one overall tint.

        Isolated colored pixels do not count, but clearly stained cells do. A slightly tinted image counts as
        color: after JPEG compression, a slide with only live cells has no more color than a tinted gray one.
        """
        step = max(1, min(prep.fov_mask.shape) // 600)
        fov_mask = prep.fov_mask[::step, ::step]
        h, w = fov_mask.shape
        ys, xs = np.linspace(0, img.height - 1, h).round().astype(int), np.linspace(0, img.width - 1, w).round().astype(int)
        rgb = np.asarray(img)[np.ix_(ys, xs)].astype(np.float32) / 255.0
        usable = fov_mask & (rgb.max(axis=2) < 0.98)  # clipped pixels have a false color
        if usable.sum() < 64:
            usable = fov_mask
        if not usable.any():
            return True
        bluest = min((c.lab_b for c in cells), default=0.0)
        pixels = rgb[usable]
        if float(np.percentile(pixels.max(axis=1) - pixels.min(axis=1), 99)) < GRAY_SPREAD:
            return bluest <= STAIN_DEFAULTS.blue_lab_b_threshold

        white = np.median(pixels, axis=0)
        tint = float(white.min() / max(float(white.max()), 1e-3))
        if tint < DEEP_TINT_RATIO or white.min() < DARK_CHANNEL <= white.max():
            return False
        if tint >= CLEAR_TINT_RATIO:
            return True
        # Same hue everywhere = gray image with a tint. Smoothing removes sensor and JPEG color noise.
        balanced = ndimage.gaussian_filter(rgb / np.maximum(white, 1e-3), sigma=(4.0, 4.0, 0.0))[usable]
        spread = float(np.percentile(balanced.max(axis=1) - balanced.min(axis=1), 95))
        return spread >= MONO_CHROMA or bluest <= FRINGE_LAB_B

    @staticmethod
    def _outer_radii(
        cells: List[DetectedCell], luma: np.ndarray, bg: float, scale: float, px_per_um: float, params: DetectionParams
    ) -> np.ndarray:
        """Outer radius (working px) of bright-core cells: where the first deep dark ring half recovers.

        Uses the median over 16 directions, so a neighbor on one side does not distort the profile.
        """
        step = 0.4 * px_per_um
        radii = step * np.arange(max(4, int(np.ceil(0.75 * params.max_cell_diameter_um / 0.4)) + 1))
        theta = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        cx = np.array([c.x for c in cells])[:, None, None] * scale
        cy = np.array([c.y for c in cells])[:, None, None] * scale
        rows = cy + radii[None, :, None] * np.sin(theta)
        cols = cx + radii[None, :, None] * np.cos(theta)
        profile = np.median(ndimage.map_coordinates(luma, [rows, cols], order=1, mode="nearest"), axis=2) - bg

        # Keep at least two samples in the window and one on each side, whatever the diameter limits are
        lo = int(np.clip(np.searchsorted(radii, 0.25 * params.min_cell_diameter_um * px_per_um), 1, len(radii) - 3))
        hi = int(np.clip(np.searchsorted(radii, 0.55 * params.max_cell_diameter_um * px_per_um), lo + 2, len(radii) - 1))
        window = profile[:, lo:hi]
        is_ring = (
            (window <= 0.6 * window.min(axis=1, keepdims=True))
            & (window <= profile[:, lo - 1:hi - 1])
            & (window <= profile[:, lo + 1:hi + 1])
        )
        ring = lo + np.where(is_ring.any(axis=1), is_ring.argmax(axis=1), window.argmin(axis=1))
        depth = profile[np.arange(len(cells)), ring]
        recovered = (np.arange(len(radii))[None, :] >= ring[:, None]) & (profile >= 0.5 * depth[:, None])
        outer = np.where(recovered.any(axis=1), recovered.argmax(axis=1), len(radii) - 1)
        return np.minimum(radii[outer], OUTER_TO_RING_MAX * radii[ring])

    @staticmethod
    def _refine_live_cells(
        cells: List[DetectedCell], luma: np.ndarray, bg: float, scale: float, px_per_um: float, params: DetectionParams
    ) -> List[DetectedCell]:
        """Measure true cell size, then drop undersized hits and ghosts next to a stronger live cell.

        ``radius_px`` stays the bright-core radius, because NMS and fluorescence measurement rely on it.
        """
        if not cells:
            return cells
        outer = CellDetector._outer_radii(cells, luma, bg, scale, px_per_um, params)
        for cell, r_out in zip(cells, outer):
            cell.outer_radius_px = round(float(r_out / scale), 2)
            cell.diameter_um = round(float(2.0 * TRUE_TO_OUTER_RADIUS * r_out / px_per_um), 2)

        # Strongest first; stained cells are never touched
        cells = sorted(
            (c for c in cells if c.diameter_um >= params.min_cell_diameter_um),
            key=lambda c: c.core_contrast,
            reverse=True,
        )
        if len(cells) < 2:
            return cells
        coords = np.array([(c.x, c.y) for c in cells])
        tree = cKDTree(coords)
        ghost = np.zeros(len(cells), dtype=bool)
        for i, strong in enumerate(cells):
            if ghost[i]:
                continue
            for j in tree.query_ball_point(coords[i], GHOST_FAINT_DIST * strong.outer_radius_px):
                if j <= i or ghost[j]:
                    continue
                dist = float(np.hypot(*(coords[j] - coords[i])))
                ghost[j] = (
                    dist < GHOST_CENTER_DIST * strong.outer_radius_px
                    or cells[j].core_contrast < GHOST_FAINT_RATIO * strong.core_contrast
                )
        return [c for c, is_ghost in zip(cells, ghost) if not is_ghost]

    @staticmethod
    def _ring_lab_b(cells: List[DetectedCell], lab_b: np.ndarray, scale: float) -> np.ndarray:
        """Median b* over 16 directions in the dark ring around each bright core."""
        theta = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        x, y, r = (np.array([getattr(c, k) for c in cells])[:, None, None] * scale for k in ("x", "y", "radius_px"))
        radii = r * np.array([0.8, 1.0, 1.2])[None, :, None]
        coords = [y + radii * np.sin(theta), x + radii * np.cos(theta)]
        ring = ndimage.map_coordinates(np.nan_to_num(lab_b), coords, order=1, mode="nearest")
        return np.median(ring.mean(axis=1), axis=1)

    @staticmethod
    def _drop_gaps(live: List[DetectedCell], dark: List[DetectedCell], lab_b: np.ndarray, scale: float) -> List[DetectedCell]:
        """Remove "live" hits that are the bright gap between touching dead cells: blue ring, dead cells around it."""
        stained = [c for c in dark if not c.is_live]
        if not live or len(stained) < 2:
            return live
        x, y, r = (np.array([getattr(c, k) for c in stained]) for k in ("x", "y", "radius_px"))
        ring = CellDetector._ring_lab_b(live, lab_b, scale)
        return [
            c for c, b in zip(live, ring)
            if not c.is_live or b > NEUTRAL_RING_LAB_B or np.sum(np.hypot(x - c.x, y - c.y) < c.outer_radius_px + r) < 2
        ]

    @staticmethod
    def _drop_rim_fragments(
        dark: List[DetectedCell], live: List[DetectedCell], lab_b: Optional[np.ndarray] = None, scale: float = 1.0
    ) -> List[DetectedCell]:
        """Remove dark hits that are pieces of a bright-core cell: unstained rim, or a pale blue color fringe.

        Stronger blue is a fringe too if the opposite side of the cell is yellow, as when red and blue are
        shifted against each other. That needs ``lab_b`` at working resolution.
        """
        if not dark or not live:
            return dark
        coords = np.array([(c.x, c.y) for c in live])
        outer = np.array([c.outer_radius_px for c in live])
        # Only a live cell has a color fringe. Bright spots with a blue ring must not remove the dead cells around them.
        neutral = np.ones(len(live), dtype=bool) if lab_b is None else CellDetector._ring_lab_b(live, lab_b, scale) > NEUTRAL_RING_LAB_B

        def is_fragment(c: DetectedCell) -> bool:
            dist = np.hypot(coords[:, 0] - c.x, coords[:, 1] - c.y)
            if c.is_live:
                return bool(np.any(dist < DARK_GHOST_DIST * outer))
            near = np.flatnonzero((dist < outer) & neutral)
            if near.size and (c.lab_b > FRINGE_LAB_B or np.any(dist[near] < INSIDE_DIST * outer[near])):
                return True
            if lab_b is None:
                return False
            half = max(1, int(round(0.58 * c.radius_px * scale)))
            for col, row in np.round((2.0 * coords[near] - (c.x, c.y)) * scale).astype(int):
                patch = lab_b[max(0, row - half):max(0, row + half + 1), max(0, col - half):max(0, col + half + 1)]
                if np.any(np.isfinite(patch)) and float(np.nanmean(patch)) > -FRINGE_MIRROR * c.lab_b:
                    return True
            return False

        return [c for c in dark if not is_fragment(c)]

    @staticmethod
    def _region_shape(mask: np.ndarray) -> Tuple[float, float]:
        """Compute circularity and principal-axis aspect ratio for a binary region mask."""
        area = float(mask.sum())
        if area <= 3:
            return 0.0, 99.0
        # Perimeter via morphological erosion boundary
        eroded = ndimage.binary_erosion(mask)
        perim = float(np.sum(mask & (~eroded)))
        # Discrete boundary perimeter adjustment for small regions
        perim_adj = max(perim * 1.08, 1.0)
        circ = float(np.clip((4.0 * np.pi * area) / (perim_adj * perim_adj), 0.0, 1.0))

        ys, xs = np.where(mask)
        dy = ys - ys.mean()
        dx = xs - xs.mean()
        cov_xx = float(np.mean(dx * dx)) + 0.15
        cov_yy = float(np.mean(dy * dy)) + 0.15
        cov_xy = float(np.mean(dx * dy))
        trace = cov_xx + cov_yy
        det = cov_xx * cov_yy - cov_xy * cov_xy
        disc = max(0.0, trace * trace * 0.25 - det)
        lam1 = trace * 0.5 + np.sqrt(disc)
        lam2 = max(trace * 0.5 - np.sqrt(disc), 1e-4)
        aspect = float(np.sqrt(lam1 / lam2))
        return circ, aspect

    @staticmethod
    def _patch_morphology(
        weights: np.ndarray,
        fg_patch: np.ndarray,
        body_mask: np.ndarray,
        precomputed_circ: Optional[float] = None,
    ) -> Tuple[float, float, float]:
        """Compute intensity-weighted aspect ratio, local fill solidity, and circularity."""
        w_sum = float(weights.sum())
        if w_sum <= 1e-6:
            return 99.0, 0.0, 0.0
        h, w = weights.shape
        yy, xx = np.mgrid[0:h, 0:w]
        my = float(np.sum(yy * weights) / w_sum)
        mx = float(np.sum(xx * weights) / w_sum)
        dy = yy - my
        dx = xx - mx
        cov_xx = float(np.sum(weights * dx * dx) / w_sum) + 0.25
        cov_yy = float(np.sum(weights * dy * dy) / w_sum) + 0.25
        cov_xy = float(np.sum(weights * dx * dy) / w_sum)
        trace = cov_xx + cov_yy
        det = cov_xx * cov_yy - cov_xy * cov_xy
        disc = max(0.0, trace * trace * 0.25 - det)
        lam1 = trace * 0.5 + np.sqrt(disc)
        lam2 = max(trace * 0.5 - np.sqrt(disc), 1e-4)
        aspect = float(np.sqrt(lam1 / lam2))

        # Solidity proxy: fraction of candidate body disk with meaningful foreground or signal
        thresh = float(np.max(weights)) * 0.22
        active = (weights >= thresh) | (fg_patch & body_mask)
        body_area = float(np.sum(body_mask))
        solidity = float(np.clip(np.sum(active & body_mask) / max(body_area, 1.0), 0.0, 1.0))
        # Blend with compactness (1 / aspect) for circularity when watershed circ not provided
        circ = precomputed_circ if precomputed_circ is not None else float(np.clip((1.0 / max(aspect, 1.0)) * 0.75 + 0.25 * solidity, 0.0, 1.0))
        return aspect, max(solidity, 0.72 if precomputed_circ is not None else solidity), circ

    @staticmethod
    def _circular_hue_mean(hues_deg: np.ndarray) -> float:
        if hues_deg.size == 0:
            return 0.0
        rad = np.deg2rad(hues_deg)
        sin_m = float(np.mean(np.sin(rad)))
        cos_m = float(np.mean(np.cos(rad)))
        ang = float(np.rad2deg(np.arctan2(sin_m, cos_m)))
        return ang + 360.0 if ang < 0 else ang

    @staticmethod
    def _circle_iou(a: DetectedCell, b: DetectedCell) -> float:
        d = float(np.hypot(a.x - b.x, a.y - b.y))
        r1, r2 = a.radius_px, b.radius_px
        if d >= r1 + r2:
            return 0.0
        if d <= abs(r1 - r2):
            inter = np.pi * min(r1, r2) ** 2
        else:
            r1s, r2s = r1 * r1, r2 * r2
            alpha = np.arccos(np.clip((d * d + r1s - r2s) / (2.0 * d * r1), -1.0, 1.0))
            beta = np.arccos(np.clip((d * d + r2s - r1s) / (2.0 * d * r2), -1.0, 1.0))
            inter = r1s * alpha + r2s * beta - 0.5 * np.sqrt(
                max(0.0, (-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2))
            )
        union = np.pi * (r1 * r1 + r2 * r2) - inter
        return float(inter / max(union, 1e-6))

    @staticmethod
    def _nms_circles(cells: List[DetectedCell], iou_threshold: float) -> List[DetectedCell]:
        if len(cells) <= 1:
            return cells
        # Prioritize higher confidence, with slight preference for watershed-refined / higher contrast detections
        ordered = sorted(cells, key=lambda c: (c.confidence, abs(c.core_contrast)), reverse=True)
        coords = np.array([(c.x, c.y) for c in ordered], dtype=np.float64)
        radii = np.array([c.radius_px for c in ordered], dtype=np.float64)
        max_r = float(np.max(radii))
        tree = cKDTree(coords)
        suppressed = np.zeros(len(ordered), dtype=bool)
        kept: List[DetectedCell] = []
        for idx, cand in enumerate(ordered):
            if suppressed[idx]:
                continue
            kept.append(cand)
            search_r = cand.radius_px + max_r
            for nbr in tree.query_ball_point(coords[idx], search_r):
                if nbr <= idx or suppressed[nbr]:
                    continue
                other = ordered[nbr]
                d = float(np.hypot(cand.x - other.x, cand.y - other.y))
                min_r = min(cand.radius_px, other.radius_px)
                if d < min_r * 0.72 or CellDetector._circle_iou(cand, other) >= iou_threshold:
                    suppressed[nbr] = True
        return kept

    @staticmethod
    def _build_quality(
        prep: PreprocessedImage,
        params: DetectionParams,
        count_warnings: List[str],
    ) -> QualityMetrics:
        warnings = list(count_warnings)
        status = "pass"
        if prep.focus_score < params.min_focus_score:
            warnings.append(f"Low focus sharpness ({prep.focus_score:.0f} < {params.min_focus_score:.0f}); refocus microscope if counts look blurred.")
            status = "warn"
        if prep.glare_ratio > params.max_glare_ratio:
            warnings.append(f"High glare/saturation ({prep.glare_ratio * 100:.1f}%); reduce condenser brightness.")
            status = "warn"
        if prep.illumination_uniformity < 0.65:
            warnings.append(f"Uneven illumination ({prep.illumination_uniformity * 100:.0f}% uniformity); flat-field correction applied.")
            if status == "pass":
                status = "warn"
        if prep.focus_score < params.min_focus_score * 0.35:
            status = "fail"
        return QualityMetrics(
            focus_score=prep.focus_score,
            glare_ratio=prep.glare_ratio,
            illumination_uniformity=round(prep.illumination_uniformity, 3),
            eyepiece_vignette_detected=prep.vignette_detected,
            fov_coverage_ratio=round(prep.fov_coverage, 3),
            warnings=warnings,
            qc_status=status,
        )

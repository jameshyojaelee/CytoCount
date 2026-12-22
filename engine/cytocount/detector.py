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
DARK_GHOST_DIST = 1.5            # outer radii: unstained dark hits this close are pieces of the rim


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

        # 2) Preprocess: FOV vignette detection, flat-fielding, focus/glare QC
        t0 = time.perf_counter()
        prep = ImagePreprocessor.preprocess(img, max_dim=p.max_processing_dim)
        timings["preprocess"] = round((time.perf_counter() - t0) * 1000.0, 2)

        # 3) Grid detection & calibration
        t0 = time.perf_counter()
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
        timings["grid_detection"] = round((time.perf_counter() - t0) * 1000.0, 2)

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
        summary = CountingEngine.summarize(
            cells=cells,
            calibration=grid.calibration,
            params=p,
            image_size=prep.original_size,
            viability_available=not CellDetector._is_grayscale(prep),
        )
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

        # Signal channels
        luma = grid.inpainted_luma
        bright_core = np.clip(luma - 1.0, 0.0, 1.0)
        dark_body = np.clip(1.0 - luma, 0.0, 1.0)
        # Trypan blue excess from flat-fielded RGB (immune to gray grid lines!)
        blue_excess = np.clip(prep.flat_rgb[..., 2] - prep.flat_rgb[..., 0], 0.0, 1.0)
        blue_lab_strength = np.clip((-lab_b - 2.0) / 28.0, 0.0, 1.0)
        blue_signal = np.clip(blue_excess * 2.2 + 0.55 * blue_lab_strength, 0.0, 1.0)

        # Estimate background noise robustly inside FOV
        fov_vals = luma[prep.fov_mask]
        if fov_vals.size < 64:
            return [], {}
        bg_med = float(np.median(fov_vals))
        bg_mad = float(np.median(np.abs(fov_vals - bg_med)) * 1.4826)
        noise_sigma = max(0.012, bg_mad)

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

        # Foreground cell body mask (NO global fill_holes — avoids filling enclosed grid squares!)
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

        # (A) Bright-core live peaks — must actually be brighter than background (rejects dark-fiber sidelobes!)
        live_core_min = bg_med + max(0.036 * sens_scale, noise_sigma * 1.7)
        live_is_max = (
            (live_max_resp == ndimage.maximum_filter(live_max_resp, size=peak_footprint))
            & (live_max_resp >= live_thresh)
            & (luma >= live_core_min)
        )
        # Keep a mask of validated live-cell halo zones so their dark Becke rings don't spawn ghost dark detections!
        live_halo_exclusion = np.zeros((h, w), dtype=bool)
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
            )
            if cell is not None:
                validated_live.append(cell)
                live_work_circles.append((cx, cy, r_w))
                # Mark the live cell's Becke ring (up to 1.25*r) in exclusion mask for non-blue dark channel
                rr = int(np.ceil(r_w * 1.25))
                x0, x1 = max(0, int(round(cx)) - rr), min(w, int(round(cx)) + rr + 1)
                y0, y1 = max(0, int(round(cy)) - rr), min(h, int(round(cy)) + rr + 1)
                yy_e, xx_e = np.mgrid[y0:y1, x0:x1]
                live_halo_exclusion[y0:y1, x0:x1] |= ((xx_e - cx) ** 2 + (yy_e - cy) ** 2) <= (r_w * 1.25) ** 2

        # (B) Dark / Trypan Blue peaks + Watershed clump splitting
        # Exclude non-blue pixels belonging to validated live cells' dark Becke rings!
        is_blue_pixel = (blue_excess >= params.blue_excess_threshold * 0.8) | (lab_b <= params.blue_lab_b_threshold * 0.85)
        dark_fg_clean = dark_fg & ((~live_halo_exclusion) | is_blue_pixel)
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
                    if sub_blue < params.blue_excess_threshold * 0.7 and cc_aspect > 2.35 and cc_circ < 0.45:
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
            )
            if cell is not None:
                validated_dark.append(cell)

        # Remove ghosts between and beside live cells, using each cell's measured outer radius
        validated_live = CellDetector._refine_live_cells(validated_live, luma, bg_med, prep.scale_factor, px_per_um_work, params)
        validated = validated_live + CellDetector._drop_rim_fragments(validated_dark, validated_live)

        # Circle-overlap Non-Maximum Suppression (deduplicate bright/dark double-hits)
        kept = CellDetector._nms_circles(validated, iou_threshold=params.nms_iou_threshold)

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
        patch_flat_rgb = prep.flat_rgb[y0:y1, x0:x1]
        patch_fg = fg_mask[y0:y1, x0:x1]
        patch_grid = grid.grid_mask[y0:y1, x0:x1]

        core_luma = float(np.mean(patch_luma[core_mask]))
        bg_luma = float(np.median(patch_luma[bg_ring_mask]))
        core_contrast = core_luma - bg_luma

        # Color features in interior core (for Trypan Blue classification)
        core_rgb = patch_flat_rgb[core_mask]
        b_excess = float(np.mean(core_rgb[:, 2] - core_rgb[:, 0]))
        mean_h = float(CellDetector._circular_hue_mean(hsv_h[y0:y1, x0:x1][core_mask]))
        mean_s = float(np.mean(hsv_s[y0:y1, x0:x1][core_mask]))
        mean_v = float(np.mean(hsv_v[y0:y1, x0:x1][core_mask]))
        mean_lab_l = float(np.mean(lab_l[y0:y1, x0:x1][core_mask]))
        mean_lab_a = float(np.mean(lab_a[y0:y1, x0:x1][core_mask]))
        mean_lab_b = float(np.mean(lab_b[y0:y1, x0:x1][core_mask]))

        # Viability decision (Trypan Blue dead vs unstained live)
        hue_in_blue = (
            (params.blue_hue_min <= mean_h <= params.blue_hue_max)
            if params.blue_hue_min <= params.blue_hue_max
            else (mean_h >= params.blue_hue_min or mean_h <= params.blue_hue_max)
        )
        is_blue_lab = mean_lab_b <= params.blue_lab_b_threshold
        is_blue_rgb = b_excess >= params.blue_excess_threshold
        is_blue_hsv = hue_in_blue and mean_s >= params.min_blue_saturation
        is_dark_interior = core_contrast < -0.04

        blue_votes = int(is_blue_lab) + int(is_blue_rgb) + int(is_blue_hsv)
        is_dead = is_dark_interior and (blue_votes >= 2 or (is_blue_lab and is_blue_rgb))

        ring_luma = float(np.mean(patch_luma[ring_mask])) if np.any(ring_mask) else bg_luma
        halo_contrast = core_luma - ring_luma

        # Angular surround check using continuous sector bins (works cleanly even at small 4x radii!)
        sector_idx = np.floor(((angles + np.pi) / (2.0 * np.pi)) * 8.0).astype(int) % 8

        if is_bright_channel and not is_dead:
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
            if -core_contrast < max(0.09 * sens_scale, noise_sigma * 3.2):
                return None
            # Non-blue dark candidates right next to a validated live cell are almost always dark Becke-ring fragments!
            if not is_dead:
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
                if np.any(sm) and float(np.max(patch_luma[sm])) > outer_thresh:
                    bright_sectors += 1
            min_bright_sec = 5 if is_dead else 7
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
        if grid_overlap > 0.45 and core_contrast < 0.04 and not is_dead:
            non_grid_body = body_mask & (~patch_grid)
            if not np.any(non_grid_body):
                return None
            off_line_dev = float(np.mean(np.abs(patch_raw_luma[non_grid_body] - bg_luma)))
            if off_line_dev < max(0.06, noise_sigma * 2.8):
                return None

        # Confidence score in [0.5, 0.99]
        base_conf = float(np.clip(cand["score"] / max(live_thresh * 2.2, 0.12), 0.35, 0.96))
        if is_dead:
            stain_boost = float(np.clip((-mean_lab_b) / 25.0, 0.0, 0.18))
            conf = float(np.clip(0.55 + 0.35 * base_conf + stain_boost, 0.50, 0.99))
        else:
            halo_boost = float(np.clip(halo_contrast * 0.8, 0.0, 0.18))
            conf = float(np.clip(0.52 + 0.35 * base_conf + halo_boost, 0.50, 0.99))

        orig_x = cx * inv_scale
        orig_y = cy * inv_scale
        orig_r = r_w * inv_scale
        diam_um = (2.0 * orig_r) / max(grid.calibration.px_per_micron, 1e-6)

        return DetectedCell(
            id=0,
            x=round(float(orig_x), 2),
            y=round(float(orig_y), 2),
            radius_px=round(float(orig_r), 2),
            diameter_um=round(float(diam_um), 2),
            area_px=round(float(np.pi * orig_r * orig_r), 1),
            circularity=round(float(circ), 3),
            solidity=round(float(solidity), 3),
            is_live=not is_dead,
            confidence=round(conf, 3),
            hue=round(mean_h, 1),
            saturation=round(mean_s, 3),
            value=round(mean_v, 3),
            lab_l=round(mean_lab_l, 2),
            lab_a=round(mean_lab_a, 2),
            lab_b=round(mean_lab_b, 2),
            core_contrast=round(core_contrast, 3),
            was_clump_split=bool(cand["split"] > 0.5),
        )

    @staticmethod
    def _is_grayscale(prep: PreprocessedImage) -> bool:
        """True if no pixel in the field of view has any color, so Trypan Blue cannot be seen."""
        spread = prep.rgb.max(axis=2) - prep.rgb.min(axis=2)
        return float(spread[prep.fov_mask].max(initial=0.0)) < 0.015

    @staticmethod
    def _outer_radii(
        cells: List[DetectedCell], luma: np.ndarray, bg: float, scale: float, px_per_um: float, params: DetectionParams
    ) -> np.ndarray:
        """Outer radius (working px) of bright-core cells: where the first deep dark ring half recovers.

        Uses the median over 16 directions, so a neighbor on one side does not distort the profile.
        """
        step = 0.4 * px_per_um
        radii = np.arange(0.0, 0.75 * params.max_cell_diameter_um * px_per_um + step, step)
        theta = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        cx = np.array([c.x for c in cells])[:, None, None] * scale
        cy = np.array([c.y for c in cells])[:, None, None] * scale
        rows = cy + radii[None, :, None] * np.sin(theta)
        cols = cx + radii[None, :, None] * np.cos(theta)
        profile = np.median(ndimage.map_coordinates(luma, [rows, cols], order=1, mode="nearest"), axis=2) - bg

        lo = max(1, int(np.searchsorted(radii, 0.25 * params.min_cell_diameter_um * px_per_um)))
        hi = max(lo + 2, int(np.searchsorted(radii, 0.55 * params.max_cell_diameter_um * px_per_um)))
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
    def _drop_rim_fragments(dark: List[DetectedCell], live: List[DetectedCell]) -> List[DetectedCell]:
        """Remove unstained dark hits that lie on or between the dark rims of live cells."""
        if not dark or not live:
            return dark
        coords = np.array([(c.x, c.y) for c in live])
        reach = DARK_GHOST_DIST * np.array([c.outer_radius_px for c in live])
        return [
            c for c in dark
            if not c.is_live or bool(np.all(np.hypot(coords[:, 0] - c.x, coords[:, 1] - c.y) >= reach))
        ]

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

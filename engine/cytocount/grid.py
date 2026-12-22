"""Neubauer Improved hemocytometer grid line detection, deskew estimation, and calibration."""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional, Tuple

import numpy as np
from scipy import ndimage

from .models import CLIP_COVERAGE, ChamberType, GridCalibration, GridMode

# Widest line spacing, as a fraction of the shorter image side, still read as sub-squares and not as 1 mm
MAX_SUB_SQUARE_RATIO = 0.48


@dataclass
class GridAnalysis:
    calibration: GridCalibration
    grid_mask: np.ndarray         # bool [H, W] detected ruling lines (working coords)
    inpainted_luma: np.ndarray    # float32 [H, W] flat_luma with ruling lines gently removed
    rotation_deg: float


class GridDetector:
    """Detects straight hemocytometer ruling lines via directional continuity profiling."""

    @staticmethod
    def analyze(
        flat_luma: np.ndarray,
        fov_mask: np.ndarray,
        grid_mode: GridMode,
        manual_px_per_micron: Optional[float] = None,
        enable_suppression: bool = True,
        auto_deskew: bool = True,
        scale_factor: float = 1.0,
        chamber_type: ChamberType = ChamberType.NEUBAUER_IMPROVED,
    ) -> GridAnalysis:
        h, w = flat_luma.shape

        # Dark line contrast map: ruling lines are darker than flat-fielded background (~1.0)
        # Also detect bright phase-contrast lines via abs deviation if dark lines aren't found
        dark_dev = np.clip(1.0 - flat_luma, 0.0, 1.0) * fov_mask.astype(np.float32)

        # 1) Estimate small tilt angle (-10..+10 deg) using directional projection variance
        rotation_deg = 0.0
        if auto_deskew:
            rotation_deg = GridDetector._estimate_tilt_angle(dark_dev, fov_mask)

        # Rotate dark_dev if tilt is noticeable so line profiles are crisp
        if abs(rotation_deg) >= 0.35:
            work_dark = ndimage.rotate(dark_dev, -rotation_deg, reshape=False, order=1, mode="constant", cval=0.0)
            work_fov = ndimage.rotate(fov_mask.astype(np.float32), -rotation_deg, reshape=False, order=0, mode="constant", cval=0.0) > 0.5
        else:
            rotation_deg = 0.0
            work_dark = dark_dev
            work_fov = fov_mask

        # 2) Detect continuous horizontal & vertical ruling lines
        h_lines, h_strength = GridDetector._find_axis_lines(work_dark, work_fov, axis=1)
        v_lines, v_strength = GridDetector._find_axis_lines(work_dark, work_fov, axis=0)

        # Build thin line mask in deskewed space (expanding across adjacent triple-ruling lines!)
        grid_mask_rot = np.zeros((h, w), dtype=bool)
        line_half_width = max(1, int(round(min(h, w) / 420.0)))
        triple_search = max(4, int(round(min(h, w) / 140.0)))
        for y in h_lines:
            # Capture main line AND any closely spaced triple-ruling companion lines
            y_lo = max(0, y - triple_search)
            y_hi = min(h, y + triple_search + 1)
            row_prof = np.mean(work_dark[y_lo:y_hi, :], axis=1)
            peak_val = float(row_prof[y - y_lo])
            for yy in range(y_lo, y_hi):
                if abs(yy - y) <= line_half_width or row_prof[yy - y_lo] >= peak_val * 0.42:
                    grid_mask_rot[max(0, yy - 1):min(h, yy + 2), :] = True
        for x in v_lines:
            x_lo = max(0, x - triple_search)
            x_hi = min(w, x + triple_search + 1)
            col_prof = np.mean(work_dark[:, x_lo:x_hi], axis=0)
            peak_val = float(col_prof[x - x_lo])
            for xx in range(x_lo, x_hi):
                if abs(xx - x) <= line_half_width or col_prof[xx - x_lo] >= peak_val * 0.42:
                    grid_mask_rot[:, max(0, xx - 1):min(w, xx + 2)] = True
        grid_mask_rot &= work_fov

        if abs(rotation_deg) >= 0.35:
            grid_mask = ndimage.rotate(
                grid_mask_rot.astype(np.float32),
                rotation_deg,
                reshape=False,
                order=0,
                mode="constant",
                cval=0.0,
            ) > 0.5
            grid_mask &= fov_mask
        else:
            grid_mask = grid_mask_rot

        # 3) Estimate spacing & px_per_micron
        spacing_h = GridDetector._estimate_spacing(h_lines, h)
        spacing_v = GridDetector._estimate_spacing(v_lines, w)
        spacings = [s for s in (spacing_h, spacing_v) if s is not None]
        sub_spacing_work = float(np.median(spacings)) if spacings else None

        auto_detected = False
        confidence = 0.0
        inv_scale = 1.0 / max(scale_factor, 1e-6)

        if manual_px_per_micron is not None and manual_px_per_micron > 0:
            px_per_um_orig = manual_px_per_micron
            large_sq_work = (1000.0 * px_per_um_orig) * scale_factor
        elif sub_spacing_work is not None and len(h_lines) >= 2 and len(v_lines) >= 2:
            # Determine whether detected spacing is a 250um sub-square (4 per 1mm) or 1000um large square
            # In single_square_1mm mode, a 1mm large square spans ~55-95% of the FOV,
            # so 250um sub-squares span ~14-24% of min(h, w).
            min_dim = float(min(h, w))
            ratio = sub_spacing_work / min_dim
            ruling_um = chamber_type.spec.ruling_um
            if grid_mode == GridMode.CENTER_5X5_SUBSQUARES:
                # 0.2 mm squares (x5 = 1000 um); 0.05 mm rulings inside them; or only the 1 mm border
                large_sq_work = GridDetector._large_square_px(sub_spacing_work, (200.0, 50.0), min_dim * 0.75)
            elif ruling_um != (250.0,):
                # Rulings that are not 1/4 mm: Makler, KOVA, Malassez. The geometric mean over both axes
                # does not depend on which way round a Malassez grid was photographed.
                target = min_dim * (0.28 if grid_mode == GridMode.FULL_GRID_3MM else 0.75)
                spacing = float(np.exp(np.mean(np.log(spacings))))
                pitch_um = float(np.exp(np.mean(np.log(ruling_um))))
                if grid_mode == GridMode.SINGLE_SQUARE_1MM and pitch_um > 250.0 and spacing / min_dim <= MAX_SUB_SQUARE_RATIO:
                    large_sq_work = spacing * 1000.0 / pitch_um  # KOVA, zoomed in
                else:
                    large_sq_work = GridDetector._large_square_px(spacing, (pitch_um,), target)
            elif grid_mode == GridMode.SINGLE_SQUARE_1MM:
                if ratio > MAX_SUB_SQUARE_RATIO and 0.08 <= min(spacings) / min_dim <= MAX_SUB_SQUARE_RATIO:
                    # A line was missed along one axis; the finer axis shows the true pitch
                    sub_spacing_work = min(spacings)
                    ratio = sub_spacing_work / min_dim
                if 0.08 <= ratio <= 0.32:
                    # 250 um sub-squares (4x4 inside a 1mm Neubauer corner square)
                    large_sq_work = sub_spacing_work * 4.0
                elif 0.32 < ratio <= MAX_SUB_SQUARE_RATIO:
                    # Zoomed in: only 2-3 of the 250 um sub-squares fit across the view. If a line was missed,
                    # the typical gap is a multiple of 250 um and a finer gap shows the true pitch.
                    gaps = np.concatenate([np.diff(h_lines), np.diff(v_lines)])
                    finest = float(gaps[gaps >= 0.08 * min_dim].min(initial=sub_spacing_work))
                    large_sq_work = 4.0 * (finest if finest < 0.75 * sub_spacing_work else sub_spacing_work)
                elif 0.04 <= ratio < 0.08:
                    # 50 um small squares (central square) or 200 um (5x5)
                    large_sq_work = sub_spacing_work * 5.0
                else:
                    # Large 1000 um outer lines
                    large_sq_work = sub_spacing_work
            elif grid_mode == GridMode.FULL_GRID_3MM:
                if 0.05 <= ratio <= 0.14:
                    # 250 um sub-squares inside 3x3 mm grid (12 per 3mm)
                    large_sq_work = sub_spacing_work * 4.0
                else:
                    # 1000 um large squares (3 per 3mm)
                    large_sq_work = sub_spacing_work
            else:
                large_sq_work = sub_spacing_work * 4.0 if ratio < 0.3 else sub_spacing_work

            if grid_mode == GridMode.CENTER_5X5_SUBSQUARES:
                combs = [GridDetector._fit_comb(v_lines, large_sq_work / 5.0, w), GridDetector._fit_comb(h_lines, large_sq_work / 5.0, h)]
                pitches = [c[1] for c in combs if c is not None]
                if pitches:
                    large_sq_work = 5.0 * float(np.mean(pitches))

            px_per_um_orig = (large_sq_work * inv_scale) / 1000.0
            auto_detected = True
            confidence = float(np.clip(0.5 * (h_strength + v_strength), 0.0, 1.0))
        else:
            # Sensible fallback based on grid mode & FOV bounds
            ys, xs = np.where(fov_mask)
            fov_span = float(min(ys.max() - ys.min() + 1, xs.max() - xs.min() + 1)) if ys.size else float(min(h, w))
            if grid_mode == GridMode.FULL_GRID_3MM:
                large_sq_work = (fov_span * 0.90) / 3.0
            else:
                large_sq_work = fov_span * 0.82
            px_per_um_orig = (large_sq_work * inv_scale) / 1000.0

        # Determine grid origin & total grid size in original image coordinates
        large_sq_orig = 1000.0 * px_per_um_orig
        grid_span_squares = 3.0 if grid_mode == GridMode.FULL_GRID_3MM else 1.0
        grid_w_orig = large_sq_orig * grid_span_squares
        grid_h_orig = large_sq_orig * grid_span_squares

        orig_w = w * inv_scale
        orig_h = h * inv_scale

        if auto_detected and grid_mode == GridMode.CENTER_5X5_SUBSQUARES and abs(rotation_deg) < 1.0:
            # Trusting the outermost line would shift every cell by a whole square if one line were missed
            origin_x = combs[0][0] * inv_scale if combs[0] else max(0.0, (orig_w - grid_w_orig) * 0.5)
            origin_y = combs[1][0] * inv_scale if combs[1] else max(0.0, (orig_h - grid_h_orig) * 0.5)
        elif auto_detected and len(h_lines) >= 2 and len(v_lines) >= 2 and abs(rotation_deg) < 1.0:
            origin_x = float(v_lines[0]) * inv_scale
            origin_y = float(h_lines[0]) * inv_scale
            # Ensure origin makes sense relative to total span
            span_v = (v_lines[-1] - v_lines[0]) * inv_scale
            span_h = (h_lines[-1] - h_lines[0]) * inv_scale
            if abs(span_v - grid_w_orig) > grid_w_orig * 0.35:
                origin_x = max(0.0, (orig_w - grid_w_orig) * 0.5)
            if abs(span_h - grid_h_orig) > grid_h_orig * 0.35:
                origin_y = max(0.0, (orig_h - grid_h_orig) * 0.5)
            # If the grid's own edge is out of view, the first visible line is not where the grid starts
            grid_work = grid_w_orig * scale_factor
            single = grid_mode == GridMode.SINGLE_SQUARE_1MM
            clipped_x = GridDetector._clipped_origin(v_lines, spacing_v, grid_work, fov_mask, 0, cautious=single)
            clipped_y = GridDetector._clipped_origin(h_lines, spacing_h, grid_work, fov_mask, 1, cautious=single)
            origin_x = origin_x if clipped_x is None else clipped_x * inv_scale
            origin_y = origin_y if clipped_y is None else clipped_y * inv_scale
        else:
            origin_x = max(0.0, (orig_w - grid_w_orig) * 0.5)
            origin_y = max(0.0, (orig_h - grid_h_orig) * 0.5)

        # 4) Gently inpaint thin ruling lines in flat_luma so dark lines don't cause false positives
        if enable_suppression and np.any(grid_mask):
            inpainted = GridDetector._inpaint_grid_lines(flat_luma, grid_mask)
        else:
            inpainted = flat_luma.copy()

        calibration = GridCalibration(
            px_per_micron=round(float(px_per_um_orig), 5),
            grid_mode=grid_mode,
            origin_x=round(float(origin_x), 2),
            origin_y=round(float(origin_y), 2),
            grid_width_px=round(float(grid_w_orig), 2),
            grid_height_px=round(float(grid_h_orig), 2),
            rotation_deg=round(float(rotation_deg), 2),
            auto_detected=auto_detected,
            confidence=round(float(confidence), 3),
            h_line_positions=[round(float(y * inv_scale), 1) for y in h_lines],
            v_line_positions=[round(float(x * inv_scale), 1) for x in v_lines],
            sub_spacing_px=round(float(sub_spacing_work * inv_scale), 2) if sub_spacing_work else None,
            large_square_px=round(float(large_sq_orig), 2),
        )

        GridDetector._measure_visibility(
            calibration, fov_mask, inv_scale, chamber_type, spacing_v, spacing_h,
            scale_known=auto_detected or bool(manual_px_per_micron and manual_px_per_micron > 0),
        )

        return GridAnalysis(
            calibration=calibration,
            grid_mask=grid_mask,
            inpainted_luma=inpainted,
            rotation_deg=rotation_deg,
        )

    @staticmethod
    def _box_coverages(
        fov_mask: np.ndarray, inv_scale: float, x_edges: np.ndarray, y_edges: np.ndarray
    ) -> List[float]:
        """Visible fraction of each box between consecutive edges (original px), row-major.

        Area outside the image counts as not visible. A bilinearly interpolated summed-area table is exact
        for boxes with fractional edges.
        """
        h, w = fov_mask.shape
        table = np.pad(np.cumsum(np.cumsum(fov_mask, axis=0, dtype=np.float64), axis=1), ((1, 0), (1, 0)))
        xs = np.clip(np.asarray(x_edges, dtype=np.float64) / inv_scale, 0.0, w)
        ys = np.clip(np.asarray(y_edges, dtype=np.float64) / inv_scale, 0.0, h)
        corner = ndimage.map_coordinates(table, np.meshgrid(ys, xs, indexing="ij"), order=1, mode="nearest")
        visible = np.diff(np.diff(corner, axis=0), axis=1) * inv_scale ** 2
        box = np.outer(np.diff(y_edges), np.diff(x_edges))
        return [round(float(c), 4) for c in np.clip(visible / np.maximum(box, 1e-9), 0.0, 1.0).ravel()]

    @staticmethod
    def _lattice_edges(lines: List[float], step: float, dim: float) -> np.ndarray:
        """Edges of evenly spaced cells covering [0, dim], aligned with as many detected lines as possible."""
        if lines:
            found = np.asarray(lines, dtype=np.float64)
            offsets = (found[None, :] - found[:, None] + 0.5 * step) % step - 0.5 * step
            hits = np.abs(offsets) <= 0.08 * step
            best = int(hits.sum(axis=1).argmax())
            phase = found[best] + offsets[best][hits[best]].mean()
        else:
            phase = 0.5 * (dim % step)
        start = -((-phase) % step)
        return start + step * np.arange(int(np.ceil((dim - start) / step - 1e-6)) + 1)

    @staticmethod
    def _measure_visibility(
        cal: GridCalibration,
        fov_mask: np.ndarray,
        inv_scale: float,
        chamber_type: ChamberType,
        spacing_x: Optional[float],
        spacing_y: Optional[float],
        scale_known: bool,
    ) -> None:
        """Measure how much of each counting square is visible, and switch to a partial grid if needed."""
        cal.fov_area_fraction = float(np.mean(fov_mask))
        if cal.grid_mode == GridMode.FREE_FOV:
            return

        # In deskewed coordinates like the counting itself, so tilted grids are approximate near the edges
        n = cal.grid_mode.squares_per_side
        edges = np.arange(n + 1) * cal.grid_mode.square_um * cal.px_per_micron
        cal.square_coverages = GridDetector._box_coverages(fov_mask, inv_scale, cal.origin_x + edges, cal.origin_y + edges)
        if cal.grid_mode != GridMode.SINGLE_SQUARE_1MM or cal.square_coverages[0] >= CLIP_COVERAGE or not scale_known:
            return

        ruling_um = chamber_type.spec.ruling_um
        x_um, y_um = max(ruling_um), min(ruling_um)
        if spacing_x and spacing_y and spacing_x < spacing_y:
            x_um, y_um = y_um, x_um  # Malassez photographed the other way round
        step_x, step_y = x_um * cal.px_per_micron, y_um * cal.px_per_micron
        h, w = fov_mask.shape
        x_edges = GridDetector._lattice_edges(cal.v_line_positions, step_x, w * inv_scale)
        y_edges = GridDetector._lattice_edges(cal.h_line_positions, step_y, h * inv_scale)
        coverages = GridDetector._box_coverages(fov_mask, inv_scale, x_edges, y_edges)
        if max(coverages) < CLIP_COVERAGE:
            return

        cal.is_partial_grid = True
        cal.sub_grid_rows, cal.sub_grid_cols = len(y_edges) - 1, len(x_edges) - 1
        cal.sub_square_area_mm2 = round(x_um * y_um * 1e-6, 8)
        cal.sub_square_origin_x, cal.sub_square_origin_y = round(float(x_edges[0]), 4), round(float(y_edges[0]), 4)
        cal.sub_square_step_x, cal.sub_square_step_y = round(float(step_x), 4), round(float(step_y), 4)
        cal.square_coverages = coverages

    @staticmethod
    def _estimate_tilt_angle(dark_dev: np.ndarray, fov_mask: np.ndarray) -> float:
        """Find rotation angle in [-8, +8] degrees that maximizes row/col projection sharpness."""
        h, w = dark_dev.shape
        # Downsample for fast coarse-to-fine angle search
        step = max(1, max(h, w) // 180)
        small = dark_dev[::step, ::step]
        small_fov = fov_mask[::step, ::step]
        if np.mean(small_fov) < 0.1:
            return 0.0

        # Emphasize thin linear features by subtracting local isotropic blur
        hp = np.clip(small - ndimage.gaussian_filter(small, sigma=2.5), 0.0, 1.0)
        if float(np.percentile(hp[small_fov], 98)) < 0.03:
            return 0.0

        def score_angle(deg: float) -> float:
            if deg == 0.0:
                rot = hp
            else:
                rot = ndimage.rotate(hp, -deg, reshape=False, order=1, mode="constant", cval=0.0)
            r_prof = rot.mean(axis=1)
            c_prof = rot.mean(axis=0)
            return float(np.var(r_prof) + np.var(c_prof))

        zero_score = score_angle(0.0)
        best_deg = 0.0
        best_score = zero_score

        # Coarse sweep every 1.0 deg
        for deg in np.linspace(-8.0, 8.0, 17):
            if abs(deg) < 1e-6:
                continue
            sc = score_angle(float(deg))
            if sc > best_score:
                best_score = sc
                best_deg = float(deg)

        # Require meaningful improvement over 0 deg to avoid spurious rotations on gridless slides
        if best_score < zero_score * 1.12:
            return 0.0

        # Fine sweep around best_deg every 0.25 deg
        for deg in np.linspace(best_deg - 1.0, best_deg + 1.0, 9):
            sc = score_angle(float(deg))
            if sc > best_score:
                best_score = sc
                best_deg = float(deg)

        return best_deg if best_score >= zero_score * 1.12 else 0.0

    @staticmethod
    def _find_axis_lines(
        dark_dev: np.ndarray,
        fov_mask: np.ndarray,
        axis: int,
    ) -> Tuple[List[int], float]:
        """Detect ruling lines along axis=1 (horizontal lines) or axis=0 (vertical lines).

        Uses continuity gating: a true ruling line is dark along a substantial fraction of the
        valid FOV along that row/column, unlike isolated cells.
        """
        h, w = dark_dev.shape
        # High-pass perpendicular to the line to suppress broad shading
        if axis == 1:
            bg = ndimage.gaussian_filter1d(dark_dev, sigma=5.0, axis=0)
        else:
            bg = ndimage.gaussian_filter1d(dark_dev, sigma=5.0, axis=1)
        ridge = np.clip(dark_dev - bg, 0.0, 1.0) * fov_mask.astype(np.float32)

        # Compute fraction of valid pixels on each row/col that exceed a dark-ridge threshold
        # AND robust trimmed mean (60th percentile along the line — immune to sparse cells!)
        counts = fov_mask.sum(axis=axis).astype(np.float32)
        min_span = max(32.0, (w if axis == 1 else h) * 0.28)
        valid_idx = counts >= min_span

        n = h if axis == 1 else w
        profile = np.zeros(n, dtype=np.float32)
        continuity = np.zeros(n, dtype=np.float32)

        # Estimate noise floor inside FOV
        fov_vals = ridge[fov_mask]
        if fov_vals.size < 100:
            return [], 0.0
        noise_sigma = float(np.median(np.abs(fov_vals - np.median(fov_vals))) * 1.4826) + 0.006
        pix_thresh = max(0.025, noise_sigma * 2.5)

        if axis == 1:
            dark_hits = (ridge > pix_thresh).sum(axis=1).astype(np.float32)
            sums = ridge.sum(axis=1)
        else:
            dark_hits = (ridge > pix_thresh).sum(axis=0).astype(np.float32)
            sums = ridge.sum(axis=0)

        safe_counts = np.maximum(counts, 1.0)
        continuity = np.where(valid_idx, dark_hits / safe_counts, 0.0)
        mean_ridge = np.where(valid_idx, sums / safe_counts, 0.0)

        # Combined line score: requires BOTH continuity across >= 25% of the FOV AND strong ridge
        profile = mean_ridge * np.clip((continuity - 0.20) / 0.25, 0.0, 1.0)
        profile_s = ndimage.gaussian_filter1d(profile, sigma=1.0)

        # Threshold peaks
        med = float(np.median(profile_s[valid_idx])) if np.any(valid_idx) else 0.0
        mad = float(np.median(np.abs(profile_s[valid_idx] - med)) * 1.4826) if np.any(valid_idx) else 0.0
        peak_thresh = max(0.012, med + max(5.0 * mad, 0.010))

        # Local maxima with minimum separation (merge triple lines into single center or keep distinct)
        min_sep = max(6, n // 45)
        max_f = ndimage.maximum_filter1d(profile_s, size=min_sep * 2 + 1)
        peaks = np.where((profile_s == max_f) & (profile_s >= peak_thresh) & (continuity >= 0.24))[0]

        lines = [int(p) for p in peaks]
        strength = float(np.clip(np.mean(continuity[peaks]) * 1.5, 0.0, 1.0)) if len(peaks) >= 2 else 0.0
        return lines, strength

    @staticmethod
    def _estimate_spacing(lines: List[int], dim: int) -> Optional[float]:
        """Estimate dominant regular spacing between detected grid lines."""
        if len(lines) < 2:
            return None
        diffs = np.diff(sorted(lines)).astype(np.float64)
        # Filter out tiny triple-line micro-gaps (< 3% of dim) and huge gaps (> 95% of dim)
        valid = diffs[(diffs >= dim * 0.035) & (diffs <= dim * 0.92)]
        if valid.size == 0:
            return None
        # Cluster around the most consistent spacing (mode via pairwise proximity)
        if valid.size <= 2:
            return float(np.median(valid))
        best_val = float(np.median(valid))
        best_count = 0
        for d in valid:
            inliers = valid[np.abs(valid - d) <= max(4.0, d * 0.10)]
            if inliers.size > best_count:
                best_count = inliers.size
                best_val = float(np.median(inliers))
        return best_val

    @staticmethod
    def _large_square_px(spacing: float, rulings_um: Tuple[float, ...], expected_px: float) -> float:
        """1 mm in pixels, reading ``spacing`` as whichever ruling (or the 1 mm border) best fits the view."""
        options = [spacing * 1000.0 / um for um in (*rulings_um, 1000.0)]
        return min(options, key=lambda px: abs(np.log(px / expected_px)))

    @staticmethod
    def _fit_comb(lines: List[int], pitch: float, dim: int) -> Optional[Tuple[float, float]]:
        """Fit six equally spaced lines (five squares) and return (first line, refined pitch).

        The comb matching the most detected lines wins; ties go to the most centered one, so extra
        outside lines or a missed border line do not shift the grid.
        """
        found = np.asarray(lines, dtype=np.float64)
        k = np.arange(6)
        best = None
        for line in found:
            for tooth in k:
                comb = line + (k - tooth) * pitch
                dist = np.abs(comb[:, None] - found[None, :])
                hit = dist.min(axis=1) <= 0.08 * pitch
                key = (int(hit.sum()), -abs(float(comb.mean()) - dim * 0.5))
                if best is None or key > best[0]:
                    best = (key, k[hit], found[dist.argmin(axis=1)[hit]])
        if best is None or best[0][0] < 2:
            return None
        slope, start = np.polyfit(best[1], best[2], 1)
        return float(start), float(slope)

    @staticmethod
    def _clipped_origin(
        lines: List[int], pitch: Optional[float], size: float, fov_mask: np.ndarray, axis: int, cautious: bool
    ) -> Optional[float]:
        """Start of a grid of width ``size`` when its outer lines lie outside the view, else None.

        Anchors on the edge that is still visible, or takes the most central placement if neither side
        settles it. With ``cautious``, a placement that is not clearly central gives way to the one showing
        least of the grid: counting only complete sub-squares is right for either placement, while treating
        a cut-off square as whole is not.

        ``axis`` is 0 for vertical lines and 1 for horizontal ones, as in ``_find_axis_lines``.
        """
        if pitch is None or len(lines) < 2:
            return None
        first, last = float(lines[0]), float(lines[-1])
        missing = int(round((size - (last - first)) / pitch))
        if missing < 1:
            return None
        dim, line_length = fov_mask.shape[1 - axis], fov_mask.shape[axis]

        def out_of_view(pos: float) -> bool:
            if not 0.04 * pitch <= pos <= dim - 1 - 0.04 * pitch:
                return True
            # _find_axis_lines ignores lines shorter than this
            return float(fov_mask.take(int(round(pos)), axis=1 - axis).sum()) < max(32.0, 0.28 * line_length)

        before, after = out_of_view(first - pitch), out_of_view(last + pitch)
        if before and after:
            starts = [first - k * pitch for k in range(missing + 1)]
            central = min(starts, key=lambda o: abs(o + 0.5 * size - 0.5 * dim))
            if cautious and abs(central + 0.5 * size - 0.5 * dim) > 0.25 * pitch:
                return min(starts, key=lambda o: min(dim, o + size) - max(0.0, o))
            return central
        if before:
            return last - size
        return first if after else None

    @staticmethod
    def _inpaint_grid_lines(flat_luma: np.ndarray, grid_mask: np.ndarray) -> np.ndarray:
        """Replace thin dark ruling-line pixels with local non-grid background estimate."""
        # Only inpaint pixels that are actually darker than background (ruling lines),
        # preserving bright refractile live cells that overlap a grid line!
        target = grid_mask & (flat_luma < 0.96)
        if not np.any(target):
            return flat_luma.copy()

        valid = (~grid_mask).astype(np.float32)
        num = ndimage.gaussian_filter(flat_luma * valid, sigma=3.5)
        den = np.maximum(ndimage.gaussian_filter(valid, sigma=3.5), 1e-4)
        bg_fill = num / den

        out = flat_luma.copy()
        # Gently lift dark ruling-line pixels toward local background
        out[target] = np.maximum(flat_luma[target], bg_fill[target])
        return out

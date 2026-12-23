"""Neubauer Improved hemocytometer grid line detection, deskew estimation, and calibration."""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional, Tuple

import numpy as np
from scipy import ndimage

from .models import (
    CLIP_COVERAGE,
    SCALE_AMBIGUOUS_WARNING,
    ChamberType,
    GridCalibration,
    GridMode,
    rotate_offset,
)

# Widest line spacing, as a fraction of the shorter image side, still read as sub-squares and not as 1 mm
MAX_SUB_SQUARE_RATIO = 0.48
# Typical width of the 1 mm square, as a fraction of the shorter image side, in a 10x photo
TYPICAL_LARGE_SQUARE_RATIO = 0.75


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
        spec = chamber_type.spec
        # Double lines are only 50 um apart, closer than the normal minimum separation in a 3x3 mm view
        min_sep = {axis: max(4, n // 200) if spec.double_line_um else None for axis, n in ((1, h), (0, w))}
        h_lines, h_strength = GridDetector._find_axis_lines(work_dark, work_fov, axis=1, min_sep=min_sep[1])
        v_lines, v_strength = GridDetector._find_axis_lines(work_dark, work_fov, axis=0, min_sep=min_sep[0])
        if not h_lines and not v_lines:
            # No ruling to be tilted: the angle came from cells or dust
            rotation_deg, work_fov = 0.0, fov_mask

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

        # Double rulings are measured between pair centers. The mask above still covers both lines.
        double_lines = False
        if spec.double_line_um:
            h_lines, v_lines, double_lines = GridDetector._merge_double_lines(h_lines, v_lines)

        # 3) Estimate spacing & px_per_micron
        spacing_h = GridDetector._estimate_spacing(h_lines, h)
        spacing_v = GridDetector._estimate_spacing(v_lines, w)
        spacings = [s for s in (spacing_h, spacing_v) if s is not None]
        sub_spacing_work = float(np.median(spacings)) if spacings else None

        auto_detected = False
        confidence = 0.0
        inv_scale = 1.0 / max(scale_factor, 1e-6)
        scale_warnings: List[str] = []
        ruling_um = spec.ruling_um
        # Squares per 1 mm box if the box is found by matching evenly spaced lines, else None
        comb_squares: Optional[int] = None

        if manual_px_per_micron is not None and manual_px_per_micron > 0:
            px_per_um_orig = manual_px_per_micron
            if manual_px_per_micron == spec.default_px_per_micron:
                # The slide preset, not a measurement: it holds for the native capture size only
                px_per_um_orig = spec.default_scale_for(w * inv_scale, h * inv_scale)
                if px_per_um_orig != manual_px_per_micron:
                    scale_warnings.append(
                        f"Image looks resized from the native {spec.default_image_size[0]} px capture; scale adjusted from "
                        f"{manual_px_per_micron:.4f} to {px_per_um_orig:.4f} px/um. If it was cropped instead, enter the scale."
                    )
            large_sq_work = (1000.0 * px_per_um_orig) * scale_factor
        elif sub_spacing_work is not None and len(h_lines) >= 2 and len(v_lines) >= 2:
            # Determine whether detected spacing is a 250um sub-square (4 per 1mm) or 1000um large square
            # In single_square_1mm mode, a 1mm large square spans ~55-95% of the FOV,
            # so 250um sub-squares span ~14-24% of min(h, w).
            min_dim = float(min(h, w))
            ratio = sub_spacing_work / min_dim
            if grid_mode == GridMode.CENTER_5X5_SUBSQUARES:
                if double_lines:
                    # Burker squares repeat every 0.25 mm, so 1 mm holds four of them and not five
                    comb_squares = 4
                    large_sq_work = GridDetector._large_square_px(sub_spacing_work, (250.0,), min_dim * TYPICAL_LARGE_SQUARE_RATIO)
                else:
                    # 0.2 mm squares (x5 = 1000 um); 0.05 mm rulings inside them; or only the 1 mm border
                    comb_squares = 5
                    large_sq_work = GridDetector._large_square_px(sub_spacing_work, (200.0, 50.0), min_dim * TYPICAL_LARGE_SQUARE_RATIO)
            elif ruling_um != (250.0,):
                # Rulings that are not 1/4 mm: Makler, KOVA, Malassez. The geometric mean over both axes
                # does not depend on which way round a Malassez grid was photographed.
                target = min_dim * (0.28 if grid_mode == GridMode.FULL_GRID_3MM else TYPICAL_LARGE_SQUARE_RATIO)
                spacing = float(np.exp(np.mean(np.log(spacings))))
                pitch_um = float(np.exp(np.mean(np.log(ruling_um))))
                if grid_mode == GridMode.SINGLE_SQUARE_1MM and pitch_um > 200.0:
                    # KOVA and Malassez, often zoomed in. A wide gap is a zoomed-in small square unless the lines
                    # prove to be a lone 1 mm frame.
                    if len(ruling_um) == 1 and max(spacings) > 1.5 * min(spacings):
                        spacing = min(spacings)  # a line was missed along the other axis
                    if GridDetector._is_lone_frame(h_lines, v_lines, work_fov):
                        large_sq_work = spacing
                    else:
                        large_sq_work = spacing * 1000.0 / pitch_um
                        looks_like_border = GridDetector._large_square_px(spacing, (pitch_um,), target) == spacing
                        if looks_like_border and len(h_lines) == 2 and len(v_lines) == 2:
                            scale_warnings.append(GridDetector._ambiguous(pitch_um, (1000.0,)))
                else:
                    large_sq_work = GridDetector._large_square_px(spacing, (pitch_um,), target)
            elif grid_mode == GridMode.SINGLE_SQUARE_1MM:
                if ratio > MAX_SUB_SQUARE_RATIO and 0.08 <= min(spacings) / min_dim <= MAX_SUB_SQUARE_RATIO:
                    # A line was missed along one axis; the finer axis shows the true pitch
                    sub_spacing_work = min(spacings)
                    ratio = sub_spacing_work / min_dim
                if 0.32 < ratio <= MAX_SUB_SQUARE_RATIO:
                    # Zoomed in: only 2-3 of the 250 um sub-squares fit across the view. If a line was missed,
                    # the typical gap is a multiple of 250 um and a finer gap shows the true pitch.
                    gaps = np.concatenate([np.diff(h_lines), np.diff(v_lines)])
                    finest = float(gaps[gaps >= 0.08 * min_dim].min(initial=sub_spacing_work))
                    if finest < 0.75 * sub_spacing_work:
                        sub_spacing_work = finest
                if ratio > MAX_SUB_SQUARE_RATIO:
                    # Large 1000 um outer lines
                    large_sq_work = sub_spacing_work
                elif chamber_type == ChamberType.NEUBAUER_IMPROVED:
                    large_sq_work, ruling_um, note = GridDetector._neubauer_scale(h_lines, v_lines, spacings, sub_spacing_work, work_fov)
                    if note:
                        scale_warnings.append(note)
                    if max(ruling_um) < 250.0:
                        comb_squares = 5  # the central square
                else:
                    # Every other chamber in this group is ruled at 250 um throughout
                    large_sq_work = sub_spacing_work * 4.0
                    if spec.double_line_um and not double_lines and (ratio < 0.08 or len(h_lines) == len(v_lines) == 2):
                        # The two lines of one double line, or fine lines, could look the same
                        scale_warnings.append(GridDetector._ambiguous(250.0, (spec.double_line_um,)))
            elif grid_mode == GridMode.FULL_GRID_3MM:
                if 0.05 <= ratio <= 0.14:
                    # 250 um sub-squares inside 3x3 mm grid (12 per 3mm)
                    large_sq_work = sub_spacing_work * 4.0
                else:
                    # 1000 um large squares (3 per 3mm)
                    large_sq_work = sub_spacing_work
            else:
                large_sq_work = sub_spacing_work * 4.0 if ratio < 0.3 else sub_spacing_work

            if comb_squares:
                combs = [
                    GridDetector._fit_comb(lines, large_sq_work / comb_squares, dim, comb_squares)
                    for lines, dim in ((v_lines, w), (h_lines, h))
                ]
                pitches = [c[1] for c in combs if c is not None]
                if pitches:
                    large_sq_work = comb_squares * float(np.mean(pitches))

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

        # Determine grid origin & total grid size in original pixels. The line positions are those of the
        # straightened image, so the origin is too; it is moved into the photo's own frame at the end.
        large_sq_orig = 1000.0 * px_per_um_orig
        grid_span_squares = 3.0 if grid_mode == GridMode.FULL_GRID_3MM else 1.0
        grid_w_orig = large_sq_orig * grid_span_squares
        grid_h_orig = large_sq_orig * grid_span_squares

        orig_w = w * inv_scale
        orig_h = h * inv_scale

        if auto_detected and comb_squares:
            # Trusting the outermost line would shift every cell by a whole square if one line were missed
            origin_x = combs[0][0] * inv_scale if combs[0] else max(0.0, (orig_w - grid_w_orig) * 0.5)
            origin_y = combs[1][0] * inv_scale if combs[1] else max(0.0, (orig_h - grid_h_orig) * 0.5)
        elif auto_detected:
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
            clipped_x = GridDetector._clipped_origin(v_lines, spacing_v, grid_work, work_fov, 0, cautious=single)
            clipped_y = GridDetector._clipped_origin(h_lines, spacing_h, grid_work, work_fov, 1, cautious=single)
            origin_x = origin_x if clipped_x is None else clipped_x * inv_scale
            origin_y = origin_y if clipped_y is None else clipped_y * inv_scale
            # An even run of lines exactly as long as the grid is the grid itself. This leaves out stray lines,
            # such as the rim of the eyepiece, that would shift the box.
            run_x, run_y = (GridDetector._grid_run_start(*a, grid_work) for a in ((v_lines, spacing_v), (h_lines, spacing_h)))
            origin_x = origin_x if run_x is None else run_x * inv_scale
            origin_y = origin_y if run_y is None else run_y * inv_scale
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
            warnings=scale_warnings,
        )

        GridDetector._measure_visibility(
            calibration, fov_mask, inv_scale, ruling_um, spacing_v, spacing_h,
            scale_known=auto_detected or bool(manual_px_per_micron and manual_px_per_micron > 0),
        )
        GridDetector._to_photo_frame(calibration, (w - 1) * 0.5 * inv_scale, (h - 1) * 0.5 * inv_scale)

        return GridAnalysis(
            calibration=calibration,
            grid_mask=grid_mask,
            inpainted_luma=inpainted,
            rotation_deg=rotation_deg,
        )

    @staticmethod
    def _to_photo_frame(cal: GridCalibration, center_x: float, center_y: float) -> None:
        """Move the counting boxes from the straightened image into the photo.

        The image was straightened about its center. Each box is stored as an upright box tilted about its
        own center, so only that center has to move.
        """
        if cal.rotation_deg == 0.0:
            return

        def move(x: float, y: float, width: float, height: float) -> Tuple[float, float]:
            dx, dy = rotate_offset(x + 0.5 * width - center_x, y + 0.5 * height - center_y, cal.rotation_deg)
            return center_x + dx - 0.5 * width, center_y + dy - 0.5 * height

        x, y = move(cal.origin_x, cal.origin_y, cal.grid_width_px, cal.grid_height_px)
        cal.origin_x, cal.origin_y = round(x, 2), round(y, 2)
        if cal.is_partial_grid:
            x, y = move(
                cal.sub_square_origin_x, cal.sub_square_origin_y,
                cal.sub_grid_cols * cal.sub_square_step_x, cal.sub_grid_rows * cal.sub_square_step_y,
            )
            cal.sub_square_origin_x, cal.sub_square_origin_y = round(x, 4), round(y, 4)

    @staticmethod
    def _ambiguous(read_as_um: float, others_um: Tuple[float, ...]) -> str:
        others = " or ".join(f"{um / 1000.0:.2g}" for um in others_um)
        return f"{SCALE_AMBIGUOUS_WARNING}: read as {read_as_um / 1000.0:.2g} mm, but {others} mm also fits. Confirm the scale."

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
        found = np.asarray(lines, dtype=np.float64)
        found = found[np.isfinite(found)]
        if found.size:
            offsets = (found[None, :] - found[:, None] + 0.5 * step) % step - 0.5 * step
            hits = np.abs(offsets) <= 0.08 * step
            best = int(hits.sum(axis=1).argmax())
            aligned = offsets[best][hits[best]]
            phase = found[best] + (aligned.mean() if aligned.size else 0.0)
        else:
            phase = 0.5 * (dim % step)
        start = -((-phase) % step)
        return start + step * np.arange(int(np.ceil((dim - start) / step - 1e-6)) + 1)

    @staticmethod
    def _measure_visibility(
        cal: GridCalibration,
        fov_mask: np.ndarray,
        inv_scale: float,
        ruling_um: Tuple[float, ...],
        spacing_x: Optional[float],
        spacing_y: Optional[float],
        scale_known: bool,
    ) -> None:
        """Measure how much of each counting square is visible, and switch to a partial grid if needed."""
        cal.fov_area_fraction = float(np.mean(fov_mask))
        if cal.grid_mode == GridMode.FREE_FOV:
            return

        # Straighten the mask like the image was. The padding keeps the corners that turn out of the frame.
        pad = 0
        if cal.rotation_deg != 0.0:
            pad = int(np.ceil(0.5 * np.hypot(*fov_mask.shape) * np.sin(np.deg2rad(abs(cal.rotation_deg))))) + 1
            padded = np.pad(fov_mask, pad).astype(np.float32)
            fov_mask = ndimage.rotate(padded, -cal.rotation_deg, reshape=False, order=0, mode="constant", cval=0.0) > 0.5
        shift = pad * inv_scale

        n = cal.grid_mode.squares_per_side
        edges = np.arange(n + 1) * cal.grid_mode.square_um * cal.px_per_micron
        cal.square_coverages = GridDetector._box_coverages(fov_mask, inv_scale, shift + cal.origin_x + edges, shift + cal.origin_y + edges)
        if cal.grid_mode != GridMode.SINGLE_SQUARE_1MM or cal.square_coverages[0] >= CLIP_COVERAGE or not scale_known:
            return

        x_um, y_um = max(ruling_um), min(ruling_um)
        if spacing_x and spacing_y and spacing_x < spacing_y:
            x_um, y_um = y_um, x_um  # Malassez photographed the other way round
        step_x, step_y = x_um * cal.px_per_micron, y_um * cal.px_per_micron
        if not min(step_x, step_y) >= 4.0 * inv_scale:
            return  # squares of a few pixels: the scale is wrong, and the lattice would be huge
        h, w = (n - 2 * pad for n in fov_mask.shape)
        x_edges = GridDetector._lattice_edges(cal.v_line_positions, step_x, w * inv_scale)
        y_edges = GridDetector._lattice_edges(cal.h_line_positions, step_y, h * inv_scale)
        coverages = GridDetector._box_coverages(fov_mask, inv_scale, shift + x_edges, shift + y_edges)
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
        # Darkest pixel of each block: plain striding would skip right over some of the thin lines
        small = ndimage.maximum_filter(dark_dev, size=step)[::step, ::step] if step > 1 else dark_dev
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

        # Fine sweep around best_deg every 0.25 deg, also around 0: a tilt of half a degree lies between
        # the coarse steps but already smears the lines
        for deg in np.linspace(best_deg - 1.0, best_deg + 1.0, 9):
            sc = score_angle(float(deg))
            if sc > best_score:
                best_score = sc
                best_deg = float(deg)

        # Require meaningful improvement over 0 deg to avoid spurious rotations on gridless slides
        return best_deg if best_score >= zero_score * 1.12 else 0.0

    @staticmethod
    def _find_axis_lines(
        dark_dev: np.ndarray,
        fov_mask: np.ndarray,
        axis: int,
        min_sep: Optional[int] = None,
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
        # AND robust trimmed mean (60th percentile along the line; immune to sparse cells!)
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
        min_sep = min_sep or max(6, n // 45)
        max_f = ndimage.maximum_filter1d(profile_s, size=min_sep * 2 + 1)
        peaks = np.where((profile_s == max_f) & (profile_s >= peak_thresh) & (continuity >= 0.24))[0]

        lines = [int(p) for p in peaks]
        strength = float(np.clip(np.mean(continuity[peaks]) * 1.5, 0.0, 1.0)) if len(peaks) >= 2 else 0.0
        return lines, strength

    @staticmethod
    def _estimate_spacing(lines: List[float], dim: int) -> Optional[float]:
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
    def _merge_double_lines(h_lines: List[int], v_lines: List[int]) -> Tuple[List[float], List[float], bool]:
        """Replace each double line of a Burker ruling (200 um squares, 50 um apart) by its center.

        A pair is a small gap whose neighboring gaps are all much wider, so evenly spaced fine lines are
        never merged. Where only one line of a pair was found, it is moved onto the lattice of the centers.
        """
        def pairs_in(lines: List[int], width: Optional[float] = None) -> List[int]:
            gaps = np.diff(lines).astype(np.float64)
            found = []
            for i, gap in enumerate(gaps):
                beside = [*gaps[max(0, i - 1):i], *gaps[i + 1:i + 2]]
                # Expected 4:1. A lone gap has no neighbor and must match the pairs of the other axis.
                if beside and gap > 0 and min(beside) >= 2.5 * gap or not beside and width and abs(gap / width - 1.0) <= 0.3:
                    found.append(i)
            return found

        axes = [sorted(h_lines), sorted(v_lines)]
        pairs = [pairs_in(lines) for lines in axes]
        widths = [lines[i + 1] - lines[i] for lines, idx in zip(axes, pairs) for i in idx]
        wide = [g for lines, idx in zip(axes, pairs) for i, g in enumerate(np.diff(lines)) if i not in idx]
        if not widths or not wide:
            return list(h_lines), list(v_lines), False
        # The typical wide gap is 200 um, or 250 um if one line of many pairs was missed
        width, pitch = float(np.median(widths)), float(np.median(widths)) + float(np.median(wide))
        if not 0.15 <= width / pitch <= 0.35:
            return list(h_lines), list(v_lines), False

        merged: List[List[float]] = []
        for lines, idx in zip(axes, pairs):
            idx = [i for i in (idx or pairs_in(lines, width)) if abs((lines[i + 1] - lines[i]) / width - 1.0) <= 0.35]
            centers = [0.5 * (lines[i] + lines[i + 1]) for i in idx]
            used = {j for i in idx for j in (i, i + 1)}
            singles = [float(v) for j, v in enumerate(lines) if j not in used]
            if centers:
                near = np.diff(centers)
                near = near[np.abs(near / pitch - 1.0) <= 0.25]
                step = float(np.median(near)) if near.size else width * 5.0
                for i, line in enumerate(singles):
                    center = min(centers, key=lambda c: abs(c - line))
                    snapped = center + round((line - center) / step) * step
                    if abs(line - snapped) <= 0.75 * width:
                        singles[i] = snapped
            out: List[float] = []
            for pos in sorted(centers + singles):
                if not out or pos - out[-1] > 0.5 * width:
                    out.append(pos)
            merged.append(out)
        return merged[0], merged[1], True

    @staticmethod
    def _regular_run(lines: List[float], spacing: float, bridge: bool = True) -> Tuple[int, float, float, float]:
        """Longest run of evenly spaced lines: (intervals, first line, last line, refined spacing).

        One missed line in a row is bridged (unless ``bridge`` is False) and lines between the regular ones are ignored. 200 and 250 um
        gaps differ by 20%, so a run never crosses from one ruling into the other.
        """
        found = np.asarray(sorted(lines), dtype=np.float64)
        best: Tuple[int, float, float, float] = (0, 0.0, 0.0, spacing)
        for start in found:
            index, pos = [0], [float(start)]
            while True:
                for k in (1, 2) if bridge else (1,):
                    nearest = float(found[np.abs(found - (pos[-1] + k * spacing)).argmin()])
                    if abs(nearest - (pos[-1] + k * spacing)) <= 0.15 * spacing:
                        index.append(index[-1] + k)
                        pos.append(nearest)
                        break
                else:
                    break
            if index[-1] > best[0]:
                best = (index[-1], pos[0], pos[-1], float(np.polyfit(index, pos, 1)[0]))
        return best

    @staticmethod
    def _grid_run_start(lines: List[float], spacing: Optional[float], size: float) -> Optional[float]:
        """First line of the longest even run if that run spans exactly ``size``, else None."""
        if spacing is None or size < 1.5 * spacing:
            return None
        intervals, first, last, _ = GridDetector._regular_run(lines, spacing)
        return first if intervals and abs(last - first - size) <= 0.1 * spacing else None

    @staticmethod
    def _neubauer_scale(
        h_lines: List[float], v_lines: List[float], spacings: List[float], spacing: float, fov_mask: np.ndarray
    ) -> Tuple[float, Tuple[float, ...], Optional[str]]:
        """1 mm in pixels, the ruling behind it (um) and a warning if other rulings fit as well.

        A Neubauer 1 mm square is ruled every 250 um in the corners (4 squares), 200 um in the center (5) and
        50 um inside the center (20). The number of equal gaps in a row tells them apart.
        """
        min_dim = float(min(fov_mask.shape))
        runs = [GridDetector._regular_run(lines, s) for lines, s in zip((v_lines, h_lines), (spacing, spacing))]
        if len(spacings) == 2 and 1.17 <= max(spacings) / min(spacings) <= 1.33:
            # The squares between center and corner are ruled every 250 um one way and every 200 um the other
            own = [GridDetector._regular_run(h_lines, spacings[0]), GridDetector._regular_run(v_lines, spacings[1])]
            coarse, fine = sorted(own, key=lambda r: -r[3])
            if 2 <= coarse[0] <= 4 and 2 <= fine[0] <= 5:
                return 0.5 * (4.0 * coarse[3] + 5.0 * fine[3]), (250.0, 200.0), None

        longest = max(r[0] for r in runs)
        # The run ends inside the view on both sides, so all of its lines were seen
        complete = {
            r[0] for r, axis in zip(runs, (0, 1))
            if r[0] and not GridDetector._out_of_view(r[1] - r[3], r[3], fov_mask, axis)
            and not GridDetector._out_of_view(r[2] + r[3], r[3], fov_mask, axis)
        }
        pitch = float(np.mean([r[3] for r in runs if r[0] == longest])) if longest >= 3 else spacing

        def implausibility(um: float) -> float:
            return abs(float(np.log(pitch * 1000.0 / um / min_dim / TYPICAL_LARGE_SQUARE_RATIO)))

        fine_fits = implausibility(50.0) <= float(np.log(3.0))  # 1 mm would be at most 2.25 times the view
        others: Tuple[float, ...] = ()
        # A wide view shows the 200 um center squares beside the 250 um corner squares, which settles both
        center_run = max(GridDetector._regular_run(lines, 0.8 * spacing, bridge=False)[0] for lines in (v_lines, h_lines))
        if center_run >= 3 and 2 <= longest <= 4:
            um = 250.0
        elif any(6 <= n <= 12 for n in complete):
            # Too many squares for 200 um and too few for the 20 of 50 um: a whole 3 x 3 mm grid ruled at 250 um
            um, others = 250.0, (50.0,)
        elif longest > 5:
            um = 50.0
            if longest <= 12 and spacing / min_dim < 0.1:
                others = (250.0,)  # cut off by the view, so the full number of squares is unknown
        elif longest == 5:
            um = 200.0 if 5 in complete else min((200.0, 50.0), key=implausibility)
            if 5 not in complete and fine_fits:
                others = (50.0,) if um == 200.0 else (200.0,)
        elif longest == 4 and (4 in complete or not fine_fits):
            um = 250.0
        else:
            um = min((250.0, 200.0, 50.0), key=implausibility) if spacing / min_dim < 0.08 else 250.0
            others = tuple(o for o in (250.0, 200.0, 50.0) if o != um and (o > 50.0 or fine_fits))
        return pitch * 1000.0 / um, (um,), GridDetector._ambiguous(um, others) if others else None

    @staticmethod
    def _is_lone_frame(h_lines: List[float], v_lines: List[float], fov_mask: np.ndarray) -> bool:
        """True if each axis shows exactly two lines and the next line on either side would have been seen.

        A gap at the outer edge of a ruled area has no further line on one side only, so both sides count.
        """
        for lines, axis in ((v_lines, 0), (h_lines, 1)):
            if len(lines) != 2:
                return False
            first, last = lines
            gap = last - first
            if any(GridDetector._out_of_view(pos, gap, fov_mask, axis) for pos in (first - gap, last + gap)):
                return False
        return True

    @staticmethod
    def _out_of_view(pos: float, pitch: float, fov_mask: np.ndarray, axis: int) -> bool:
        """True if a line at ``pos`` could not have been detected. ``axis`` is as in ``_clipped_origin``."""
        dim, line_length = fov_mask.shape[1 - axis], fov_mask.shape[axis]
        if not 0.04 * pitch <= pos <= dim - 1 - 0.04 * pitch:
            return True
        # _find_axis_lines ignores lines shorter than this
        return float(fov_mask.take(int(round(pos)), axis=1 - axis).sum()) < max(32.0, 0.28 * line_length)

    @staticmethod
    def _fit_comb(lines: List[float], pitch: float, dim: int, squares: int = 5) -> Optional[Tuple[float, float]]:
        """Fit equally spaced lines around ``squares`` squares and return (first line, refined pitch).

        The comb matching the most detected lines wins; ties go to the most centered one, so extra
        outside lines or a missed border line do not shift the grid.
        """
        found = np.asarray(lines, dtype=np.float64)
        k = np.arange(squares + 1)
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
        lines: List[float], pitch: Optional[float], size: float, fov_mask: np.ndarray, axis: int, cautious: bool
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
        dim = fov_mask.shape[1 - axis]
        before, after = (GridDetector._out_of_view(pos, pitch, fov_mask, axis) for pos in (first - pitch, last + pitch))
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

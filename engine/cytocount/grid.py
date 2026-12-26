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
# Triple rulings mark 1 mm. Their outer lines lie this far from the middle one, as a fraction of the line pitch
TRIPLE_SIDE = (0.065, 0.16)
# A wide view of a 4 x 4 mm Fuchs-Rosenthal grid shows 250 um as little as this fraction of the field
MIN_FULL_GRID_RATIO = 0.026
# Lines further apart than this fraction of the view are too few to tell 0.25 mm from 1 mm
ZOOMED_SPACING_RATIO = 0.34


class RulingTrace:
    """Course of one family of rulings (axis 0: vertical lines, axis 1: horizontal lines) through the photo.

    A phone held to an eyepiece bends the rulings and makes them converge, by more than their own width over
    the field. Every line of the family is described by one smooth map: the line crossing the image center row
    (or column) at ``u`` lies at ``u + shift(t, u)``, where ``t`` runs along the line.
    """

    def __init__(self, axis: int, shape: Tuple[int, int], slope: float = 0.0):
        self.axis = axis
        self.length, self.width = shape if axis == 0 else shape[::-1]
        self.half = 0.5 * min(shape)
        self.coeffs = np.zeros(7)
        self.coeffs[0] = slope * self.half

    @property
    def is_bent(self) -> bool:
        """True if the lines converge or curve, as they do in a photo taken by hand through an eyepiece."""
        return bool(np.any(self.coeffs[1:]))

    @staticmethod
    def basis(t: np.ndarray, x: np.ndarray) -> Tuple[np.ndarray, ...]:
        """Tilt, convergence, and the bending terms of lens distortion. All vanish on the center row, t = 0."""
        return t, t * x, t * t, t * t * x, t ** 3, t * x * x, t ** 3 * x

    def normalize(self, along: np.ndarray, across: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        return (along - 0.5 * (self.length - 1)) / self.half, (across - 0.5 * (self.width - 1)) / self.half

    def shift(self, along: np.ndarray, across: np.ndarray) -> np.ndarray:
        return sum(c * f for c, f in zip(self.coeffs, self.basis(*self.normalize(along, across))) if c)

    def to_photo(self, along: np.ndarray, across: np.ndarray) -> np.ndarray:
        """Photo coordinate across the lines for straightened position ``across``."""
        return across + self.shift(along, across)

    def to_straight(self, along: np.ndarray, photo_across: np.ndarray) -> np.ndarray:
        """Inverse of ``to_photo``; the map is close to the identity, so a few fixed-point steps suffice."""
        across = photo_across
        for _ in range(4):
            across = photo_across - self.shift(along, across)
        return across

    def across_map(self) -> np.ndarray:
        """``to_straight`` for every photo pixel [H, W]. The map is smooth, so it is interpolated from every 8th pixel."""
        along, across = (np.arange(0, n + 8, 8, dtype=np.float32) for n in (self.length, self.width))
        offset = self.to_straight(along[:, None], np.broadcast_to(across, (along.size, across.size))) - across
        fine = [np.arange(n, dtype=np.float32) / 8.0 for n in (self.length, self.width)]
        lo = [np.minimum(f.astype(np.intp), len(c) - 2) for f, c in zip(fine, (along, across))]
        part = [(f - i).astype(np.float32) for f, i in zip(fine, lo)]
        rows = offset[lo[0]] * (1.0 - part[0][:, None]) + offset[lo[0] + 1] * part[0][:, None]
        full = rows[:, lo[1]] * (1.0 - part[1]) + rows[:, lo[1] + 1] * part[1] + np.arange(self.width, dtype=np.float32)
        full = full.astype(np.float32)
        return full if self.axis == 0 else full.T

    def straighten(self, image: np.ndarray, step: int = 1, cval: float = 0.0) -> np.ndarray:
        """Image with the lines of this family made exactly vertical, every ``step``-th row along them."""
        source = image if self.axis == 0 else image.T
        along = np.arange(0, self.length, step, dtype=np.float32)[:, None]
        across = np.arange(self.width, dtype=np.float32)[None, :]
        cols = np.broadcast_to(self.to_photo(along, across), (along.size, self.width))
        return ndimage.map_coordinates(
            source, [np.broadcast_to(along, cols.shape), cols], order=1, mode="constant", cval=cval
        )


@dataclass
class RulingLayer:
    """Everything needed to take the rulings out of any channel of the photo."""

    traces: Tuple[RulingTrace, RulingTrace]
    fov_mask: np.ndarray
    pitch: float                  # distance between neighboring rulings, at most 250 um (working px)
    across: List[np.ndarray]      # per axis: straightened position of every photo pixel
    levels: List[np.ndarray]      # per axis: flat [H, W] indices of the pixels on its rulings
    crossing: np.ndarray          # flat indices of the pixels where the lines themselves cross
    near_crossing: np.ndarray     # ... and of those on a ruling a little way around the crossings
    core_mask: np.ndarray         # bool [H, W] the lines themselves, without halos and enclosed channels


@dataclass
class GridAnalysis:
    calibration: GridCalibration
    grid_mask: np.ndarray         # bool [H, W] detected ruling lines (working coords)
    inpainted_luma: np.ndarray    # float32 [H, W] flat_luma with ruling lines gently removed
    rotation_deg: float
    rulings: Optional[RulingLayer] = None  # None without a detected ruling
    large_areas: int = 0  # dark areas far larger than a cell, counted during cell detection
    inverted_cells: int = 0  # dark-body + bright-halo cells (phase contrast or defocus)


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
        min_px_per_um: float = 0.0,
    ) -> GridAnalysis:
        """Calibrate, and separate the rulings from the cells.

        At a working scale below ``min_px_per_um`` the caller only wants the scale, so the rulings stay in.
        """
        h, w = flat_luma.shape

        # Etched lines are dark. Metallic, phase-contrast and molded plastic lines are bright, or bright and
        # dark side by side, so the deviation in either direction is kept as well.
        fov_f = fov_mask.astype(np.float32)
        dark_dev = np.clip(1.0 - flat_luma, 0.0, 1.0) * fov_f
        bright_dev = np.clip(flat_luma - 1.0, 0.0, 1.0) * fov_f
        any_dev = np.maximum(dark_dev, bright_dev)

        # 1) Estimate small tilt angle (-10..+10 deg) using directional projection variance
        rotation_deg = 0.0
        if auto_deskew:
            rotation_deg = GridDetector._estimate_tilt_angle(dark_dev, fov_mask)
            if rotation_deg == 0.0:
                rotation_deg = GridDetector._estimate_tilt_angle(any_dev, fov_mask)
        if abs(rotation_deg) < 0.35:
            rotation_deg = 0.0

        # 2) Follow both sets of rulings through the photo and detect them on the straightened image
        spec = chamber_type.spec
        slope = float(np.tan(np.deg2rad(rotation_deg)))
        traces: Optional[Tuple[RulingTrace, RulingTrace]] = (RulingTrace(0, (h, w), slope), RulingTrace(1, (h, w), -slope))
        if auto_deskew and grid_mode != GridMode.FREE_FOV:  # a photo without a grid has nothing to follow
            traces = tuple(GridDetector._trace_rulings(flat_luma, fov_mask, trace) for trace in traces)
        # Double lines are only 50 um apart, closer than the normal minimum separation in a 3x3 mm view
        min_sep = [max(4, n // 200) if spec.double_line_um else None for n in (w, h)]
        found = []
        for axis in (0, 1):
            fov_s = traces[axis].straighten(fov_f) > 0.5
            dark, both = (
                GridDetector._find_axis_lines(traces[axis].straighten(dev), fov_s, axis=0, min_sep=min_sep[axis])
                for dev in (dark_dev, any_dev)
            )
            found.append(both if both[1] > 1.1 * dark[1] and len(both[0]) >= len(dark[0]) else dark)
        (v_lines, v_strength), (h_lines, h_strength) = found
        detected = ([float(x) for x in v_lines], [float(y) for y in h_lines])
        confirmed: Tuple[List[float], List[float]] = ([], [])
        if not h_lines and not v_lines:
            # No ruling to be tilted: the angle came from cells or dust
            rotation_deg, traces = 0.0, None

        # Shorter side of the area that shows the slide; black borders around an eyepiece view do not count
        ys, xs = np.nonzero(fov_mask)
        view_dim = float(min(np.ptp(ys), np.ptp(xs)) + 1) if ys.size else float(min(h, w))
        # Triple rulings are the 1 mm borders. Where they are resolved they settle the origin and the scale.
        box: Optional[Tuple[float, float, float, float]] = None
        if traces is not None and not spec.double_line_um and spec.ruling_um == (250.0,) and grid_mode in (
            GridMode.SINGLE_SQUARE_1MM, GridMode.FULL_GRID_3MM
        ):
            smallest = 0.8 * MIN_FULL_GRID_RATIO * view_dim if grid_mode == GridMode.FULL_GRID_3MM else 0.06 * view_dim
            gaps = [GridDetector._estimate_spacing(found, max(h, w), smallest=smallest) for found in (v_lines, h_lines)]
            pitches = [g for g in gaps if g is not None]
            lattices = [
                GridDetector._lattice_lines(flat_luma, fov_mask, trace, min(pitches)) if pitches else None for trace in traces
            ]
            if all(lattice is not None for lattice in lattices):
                box = GridDetector._box_between_triples(lattices, traces, fov_mask, grid_mode, chamber_type)
            if box is not None:
                # Tilt of the counting box itself, which on a distorted photo is not that of the whole field
                v_lines, h_lines = ([float(c) for c in lattice[0]] for lattice in lattices)
                confirmed = (v_lines, h_lines)
                rotation_deg = box[3]

        if rotation_deg != 0.0:
            work_fov = ndimage.rotate(fov_f, -rotation_deg, reshape=False, order=0, mode="constant", cval=0.0) > 0.5
        else:
            work_fov = fov_mask

        # Double rulings are measured between pair centers. The mask above still covers both lines.
        double_lines = False
        if spec.double_line_um:
            h_lines, v_lines, double_lines = GridDetector._merge_double_lines(h_lines, v_lines)

        # 3) Estimate spacing & px_per_micron
        # In a wide view 250 um can be less than the usual minimum gap between two separate lines
        wide_view = {"smallest": 0.8 * MIN_FULL_GRID_RATIO * view_dim} if grid_mode == GridMode.FULL_GRID_3MM else {}
        spacing_h = GridDetector._estimate_spacing(h_lines, h, **wide_view)
        spacing_v = GridDetector._estimate_spacing(v_lines, w, **wide_view)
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
        elif box is not None:
            large_sq_work = box[2]
            px_per_um_orig = (large_sq_work * inv_scale) / 1000.0
            auto_detected = True
            confidence = float(np.clip(0.5 * (h_strength + v_strength), 0.0, 1.0))
        elif sub_spacing_work is not None and len(h_lines) >= 2 and len(v_lines) >= 2:
            # Determine whether detected spacing is a 250um sub-square (4 per 1mm) or 1000um large square
            # In single_square_1mm mode, a 1mm large square spans ~55-95% of the FOV,
            # so 250um sub-squares span ~14-24% of min(h, w).
            min_dim = float(min(h, w))
            if grid_mode == GridMode.FULL_GRID_3MM and view_dim < 0.72 * max(h, w):
                min_dim = view_dim
            ratio = sub_spacing_work / min_dim
            if grid_mode == GridMode.CENTER_5X5_SUBSQUARES:
                if double_lines and chamber_type != ChamberType.BURKER_TURK:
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
                if MIN_FULL_GRID_RATIO <= ratio <= 0.14:
                    # 250 um sub-squares inside a 3x3 mm grid (12 across) or a 4x4 mm one (16 across)
                    large_sq_work = sub_spacing_work * 4.0
                else:
                    # 1000 um large squares (3 per 3mm)
                    large_sq_work = sub_spacing_work
                    if ratio > 0.14:
                        scale_warnings.append(GridDetector._ambiguous(1000.0, (250.0,)))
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
            fov_span = view_dim
            if grid_mode == GridMode.FULL_GRID_3MM:
                large_sq_work = (fov_span * 0.90) / 3.0
            else:
                large_sq_work = fov_span * 0.82
            px_per_um_orig = (large_sq_work * inv_scale) / 1000.0

        # With only a few lines in view, nothing shows whether they are 0.25 mm or 1 mm apart
        if (
            auto_detected and manual_px_per_micron is None and box is None and not scale_warnings
            and grid_mode == GridMode.SINGLE_SQUARE_1MM and ruling_um == (250.0,)
            and (max(len(h_lines), len(v_lines)) <= 3 or sub_spacing_work > ZOOMED_SPACING_RATIO * view_dim)
        ):
            read_as = 1000.0 if large_sq_work < 1.5 * sub_spacing_work else 250.0
            scale_warnings.append(GridDetector._ambiguous(read_as, (250.0 if read_as == 1000.0 else 1000.0,)))

        # Determine grid origin & total grid size in original pixels. The line positions are those of the
        # straightened image, so the origin is too; it is moved into the photo's own frame at the end.
        large_sq_orig = 1000.0 * px_per_um_orig
        grid_span_squares = 3.0 if grid_mode == GridMode.FULL_GRID_3MM else 1.0
        grid_w_orig = large_sq_orig * grid_span_squares
        grid_h_orig = large_sq_orig * grid_span_squares

        orig_w = w * inv_scale
        orig_h = h * inv_scale

        if box is not None:
            # Also with a scale entered by hand: the triple lines still show where the square starts
            origin_x, origin_y = box[0] * inv_scale, box[1] * inv_scale
        elif auto_detected and comb_squares:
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

        # 4) Mark the rulings and take them out of flat_luma so they don't cause false positives
        rulings, grid_mask = None, np.zeros((h, w), dtype=bool)
        if traces is not None and px_per_um_orig * scale_factor >= min_px_per_um:
            ruling_frac = min(ruling_um) / 1000.0 if ruling_um else 0.25
            pitch = float(np.clip(min([ruling_frac * large_sq_orig * scale_factor, *spacings]), 12.0, float(max(h, w))))
            rulings, grid_mask = GridDetector._find_rulings(flat_luma, fov_mask, traces, pitch, detected, confirmed)
        inpainted = GridDetector.remove_rulings(flat_luma, rulings if enable_suppression else None)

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
            rulings=rulings,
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
        if (
            cal.grid_mode == GridMode.FULL_GRID_3MM
            and cal.auto_detected
            and not any(w.startswith(SCALE_AMBIGUOUS_WARNING) for w in cal.warnings)
            and sum(c >= CLIP_COVERAGE for c in cal.square_coverages) <= 1
        ):
            cal.warnings.append(
                f"{SCALE_AMBIGUOUS_WARNING}: at most 1 of 9 squares fits in view for 3x3 mm mode; "
                "confirm scale or switch to 1x1 mm mode."
            )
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
    def _trace_rulings(flat_luma: np.ndarray, fov_mask: np.ndarray, trace: RulingTrace) -> RulingTrace:
        """Follow the rulings of one axis through the photo. ``trace`` stays as it is if nothing better fits."""
        axis = trace.axis
        # Lines count by contrast, dark or bright. The clip keeps cells and dirt from dominating.
        contrast = np.clip(np.abs(flat_luma - ndimage.gaussian_filter(flat_luma, 6.0)), 0.0, 0.3).astype(np.float32)
        contrast *= fov_mask
        fov = fov_mask.astype(np.float32)
        seen = np.flatnonzero(fov_mask.any(axis=1 - axis))
        if seen.size < 64:
            return trace
        n = int(np.clip(seen.size // 24, 8, 60))
        edges = np.linspace(seen[0], seen[-1] + 1, n + 1)
        centers = (0.5 * (edges[:-1] + edges[1:]))[:, None]
        across = np.arange(trace.width, dtype=np.float32)[None, :]
        rows_in = (edges[:-1, None] + (edges[1] - edges[0]) * (np.arange(8) + 0.5) / 8.0).ravel()[:, None]

        def strips(sigma: float) -> np.ndarray:
            """Mean contrast of each strip, sampled along the current course of the lines."""
            cols = np.broadcast_to(trace.to_photo(rows_in, across), (rows_in.size, trace.width))
            at = [np.broadcast_to(rows_in, cols.shape), cols]
            values, weight = (
                ndimage.map_coordinates(a if axis == 0 else a.T, at, order=1, mode="constant").reshape(n, 8, -1).sum(axis=1)
                for a in (contrast, fov)
            )
            mean = np.where(weight >= 4.0, values / np.maximum(weight, 1.0), 0.0)
            mean = np.clip(mean - ndimage.gaussian_filter1d(mean, 12.0, axis=1), 0.0, None)
            return ndimage.gaussian_filter1d(mean, sigma, axis=1)

        def sharpness(profiles: np.ndarray) -> float:
            return float(np.sum(profiles.sum(axis=0) ** 2))

        straight = trace.coeffs.copy()
        start = sharpness(strips(1.0))
        if start <= 0.0:
            return trace

        # 1) Tilt and convergence by direct search: the two axes of a photo taken at an angle tilt differently
        t, x = trace.normalize(centers, across)
        profiles = strips(4.0)[:, ::2]
        index = np.broadcast_to(np.arange(n)[:, None], profiles.shape)

        def moved(tilt: float, converge: float) -> float:
            cols = np.broadcast_to(across[:, ::2] + tilt * t + converge * t * x[:, ::2], profiles.shape) * 0.5
            return sharpness(ndimage.map_coordinates(profiles, [index, cols], order=1, mode="constant"))

        reach = 0.05 * trace.half
        options = [(moved(a, b) * (1.0 - 0.02 * (abs(a) + abs(b)) / reach), a, b)
                   for a in np.linspace(-reach, reach, 17) for b in np.linspace(-0.6 * reach, 0.6 * reach, 7)]
        _, tilt, converge = max(options)
        trace.coeffs[0] += tilt
        trace.coeffs[1] += converge

        # 2) Local shifts of small blocks against the common profile, smoothed by the low-order map
        block = max(48, int(0.2 * trace.half))
        starts = np.arange(0, trace.width - block, block // 2)
        window = np.hanning(block)
        for search, sigma, terms in ((12, 2.5, 2), (10, 2.0, 4), (8, 1.5, 5), (6, 1.0, 7), (4, 1.0, 7), (3, 0.7, 7)):
            profiles = strips(sigma)
            common = profiles.mean(axis=0)
            padded = np.pad(profiles, ((0, 0), (search, search)))
            shifts = np.arange(-search, search + 1)
            scores = np.stack([
                np.stack([(padded[:, b + search + d:b + search + d + block] * common[b:b + block] * window).sum(axis=1) for b in starts], axis=1)
                for d in shifts
            ], axis=2)  # strip, block, shift
            peak = scores.argmax(axis=2)
            best = scores.max(axis=2)
            gain = best - np.median(scores, axis=2)
            inner = np.clip(peak, 1, shifts.size - 2)
            grid_rows, grid_cols = np.indices(peak.shape)
            left, mid, right = (scores[grid_rows, grid_cols, inner + d] for d in (-1, 0, 1))
            bend = left - 2.0 * mid + right
            fine = np.where(bend < 0.0, 0.5 * (left - right) / np.where(bend < 0.0, bend, 1.0), 0.0)
            found = shifts[inner] + np.clip(fine, -0.5, 0.5)
            weight = np.where((peak > 0) & (peak < shifts.size - 1), np.clip(gain, 0.0, None), 0.0)
            if not weight.any():
                break
            weight = np.minimum(weight, np.percentile(weight[weight > 0.0], 90)).ravel()
            bt, bx = trace.normalize(centers, starts[None, :] + 0.5 * block)
            columns = np.column_stack([np.broadcast_to(f, found.shape).ravel() for f in trace.basis(bt, bx)[:terms]])
            # The common profile fixes the lines only up to a shift that is the same in every strip
            columns = np.column_stack([columns, np.ones(columns.shape[0]), np.broadcast_to(bx, found.shape).ravel()])
            target = found.ravel()
            robust = np.ones(target.size)
            for _ in range(4):
                w = np.sqrt(weight * robust)
                ridge = 1e-3 * np.sqrt(np.sum(w * w)) * np.eye(columns.shape[1])
                fit = np.linalg.lstsq(np.vstack([columns * w[:, None], ridge]), np.r_[target * w, np.zeros(len(ridge))], rcond=None)[0]
                miss = np.abs(target - columns @ fit)
                robust = 1.0 / np.maximum(1.0, miss / 1.0) ** 2
            trace.coeffs[:terms] += fit[:terms]
        if sharpness(strips(1.0)) < 1.03 * start:
            trace.coeffs = straight
        return trace

    @staticmethod
    def _extend(values: np.ndarray, valid: np.ndarray, axis: int) -> np.ndarray:
        """Replace invalid entries by the last valid one before them along ``axis``, or else the next one after."""
        n = values.shape[axis]
        index = np.arange(n).reshape((-1, 1) if axis == 0 else (1, -1))
        before = np.maximum.accumulate(np.where(valid, index, -1), axis=axis)
        after = np.flip(np.minimum.accumulate(np.flip(np.where(valid, index, n), axis), axis=axis), axis)
        return np.take_along_axis(values, np.where(before >= 0, before, np.where(after < n, after, 0)), axis=axis)

    @staticmethod
    def _axial_level(channel: np.ndarray, fov_mask: np.ndarray, trace: RulingTrace, pitch: float) -> Tuple[np.ndarray, np.ndarray, float]:
        """Brightness of the rulings relative to the background beside them, how much it scatters along the line
        beyond the noise of the background, and the row spacing of both.

        The median over one line pitch along the ruling is its typical level at each distance from its middle:
        dark edges, bright grooves and halos alike. Cells cover too little of that length to change it, and
        where a ruling ends the median drops back to the background.
        """
        reach = 0.5 * float(np.clip(pitch, 48.0, 180.0))
        step = max(1, int(round(reach / 15.0)))
        values = trace.straighten(channel, step)
        seen = trace.straighten(fov_mask.astype(np.float32), step) > 0.99
        # Outside the field of view, repeat the nearest visible pixel along the line
        n = len(values)
        values = GridDetector._extend(values, seen, axis=0)

        half, every = int(round(reach / step)), 4
        padded = np.pad(values, ((half, half + every), (0, 0)), mode="edge")
        level, scatter = [], []
        for i in range(0, n + every - 1, every):
            window = padded[i:i + 2 * half + 1]
            level.append(np.median(window, axis=0))
            scatter.append(np.median(np.abs(window - level[-1]), axis=0) * 1.4826)
        level = np.stack(level)
        # Rulings take up less than half of any stretch one pitch wide. Smooth shading passes through the median
        # unchanged, also at the rim of an eyepiece, where the last visible value is repeated outward.
        visible = seen[np.minimum(np.arange(len(level)) * every, n - 1)]
        coarse = GridDetector._extend(level, visible, axis=1)[:, ::3]
        background = ndimage.median_filter(coarse, size=(1, max(3, int(pitch / 3.0) | 1)), mode="nearest")
        fine, knots = np.arange(level.shape[1]), np.arange(0, level.shape[1], 3)
        background = np.stack([np.interp(fine, knots, row) for row in background])
        ratio = np.where(visible, np.clip(level / np.maximum(background, 0.1), 0.2, 1.8), 1.0).astype(np.float32)
        scatter = np.stack(scatter) / np.maximum(background, 0.1)
        off_line = np.abs(ratio - 1.0) < 0.03
        noise = float(np.median(scatter[off_line])) if off_line.any() else 0.0
        return ratio, np.maximum(scatter - 1.3 * noise, 0.0).astype(np.float32), float(step * every)

    @staticmethod
    def _find_rulings(
        flat_luma: np.ndarray, fov_mask: np.ndarray, traces: Tuple[RulingTrace, RulingTrace], pitch: float,
        lines: Tuple[List[float], List[float]], lattice: Tuple[List[float], List[float]],
    ) -> Tuple[RulingLayer, np.ndarray]:
        """Mark all pixels on rulings. The mask spans whole bands, with the channels inside triple lines.

        Only bands around a detected line or a line of the confirmed ``lattice`` count, or those that cross a good
        part of the view. The rim of an eyepiece also looks like a line where it runs along one of the axes.
        """
        h, w = flat_luma.shape
        rows, cols = np.ogrid[:h, :w]
        bands, cores, across = [], [], []
        padded = np.pad(fov_mask, 1, constant_values=bool(fov_mask.all()))
        interior = (ndimage.distance_transform_edt(padded)[1:-1, 1:-1] > 0.25 * pitch if not fov_mask.all() else fov_mask).astype(np.float32)
        for trace, known, confirmed in zip(traces, lines, lattice):
            ratio, _, step = GridDetector._axial_level(flat_luma, fov_mask, trace, pitch)
            deviation = np.abs(ratio - 1.0)
            line = deviation > 0.03
            core = line & (deviation > 0.07)
            # Shading along the rim of an eyepiece must not count, so lines have to show up away from it
            inner = trace.straighten(interior, step=int(step))[:len(core)] > 0.5
            rows_in = inner.sum(axis=0)
            share = (core[:len(inner)] & inner).sum(axis=0) / np.maximum(rows_in, 1)
            is_ruling = (share >= 0.35) & (rows_in >= 0.2 * len(core))
            nearby = np.zeros(trace.width, dtype=bool)
            for c in known:
                nearby |= np.abs(np.arange(trace.width) - c) <= 0.3 * pitch
            is_ruling |= nearby & (share >= 0.1) & (rows_in >= 3)
            for c in confirmed:
                is_ruling |= np.abs(np.arange(trace.width) - c) <= 0.3 * pitch
            if confirmed:  # the next line on either side can lie so close to the rim that the interior has none of it
                visible = trace.straighten(fov_mask.astype(np.float32), step=int(step))[:len(core)] > 0.5
                share = (core[:len(visible)] & visible).sum(axis=0) / np.maximum(visible.sum(axis=0), 1)
                for c in (min(confirmed) - pitch, max(confirmed) + pitch):
                    is_ruling |= (np.abs(np.arange(trace.width) - c) <= 0.3 * pitch) & (share >= 0.5)
            core &= is_ruling
            # Shading is wider than a triple line, and does not alternate between dark and bright
            wide = np.ones((1, max(5, int(0.25 * pitch))))
            one_way = ndimage.binary_opening(ratio < 0.97, structure=wide) | ndimage.binary_opening(ratio > 1.03, structure=wide)
            core &= ~(one_way & ndimage.binary_opening(line, structure=np.ones((1, max(5, int(0.45 * pitch))))))
            band = ndimage.binary_dilation(core, structure=np.ones((1, 2 * max(2, int(0.06 * pitch)) + 1))) & line
            band = ndimage.binary_closing(np.pad(band, ((0, 0), (40, 40))), structure=np.ones((1, 2 * int(0.05 * pitch) + 1)))[:, 40:-40]
            band = ndimage.binary_dilation(band, structure=np.ones((5, 3)))  # lengthwise, to include the very ends
            u = trace.across_map()
            along = rows if trace.axis == 0 else cols
            at = (
                np.minimum(np.rint(along / step).astype(np.intp), len(ratio) - 1),
                np.clip(np.rint(u), 0, trace.width - 1).astype(np.intp),
            )
            bands.append(band[at] & fov_mask)
            cores.append(core[at] & fov_mask)
            across.append(u)
        def dilate_disk(mask: np.ndarray, radius: int) -> np.ndarray:
            if not mask.any():
                return np.zeros_like(mask, dtype=bool)
            if radius >= 4:
                return ndimage.distance_transform_edt(~mask) <= radius
            return ndimage.binary_dilation(mask, structure=GridDetector._disk(radius))

        crossing = dilate_disk(cores[0] & cores[1], max(1, int(round(0.015 * pitch))))
        around = dilate_disk(crossing, max(2, int(round(0.09 * pitch)))) & (bands[0] | bands[1])
        layer = RulingLayer(
            traces, fov_mask, pitch, across, [np.flatnonzero(b) for b in bands],
            np.flatnonzero(crossing & fov_mask), np.flatnonzero(around & ~crossing), cores[0] | cores[1],
        )
        return layer, bands[0] | bands[1]

    @staticmethod
    def repeated_level(values: np.ndarray, layer: RulingLayer, rows: np.ndarray, cols: np.ndarray) -> np.ndarray:
        """Typical value at the same place of the ruling pattern one to three squares further along each line.

        The pattern repeats from square to square, crossings included, and cells do not. An object on a line is
        therefore only what exceeds this level.
        """
        h, w = values.shape
        near = ndimage.maximum_filter(values, size=3 + 2 * int(0.015 * layer.pitch))
        out = np.zeros(rows.size)
        for trace in layer.traces:
            along, photo = (rows, cols) if trace.axis == 0 else (cols, rows)
            across = trace.to_straight(along.astype(np.float64), photo.astype(np.float64))
            samples = []
            for k in (-3, -2, -1, 1, 2, 3):
                there = along + k * layer.pitch
                beside = trace.to_photo(there, across)
                r, c = (there, beside) if trace.axis == 0 else (beside, there)
                r, c = np.rint(r).astype(int), np.rint(c).astype(int)
                valid = (r >= 0) & (r < h) & (c >= 0) & (c < w)
                r, c = np.clip(r, 0, h - 1), np.clip(c, 0, w - 1)
                samples.append(np.where(valid & layer.fov_mask[r, c], near[r, c], np.nan))
            stack = np.sort(np.stack(samples), axis=0)  # NaN sorts last
            count = np.isfinite(stack).sum(axis=0)
            pick = np.maximum(count - 1, 0)
            low, high = (np.take_along_axis(stack, i[None], axis=0)[0] for i in (pick // 2, (pick + 1) // 2))
            out = np.maximum(out, np.where(count >= 2, 0.5 * (low + high), 0.0))
        return out

    @staticmethod
    def _disk(radius: int) -> np.ndarray:
        yy, xx = np.mgrid[-radius:radius + 1, -radius:radius + 1]
        return xx * xx + yy * yy <= radius * radius

    @staticmethod
    def remove_rulings(channel: np.ndarray, layer: Optional[RulingLayer]) -> np.ndarray:
        """Flat-fielded channel with the rulings divided out, which keeps the cells that lie on them.

        An etched line dims whatever is on it, so at a crossing both lines apply. Molded and metallic lines do
        not multiply there. If dividing by both leaves a pattern at the typical crossing, crossings are filled
        with the background instead. What is left along a line is damped by its usual size along that line, so
        a cell stands out against the residue of its own ruling.
        """
        if layer is None:
            return channel.copy()
        out = channel.copy()
        flat = out.reshape(-1)
        width = channel.shape[1]
        damping = np.zeros(channel.size, dtype=np.float32)
        on_band = np.zeros(channel.shape, dtype=bool)
        for trace, across, pixels in zip(layer.traces, layer.across, layer.levels):
            if not pixels.size:
                continue
            ratio, scatter, step = GridDetector._axial_level(channel, layer.fov_mask, trace, layer.pitch)
            along = pixels // width if trace.axis == 0 else pixels % width
            at = [along.astype(np.float32) / step, across.reshape(-1)[pixels]]
            level = ndimage.map_coordinates(ratio, at, order=1, mode="nearest")
            # The median flips from line to background a little beside the true end of a line. There, whichever
            # of the levels before and after fits the pixel best applies.
            around = np.stack([
                ndimage.map_coordinates(ratio, [at[0] + d, at[1]], order=1, mode="nearest") for d in (-2.0, -1.0, 1.0, 2.0)
            ])
            ends = np.flatnonzero(np.ptp(around, axis=0) > 0.08)
            if ends.size:
                options = np.vstack([level[ends], around[:, ends]])
                misfit = np.abs(flat[pixels[ends]] / options - 1.0)
                level[ends] = options[misfit.argmin(axis=0), np.arange(ends.size)]
            flat[pixels] /= level
            damping[pixels] = np.maximum(damping[pixels], 2.0 * ndimage.map_coordinates(scatter, at, order=1, mode="nearest"))
            on_band.reshape(-1)[pixels] = True
        np.clip(out, 0.0, 2.0, out=out)
        band = np.flatnonzero(on_band)
        if not band.size:
            return out
        beside = (layer.fov_mask & ~on_band).astype(np.float32)
        sigma = max(4.0, 0.09 * layer.pitch)
        background = ndimage.gaussian_filter(channel * beside, sigma) / np.maximum(ndimage.gaussian_filter(beside, sigma), 1e-3)
        background = np.where(background > 0.1, background, 1.0).astype(np.float32).reshape(-1)
        if layer.crossing.size:
            left_over = np.abs(flat[layer.crossing] - background[layer.crossing])
            if np.percentile(left_over, 60) > 0.05:
                flat[layer.crossing] = background[layer.crossing]
                if layer.near_crossing.size:
                    left_over = np.abs(flat[layer.near_crossing] - background[layer.near_crossing])
                    damping[layer.near_crossing] = np.maximum(damping[layer.near_crossing], 1.2 * np.percentile(left_over, 75))
        rest = flat[band] - background[band]
        flat[band] = background[band] + np.sign(rest) * np.maximum(np.abs(rest) - damping[band], 0.0)
        return out

    @staticmethod
    def _lattice_lines(
        flat_luma: np.ndarray, fov_mask: np.ndarray, trace: RulingTrace, pitch: float
    ) -> Optional[Tuple[np.ndarray, np.ndarray, np.ndarray]]:
        """Center, running number and triple flag of every ruling of one axis, or None without a regular lattice."""
        luma = trace.straighten(flat_luma, step=3)
        seen = trace.straighten(fov_mask.astype(np.float32), step=3) > 0.9
        rows = seen.sum(axis=0)
        width = int(pitch) | 1
        background = ndimage.median_filter(np.where(seen, luma, 1.0), size=(1, width))
        profile = (np.minimum(np.abs(luma - background), 0.2) * seen).sum(axis=0) / np.maximum(rows, 1)
        profile = np.clip(profile - ndimage.median_filter(profile, size=width), 0.0, None)
        # Smoothing over a triple line leaves one peak on its middle line
        smooth = ndimage.gaussian_filter1d(profile, 0.08 * pitch)
        peaks = np.flatnonzero(
            (smooth == ndimage.maximum_filter1d(smooth, 2 * int(0.6 * pitch) + 1)) & (rows >= 0.2 * len(seen)) & (smooth > 0.0)
        )
        if peaks.size < 3:
            return None
        peaks = peaks[smooth[peaks] > 0.2 * np.percentile(smooth[peaks], 70)]

        # Longest chain of evenly spaced lines. The step may drift by a few percent, as lenses distort.
        best: List[Tuple[int, int]] = []
        for first in range(len(peaks)):
            chain, step = [(0, int(peaks[first]))], pitch
            for c in peaks[first + 1:]:
                gap = (c - chain[-1][1]) / step
                k = int(round(gap))
                if 1 <= k <= 2 and abs(gap - k) <= 0.14 * k:
                    chain.append((chain[-1][0] + k, int(c)))
                    step = 0.5 * step + 0.5 * (gap * step / k)
            if len(chain) > len(best):
                best = chain
        if len(best) < 3:
            return None
        number, centers = (np.array(v) for v in zip(*best))
        distance = np.abs(np.arange(profile.size)[None, :] - centers[:, None]) / pitch
        beside = (distance > TRIPLE_SIDE[0]) & (distance < TRIPLE_SIDE[1])
        center = distance < 0.045
        ratio = (profile * beside).sum(axis=1) / beside.sum(axis=1) / np.maximum((profile * center).sum(axis=1) / center.sum(axis=1), 1e-6)
        return centers.astype(np.float64), number, ratio > 0.62

    @staticmethod
    def _border_positions(
        lattice: Tuple[np.ndarray, np.ndarray, np.ndarray], chamber_type: ChamberType
    ) -> Optional[np.ndarray]:
        """Straightened positions of all 1 mm borders of one axis, including one beyond either end of the view."""
        centers, number, triple = lattice
        marked = number[triple]
        if not marked.size or triple.mean() > 0.6:
            return None
        per_mm = 4
        if chamber_type == ChamberType.NEUBAUER_IMPROVED:
            # 250 um lines in the corner squares, 200 um in the central one
            gaps = np.diff(marked)
            if not np.isin(gaps, (4, 5)).any():
                return None
            per_mm = 5 if (gaps == 5).sum() > (gaps == 4).sum() else 4
        votes = np.bincount(marked % per_mm, minlength=per_mm)
        phase = int(votes.argmax())
        if votes[phase] < 0.6 * marked.size:
            return None
        linear = np.polyfit(number, centers, 1)
        curve = np.polyfit(number, centers, 2) if number.size >= 5 else linear
        n_min, n_max = int(number[0]), int(number[-1])
        borders = []
        # Never extrapolate a degree-2 polynomial outside observed line indices (barrel distortion explodes);
        # allow linear extrapolation by at most 1 sub-square step outside observed lines.
        for n in range(n_min - 1, n_max + 2):
            if n % per_mm == phase:
                hit = np.flatnonzero(number == n)
                if hit.size:
                    borders.append(float(centers[hit[0]]))
                elif n_min <= n <= n_max:
                    borders.append(float(np.polyval(curve, n)))
                else:
                    borders.append(float(np.polyval(linear, n)))
        return np.array(borders) if borders else None

    @staticmethod
    def _photo_point(traces: Tuple[RulingTrace, RulingTrace], u: np.ndarray, v: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """Where the vertical line ``u`` and the horizontal line ``v`` cross in the photo."""
        x, y = u, v
        for _ in range(6):
            x, y = traces[0].to_photo(y, u), traces[1].to_photo(x, v)
        return x, y

    @staticmethod
    def _box_between_triples(
        lattices: List[Tuple[np.ndarray, np.ndarray, np.ndarray]],
        traces: Tuple[RulingTrace, RulingTrace],
        fov_mask: np.ndarray,
        grid_mode: GridMode,
        chamber_type: ChamberType,
    ) -> Optional[Tuple[float, float, float, float]]:
        """The counting box between triple lines: x and y of its corner in the straightened image, 1 mm in
        working px, and its tilt. The best visible box wins, then the most central one."""
        borders = [GridDetector._border_positions(lattice, chamber_type) for lattice in lattices]
        squares = 3 if grid_mode == GridMode.FULL_GRID_3MM else 1
        if any(b is None or len(b) <= squares for b in borders):
            return None
        h, w = fov_mask.shape
        ys, xs = np.nonzero(fov_mask)
        middle = (xs.mean(), ys.mean())
        f = (np.arange(30) + 0.5) / 30.0
        best = None
        for i in range(len(borders[0]) - squares):
            for j in range(len(borders[1]) - squares):
                u0, u1, v0, v1 = borders[0][i], borders[0][i + squares], borders[1][j], borders[1][j + squares]
                x, y = GridDetector._photo_point(traces, *np.meshgrid(u0 + f * (u1 - u0), v0 + f * (v1 - v0)))
                c, r = np.rint(x).astype(int), np.rint(y).astype(int)
                inside = (c >= 0) & (c < w) & (r >= 0) & (r < h)
                visible = float(np.mean(inside & fov_mask[np.clip(r, 0, h - 1), np.clip(c, 0, w - 1)]))
                key = (round(min(visible, 0.98) * 25.0), -float(np.hypot(x.mean() - middle[0], y.mean() - middle[1])))
                if best is None or key > best[0]:
                    best = (key, (u0, u1, v0, v1))
        x, y = GridDetector._photo_point(traces, best[1][0:2] * np.ones((2, 2)), np.array(best[1][2:4])[:, None] * np.ones((2, 2)))
        # Mean side lengths and direction of the four-cornered outline
        across = np.array([(x[:, 1] - x[:, 0]).mean(), (y[:, 1] - y[:, 0]).mean()])
        down = np.array([(x[1] - x[0]).mean(), (y[1] - y[0]).mean()])
        side = 0.5 * float(np.hypot(*across) + np.hypot(*down))
        if side < 8.0 or abs(np.hypot(*across) / np.hypot(*down) - 1.0) > 0.12:
            return None
        tilt = float(np.rad2deg(0.5 * (np.arctan2(-across[1], across[0]) + np.arctan2(down[0], down[1]))))
        tilt = round(tilt, 2) if abs(tilt) >= 0.35 else 0.0
        # Into the image straightened by the tilt, where the calibration is worked out
        cx, cy = 0.5 * (w - 1), 0.5 * (h - 1)
        dx, dy = rotate_offset(float(x.mean()) - cx, float(y.mean()) - cy, -tilt)
        return cx + dx - 0.5 * side, cy + dy - 0.5 * side, side / squares, tilt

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
    def _estimate_spacing(lines: List[float], dim: int, smallest: Optional[float] = None) -> Optional[float]:
        """Estimate dominant regular spacing between detected grid lines."""
        if len(lines) < 2:
            return None
        diffs = np.diff(sorted(lines)).astype(np.float64)
        # Filter out tiny triple-line micro-gaps (< 3% of dim) and huge gaps (> 95% of dim)
        valid = diffs[(diffs >= (dim * 0.035 if smallest is None else smallest)) & (diffs <= dim * 0.92)]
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

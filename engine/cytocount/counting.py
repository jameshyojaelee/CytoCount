"""Hemocytometer counting math, top/left inclusion rules, Poisson uncertainty, and seeding calculator."""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from scipy.special import chdtrc, gammaincinv, stdtrit

from .models import (
    CLIP_COVERAGE,
    INVERTED_CELL_WARNING,
    LARGE_AREA_WARNING,
    RULING_ARTIFACT_WARNING,
    SCALE_AMBIGUOUS_WARNING,
    SCALE_ESTIMATED_WARNING,
    SMALL_CELL_WARNING,
    WARNING_CODES,
    ChamberType,
    CountSummary,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
    SeedingPlan,
    SquareCount,
    rotate_offset,
)

# Exact two-sided 95% standard normal quantile: Phi^-1(0.975)
Z_95 = 1.959963984540054

# Exact two-sided 95% Poisson upper limit for zero counted cells: -ln(0.025) = 0.5 * chi2.ppf(0.975, 2)
ZERO_COUNT_UPPER_95 = -math.log(0.025)

# Crowding and dynamic-range thresholds
PACKING_CROWDED_THRESHOLD = 0.15
PACKING_SATURATED_THRESHOLD = 0.25
UNEXPLAINED_CAUTION_PCT = 5.0
UNEXPLAINED_SATURATED_PCT = 10.0
OCCUPIED_CROWDED_PCT = 45.0
OCCUPIED_SATURATED_PCT = math.inf  # occupied area alone never saturates; only packing, unexplained or large blobs do
LARGE_BLOB_SATURATED_FOV = 0.05    # fraction of the view; the detector folds it into the unexplained percentage
DISPERSION_ALPHA = 0.01


class CountingEngine:
    """Exact hemocytometer mathematics for every chamber in ``CHAMBER_SPECS``."""

    @staticmethod
    def map_to_square(
        x_px: float,
        y_px: float,
        calibration: GridCalibration,
    ) -> Optional[int]:
        """Map a cell centroid to its large square index with top/left inclusion, bottom/right exclusion.

        - In SINGLE_SQUARE_1MM mode: returns 0 if inside [origin, origin + 1000um) on both axes, else None.
        - In FULL_GRID_3MM mode: returns 0..8 (row-major 3x3) if inside [origin, origin + 3000um), else None.
        - In CENTER_5X5_SUBSQUARES mode: returns 0..24 (row-major 5x5) if inside [origin, origin + 1000um), else None.
        - In FREE_FOV mode: returns 0 (all cells in FOV count toward calibrated area).
        - On a partial grid: returns the row-major index of the sub-square, else None.

        On a tilted grid the cell is first turned back by ``-rotation_deg`` about the center of the grid.
        """
        if calibration.grid_mode == GridMode.FREE_FOV:
            return 0

        def straighten(origin_x: float, origin_y: float, width: float, height: float) -> Tuple[float, float]:
            """Cell position relative to the grid's top-left corner, along the grid's own axes."""
            if calibration.rotation_deg == 0.0:
                return x_px - origin_x, y_px - origin_y
            half_w, half_h = 0.5 * width, 0.5 * height
            dx, dy = rotate_offset(x_px - origin_x - half_w, y_px - origin_y - half_h, -calibration.rotation_deg)
            return dx + half_w, dy + half_h

        if calibration.is_partial_grid:
            step_x, step_y = calibration.sub_square_step_x, calibration.sub_square_step_y
            u_px, v_px = straighten(
                calibration.sub_square_origin_x, calibration.sub_square_origin_y,
                calibration.sub_grid_cols * step_x, calibration.sub_grid_rows * step_y,
            )
            col = math.floor(round(u_px / step_x, 9))
            row = math.floor(round(v_px / step_y, 9))
            inside = 0 <= col < calibration.sub_grid_cols and 0 <= row < calibration.sub_grid_rows
            return row * calibration.sub_grid_cols + col if inside else None

        ppm = max(calibration.px_per_micron, 1e-6)
        n_squares = calibration.grid_mode.squares_per_side
        square_um = calibration.grid_mode.square_um
        span_um = square_um * n_squares
        u_px, v_px = straighten(calibration.origin_x, calibration.origin_y, span_um * ppm, span_um * ppm)
        # Rounding to 1e-6 um keeps float noise from moving a cell across an exact border
        u_um = round(u_px / ppm, 6)
        v_um = round(v_px / ppm, 6)

        # Standard hemocytometer border rule: include top (v == 0) & left (u == 0),
        # exclude bottom (v >= span) & right (u >= span)
        if u_um < 0.0 or v_um < 0.0 or u_um >= span_um or v_um >= span_um:
            return None

        col = min(n_squares - 1, int(u_um // square_um))
        row = min(n_squares - 1, int(v_um // square_um))
        return row * n_squares + col

    @staticmethod
    def _select_squares(requested: Optional[List[int]], calibration: GridCalibration, clipped: Set[int]) -> List[int]:
        """Squares to count. Clipped squares are skipped unless the user picked them in a 3x3 or 5x5 grid."""
        mode = calibration.grid_mode
        if calibration.is_partial_grid:
            n_cells = calibration.sub_grid_rows * calibration.sub_grid_cols
            intact = [i for i in range(n_cells) if i not in clipped]
            # A list equal to a mode's default was filled in automatically, not chosen
            chosen = sorted(set(requested or []))
            if any(chosen == m.default_selected_squares for m in GridMode):
                return intact
            return [i for i in chosen if 0 <= i < n_cells and i not in clipped] or intact
        if mode.squares_per_side == 1:
            return [0]

        selected = mode.resolve_selected_squares(requested)
        default = mode.default_selected_squares
        if selected != default or not clipped.intersection(default):
            return selected
        n = mode.squares_per_side
        corners = {0, n - 1, n * (n - 1), n * n - 1}
        if len(corners - clipped) >= 2:
            return [i for i in default if i not in clipped]
        # Too few corners left: count every intact square, or keep the default if there is none
        return [i for i in range(n * n) if i not in clipped] or default

    @staticmethod
    def garwood_poisson_ci95(n: int) -> Tuple[float, float]:
        """Exact two-sided 95% Garwood Poisson confidence interval on expected count.

        Uses the exact chi-square / inverse-gamma identity:
        - N == 0: low = 0.0, high = 0.5 * chi2.ppf(0.975, 2) = -ln(0.025) ~= 3.688879
        - N > 0:  low = 0.5 * chi2.ppf(0.025, 2*N), high = 0.5 * chi2.ppf(0.975, 2*N + 2)
        """
        if n < 0:
            raise ValueError(f"Count must be non-negative, got {n!r}")
        if n == 0:
            return 0.0, ZERO_COUNT_UPPER_95
        low = float(gammaincinv(float(n), 0.025))
        high = float(gammaincinv(float(n + 1), 0.975))
        return low, high

    @staticmethod
    def wilson_viability_ci95(
        live: int, total: int, z: float = Z_95
    ) -> Tuple[Optional[float], Optional[float]]:
        """Exact Wilson Score 95% confidence interval for viability percentage in [0, 100]."""
        if total <= 0:
            return None, None
        p = min(max(live / total, 0.0), 1.0)
        z2 = z * z
        denom = 1.0 + z2 / total
        center = (p + z2 / (2.0 * total)) / denom
        margin = (z / denom) * math.sqrt((p * (1.0 - p)) / total + z2 / (4.0 * total * total))
        low = max(0.0, (center - margin) * 100.0)
        high = min(100.0, (center + margin) * 100.0)
        return round(low, 2), round(high, 2)

    @staticmethod
    def poisson_dispersion_p_value(
        counts: Sequence[int], weights: Optional[Sequence[float]] = None
    ) -> Optional[float]:
        """Upper-tail chi-square Poisson dispersion test p-value across >= 4 squares with mean >= 5."""
        k = len(counts)
        if k < 4:
            return None
        total = sum(counts)
        if total / k < 5.0:
            return None
        w = list(weights) if weights is not None else [1.0] * k
        if len(w) != k or any(wi <= 0 or not math.isfinite(wi) for wi in w):
            return None
        w_sum = sum(w)
        expected = [total * (wi / w_sum) for wi in w]
        if any(e <= 0 for e in expected):
            return None
        chi2_stat = sum(((c - e) ** 2) / e for c, e in zip(counts, expected))
        p_val = float(chdtrc(k - 1, chi2_stat))
        return p_val if math.isfinite(p_val) else None

    @staticmethod
    def robust_inliers(
        values: List[float],
        threshold: float = 2.5,
        per_count: Optional[List[float]] = None,
        min_n: int = 4,
    ) -> List[bool]:
        """Modified Z-score (MAD) outlier mask for >= ``min_n`` observations.

        The spread is never taken as smaller than Poisson counting noise at the median, so [50, 51, 52, 56]
        has no outlier and [50, 50, 50, 500] has one. ``per_count`` is what one counted cell adds to each
        value (default 1); pass it if the values are not plain counts.
        """
        n = len(values)
        if n < min_n:
            return [True] * n
        med = CountingEngine._median(values)
        mad_sigma = 1.4826 * CountingEngine._median([abs(v - med) for v in values])
        # A count N worth k each has variance N * k^2 = median * k; at least one cell's worth of noise
        floors = [math.sqrt(k * max(med, k)) for k in (per_count or [1.0] * n)]
        return [abs(v - med) <= threshold * max(mad_sigma, floor) for v, floor in zip(values, floors)]

    @staticmethod
    def summarize(
        cells: List[DetectedCell],
        calibration: GridCalibration,
        params: DetectionParams,
        image_size: Tuple[int, int],
        viability_available: Optional[bool] = None,
        unexplained_pct: Optional[float] = None,
        occupied_pct: Optional[float] = None,
    ) -> CountSummary:
        """Compute full count statistics, updating each cell's square_index and is_included.

        ``viability_available=None`` infers it from the cells' own color, for recounts without the image.
        """
        mode = calibration.grid_mode
        partial = calibration.is_partial_grid
        n_cols = calibration.sub_grid_cols if partial else mode.squares_per_side
        total_squares = n_cols * (calibration.sub_grid_rows if partial else mode.squares_per_side)
        square_area = calibration.sub_square_area_mm2 if partial else mode.square_area_mm2
        coverages = calibration.square_coverages
        if len(coverages) != total_squares:
            coverages = [1.0] * total_squares
        clipped = {i for i, c in enumerate(coverages) if c < CLIP_COVERAGE}
        # Every square counts only for its visible part (floored so slivers stay sane)
        weight = [min(max(c, 0.05), 1.0) for c in coverages]
        if viability_available is None:
            viability_available = not CountingEngine._cells_are_colorless(cells)
        image_has_color = bool(viability_available)
        effective_viability_available = image_has_color and bool(params.viability_applicable)

        selected_set = set(CountingEngine._select_squares(params.selected_squares, calibration, clipped))

        live_by_sq: Dict[int, int] = {i: 0 for i in range(total_squares)}
        dead_by_sq: Dict[int, int] = {i: 0 for i in range(total_squares)}

        total_live = 0
        total_dead = 0
        included_disk_area_um2 = 0.0
        for cell in cells:
            if cell.is_live:
                total_live += 1
            else:
                total_dead += 1
            sq = CountingEngine.map_to_square(cell.x, cell.y, calibration)
            cell.square_index = sq
            cell.is_included = sq is not None and sq in selected_set
            if cell.is_included:
                r_um = max(float(cell.diameter_um), 0.0) * 0.5
                included_disk_area_um2 += math.pi * r_um * r_um
            if sq is not None:
                if cell.is_live:
                    live_by_sq[sq] += 1
                else:
                    dead_by_sq[sq] += 1

        # Important bugfix over v1: include zero-count selected squares in the mean!
        selected_indices = sorted(selected_set)
        selected_raw_counts = [live_by_sq[i] + dead_by_sq[i] for i in selected_indices]
        selected_weights = [weight[i] for i in selected_indices]
        selected_totals = [cnt / w for cnt, w in zip(selected_raw_counts, selected_weights)]
        # Partial-grid squares hold too few cells for the MAD test, which would often fire by chance
        inlier_mask = [True] * len(selected_indices) if partial else CountingEngine.robust_inliers(
            selected_totals, threshold=2.8, per_count=[1.0 / w for w in selected_weights]
        )
        outlier_set = {idx for idx, ok in zip(selected_indices, inlier_mask) if not ok}
        dispersion_p = CountingEngine.poisson_dispersion_p_value(selected_raw_counts, selected_weights)

        per_square: List[SquareCount] = []
        for idx in range(total_squares):
            row, col = divmod(idx, n_cols)
            l_cnt = live_by_sq[idx]
            d_cnt = dead_by_sq[idx]
            per_square.append(
                SquareCount(
                    index=idx,
                    row=row,
                    col=col,
                    live=l_cnt,
                    dead=d_cnt,
                    total=l_cnt + d_cnt,
                    selected=idx in selected_set,
                    is_outlier=idx in outlier_set,
                    is_clipped=idx in clipped,
                    fov_coverage=coverages[idx],
                )
            )

        # Outliers are flagged and still counted, in every mode: dropping them hides uneven loading and biases the
        # mean. Counts, viability, CV and CI below therefore all describe the same selected squares.
        included_live = sum(live_by_sq[i] for i in selected_indices)
        included_dead = sum(dead_by_sq[i] for i in selected_indices)
        included_total = included_live + included_dead

        # mean_per_sq is per counted square; mean_per_mm2 is per 1x1 mm large square
        if calibration.grid_mode == GridMode.FREE_FOV:
            ppm = max(calibration.px_per_micron, 1e-6)
            area_mm2 = (image_size[0] / (ppm * 1000.0)) * (image_size[1] / (ppm * 1000.0))
            # Dark eyepiece corners hold no visible cells, so they must not add area
            counted_area = max(area_mm2 * max(calibration.fov_area_fraction, 0.1), 1e-4)
            mean_per_sq = included_total / counted_area
            mean_per_mm2 = mean_per_sq
            squares_counted = 1
        else:
            visible_squares = sum(selected_weights)
            mean_per_sq = included_total / visible_squares
            mean_per_mm2 = mean_per_sq / square_area
            squares_counted = len(selected_indices)
            counted_area = visible_squares * square_area
            if partial:
                mean_per_sq = mean_per_mm2  # sub-squares are too small to judge density by; report per 1x1 mm

        # Concentration (cells/mL) = cells per mm^2 / (depth in mm / 1000 mm^3 per mL) * dilution_factor
        depth_mm = params.effective_depth_mm
        per_mm2_to_ml = (1000.0 / depth_mm) * params.dilution_factor
        per_ml_per_cell = per_mm2_to_ml / max(counted_area, 1e-12)
        conc = mean_per_mm2 * per_mm2_to_ml
        if not (math.isfinite(per_mm2_to_ml) and math.isfinite(per_ml_per_cell) and math.isfinite(conc)):
            raise ValueError("Computed concentration is not finite; check dilution_factor, depth, and scale")

        # Viability (%) and exact Wilson Score 95% CI of counted cells only
        viability = (100.0 * included_live / included_total) if included_total > 0 else 0.0
        if effective_viability_available and included_total > 0:
            viab_ci_low, viab_ci_high = CountingEngine.wilson_viability_ci95(included_live, included_total)
        else:
            viab_ci_low, viab_ci_high = None, None

        # Exact Garwood Poisson 95% confidence interval and Poisson counting CV%
        cv_pct = (100.0 / math.sqrt(included_total)) if included_total > 0 else 0.0
        count_ci_low, count_ci_high = CountingEngine.garwood_poisson_ci95(included_total)
        ci_low = count_ci_low * per_ml_per_cell
        ci_high = count_ci_high * per_ml_per_cell
        if not (math.isfinite(ci_low) and math.isfinite(ci_high)):
            raise ValueError("Computed confidence interval is not finite; check dilution_factor, depth, and scale")

        # Geometric cell packing fraction over the counted area (1 mm^2 = 1e6 um^2)
        packing_fraction = included_disk_area_um2 / (max(counted_area, 1e-12) * 1e6)

        clean_unexplained = (
            round(float(unexplained_pct), 2)
            if unexplained_pct is not None and math.isfinite(unexplained_pct)
            else None
        )
        clean_occupied = (
            round(float(occupied_pct), 2)
            if occupied_pct is not None and math.isfinite(occupied_pct)
            else None
        )

        # Dynamic-range status ladder (crowding/saturation takes precedence even when N == 0)
        is_unexplained_saturated = clean_unexplained is not None and clean_unexplained >= UNEXPLAINED_SATURATED_PCT
        is_occupied_saturated = clean_occupied is not None and clean_occupied >= OCCUPIED_SATURATED_PCT
        is_packing_saturated = packing_fraction >= PACKING_SATURATED_THRESHOLD
        is_unexplained_crowded = clean_unexplained is not None and clean_unexplained >= UNEXPLAINED_CAUTION_PCT
        is_occupied_crowded = clean_occupied is not None and clean_occupied >= OCCUPIED_CROWDED_PCT
        is_packing_crowded = packing_fraction >= PACKING_CROWDED_THRESHOLD

        if is_packing_saturated or is_unexplained_saturated or is_occupied_saturated:
            range_status = "saturated"
            reasons: List[str] = []
            if is_packing_saturated:
                reasons.append(f"cell packing {packing_fraction * 100:.1f}% >= {PACKING_SATURATED_THRESHOLD * 100:.0f}%")
            if is_unexplained_saturated and clean_unexplained is not None:
                reasons.append(f"unexplained foreground {clean_unexplained:.1f}% >= {UNEXPLAINED_SATURATED_PCT:.0f}%")
            if is_occupied_saturated and clean_occupied is not None:
                reasons.append(f"occupied area {clean_occupied:.1f}% >= {OCCUPIED_SATURATED_PCT:.0f}%")
            range_reason = "Overcrowded / saturated (" + "; ".join(reasons) + "); dilute sample before recounting."
        elif is_packing_crowded or is_unexplained_crowded or is_occupied_crowded:
            range_status = "crowded"
            reasons = []
            if is_packing_crowded:
                reasons.append(f"cell packing {packing_fraction * 100:.1f}% >= {PACKING_CROWDED_THRESHOLD * 100:.0f}%")
            if is_unexplained_crowded and clean_unexplained is not None:
                reasons.append(f"unexplained foreground {clean_unexplained:.1f}% >= {UNEXPLAINED_CAUTION_PCT:.0f}%")
            if is_occupied_crowded and clean_occupied is not None:
                reasons.append(f"occupied area {clean_occupied:.1f}% >= {OCCUPIED_CROWDED_PCT:.0f}%")
            range_reason = "Crowded sample (" + "; ".join(reasons) + "); consider higher dilution."
        elif included_total == 0:
            range_status = "none"
            range_reason = "No cells counted in selected area."
        elif included_total < 30:
            range_status = "low_severe"
            range_reason = (
                f"Low cell count ({included_total} cells; Poisson CV {cv_pct:.1f}%). "
                "Count more squares or use lower dilution."
            )
        elif included_total < 100:
            range_status = "low_caution"
            range_reason = (
                f"Moderate-low count ({included_total} cells; Poisson CV {cv_pct:.1f}%). "
                "Counting >= 100 cells keeps Poisson CV <= 10%."
            )
        else:
            range_status = "optimal"
            range_reason = ""

        # Density guidance & canonical warning codes
        warnings: List[str] = []
        warning_codes: List[str] = []

        def add_code(code: str) -> None:
            if code not in warning_codes:
                warning_codes.append(code)

        if mode != GridMode.FREE_FOV and not calibration.auto_detected and params.manual_px_per_micron is None:
            warnings.append(SCALE_ESTIMATED_WARNING)
            add_code(WARNING_CODES.SCALE_ESTIMATED)
        for w in calibration.warnings:
            if w not in warnings:
                warnings.append(w)
            if w == SCALE_ESTIMATED_WARNING:
                add_code(WARNING_CODES.SCALE_ESTIMATED)
            elif w.startswith(SCALE_AMBIGUOUS_WARNING):
                add_code(WARNING_CODES.SCALE_AMBIGUOUS)
            elif w.startswith(RULING_ARTIFACT_WARNING):
                add_code(WARNING_CODES.RULING_ARTIFACTS)
            elif w.startswith(LARGE_AREA_WARNING):
                add_code(WARNING_CODES.LARGE_AREA_IGNORED)
            elif w.startswith(SMALL_CELL_WARNING):
                add_code(WARNING_CODES.SMALL_CELL_RES)
            elif w.startswith(INVERTED_CELL_WARNING):
                add_code(WARNING_CODES.INVERTED_PHASE)

        # 5x5 mode is for small, dense cells: a standard 1:200 red cell count gives about 100 per 0.2 mm square
        low, high, ideal = (5, 150, "10-120") if (mode == GridMode.CENTER_5X5_SUBSQUARES and not partial) else (20, 200, "25-150")
        if range_status == "saturated":
            density_status = "high"
        elif mean_per_sq == 0:
            density_status = "low"
        elif mean_per_sq < low:
            density_status = "low"
            warnings.append(f"Low cell density ({mean_per_sq:.1f} cells/square; ideal {ideal}). Consider lower dilution or counting more squares.")
        elif mean_per_sq > high:
            density_status = "high"
            warnings.append(f"High cell density ({mean_per_sq:.1f} cells/square; ideal {ideal}). Consider higher dilution to reduce clumping.")
        else:
            density_status = "optimal"

        if range_status == "saturated":
            add_code(WARNING_CODES.CROWDING_SATURATED)
        elif range_status == "crowded":
            add_code(WARNING_CODES.CROWDING_CAUTION)
        if is_packing_crowded:
            add_code(WARNING_CODES.PACKING_HIGH)
        if range_status != "saturated" and ((0 < included_total < 30) or (included_total > 0 and density_status == "low")):
            add_code(WARNING_CODES.LOW_COUNT)

        if outlier_set:
            warnings.append(f"Uneven distribution: square(s) {sorted(outlier_set)} flagged as MAD outlier(s) but still counted; resuspend gently before loading.")
            add_code(WARNING_CODES.UNEVEN_SQUARES)
        elif dispersion_p is not None and dispersion_p < DISPERSION_ALPHA:
            warnings.append(
                f"Uneven distribution across squares (Poisson dispersion p={dispersion_p:.4g} < {DISPERSION_ALPHA}); "
                "resuspend gently before loading."
            )
            add_code(WARNING_CODES.UNEVEN_SQUARES)

        if (partial or mode == GridMode.CENTER_5X5_SUBSQUARES) and abs(calibration.rotation_deg) >= 1.0:
            warnings.append(
                f"Grid is tilted {calibration.rotation_deg:.1f}°; the small squares were tilted to match. "
                "Straighten the photo if cells near the lines look misplaced."
            )
        if partial:
            size_mm = [s / (calibration.px_per_micron * 1000.0) for s in (calibration.sub_square_step_x, calibration.sub_square_step_y)]
            size = " x ".join(dict.fromkeys(f"{s:.2g}" for s in size_mm))
            warnings.append(
                f"Partial grid: counted {squares_counted} complete {size} mm sub-squares ({counted_area:.2f} mm²); clipped edges excluded."
            )
            add_code(WARNING_CODES.PARTIAL_GRID)
        elif clipped.intersection(selected_indices):
            warnings.append(
                f"Clipped grid: square(s) {sorted(clipped.intersection(selected_indices))} are cut off by the image or eyepiece edge; "
                f"only the visible area ({counted_area:.2f} mm² in total) was used. Retake the photo with whole squares in view."
            )
            add_code(WARNING_CODES.CLIPPED_GRID)
        elif clipped.intersection(mode.resolve_selected_squares(params.selected_squares)):
            warnings.append(
                f"Clipped grid: square(s) {sorted(clipped)} are cut off by the image or eyepiece edge and were excluded; "
                f"counted {squares_counted} intact square(s) {selected_indices} ({counted_area:.2f} mm²)."
            )
            add_code(WARNING_CODES.CLIPPED_GRID)
        if not image_has_color:
            warnings.append("Viability unavailable: the image has no color, so Trypan Blue staining cannot be seen.")
            add_code(WARNING_CODES.VIABILITY_UNAVAILABLE)
        elif not params.viability_applicable:
            add_code(WARNING_CODES.VIABILITY_UNAVAILABLE)

        return CountSummary(
            live_count=total_live,
            dead_count=total_dead,
            total_count=total_live + total_dead,
            included_live=included_live,
            included_dead=included_dead,
            included_total=included_total,
            viability_percent=round(viability, 2),
            mean_per_large_square=round(mean_per_sq, 2),
            concentration_per_ml=round(conc, 1),
            poisson_cv_percent=round(cv_pct, 2),
            concentration_ci95_low=round(ci_low, 1),
            concentration_ci95_high=round(ci_high, 1),
            squares_counted=squares_counted,
            dilution_factor=params.dilution_factor,
            chamber_type=params.chamber_type.value,
            grid_mode=calibration.grid_mode.value,
            per_square=per_square,
            density_status=density_status,
            warnings=warnings,
            chamber_depth_mm=depth_mm,
            viability_available=effective_viability_available,
            counted_area_mm2=round(counted_area, 6),
            is_partial_grid=partial,
            clipped_squares=len(clipped),
            warning_codes=warning_codes,
            range_status=range_status,
            range_reason=range_reason,
            packing_fraction=round(packing_fraction, 6),
            unexplained_pct=clean_unexplained,
            occupied_pct=clean_occupied,
            viability_ci95_low=viab_ci_low,
            viability_ci95_high=viab_ci_high,
            dispersion_p_value=round(dispersion_p, 6) if dispersion_p is not None else None,
        )

    @staticmethod
    def _cells_are_colorless(cells: List[DetectedCell]) -> bool:
        """True if every detected cell was measured (value > 0) and none has any color."""
        measured = [c for c in cells if not c.is_manual]
        return bool(measured) and all(c.value > 0 and c.saturation < 0.005 for c in measured)

    @staticmethod
    def seeding_plan(
        concentration_per_ml: float,
        target_cells_per_well: float,
        num_wells: int = 6,
        volume_per_well_ml: float = 2.0,
        overage_percent: float = 10.0,
        use_live_only: bool = True,
        viability_percent: float = 100.0,
    ) -> SeedingPlan:
        """Compute exact cell suspension and fresh media volumes for plating/passaging."""
        if (
            not math.isfinite(concentration_per_ml)
            or not math.isfinite(target_cells_per_well)
            or not math.isfinite(volume_per_well_ml)
            or not math.isfinite(overage_percent)
            or target_cells_per_well < 0
            or volume_per_well_ml <= 0
            or num_wells < 1
        ):
            return SeedingPlan(
                target_cells_per_well=target_cells_per_well if math.isfinite(target_cells_per_well) else 0.0,
                num_wells=max(1, num_wells),
                volume_per_well_ml=volume_per_well_ml if math.isfinite(volume_per_well_ml) else 0.0,
                overage_percent=overage_percent if math.isfinite(overage_percent) else 0.0,
                total_cells_needed=0.0,
                total_final_volume_ml=0.0,
                cell_suspension_ml=0.0,
                fresh_media_ml=0.0,
                feasible=False,
                guidance="Invalid seeding parameters (non-finite, negative target, or non-positive well volume).",
            )
        has_viab = viability_percent is not None and math.isfinite(viability_percent)
        clamped_viab = min(100.0, max(0.0, float(viability_percent))) if has_viab else 100.0
        eff_conc = concentration_per_ml * (clamped_viab / 100.0 if (use_live_only and has_viab) else 1.0)
        overage_mult = 1.0 + max(0.0, overage_percent) / 100.0
        total_cells = target_cells_per_well * max(1, num_wells) * overage_mult
        total_vol = volume_per_well_ml * max(1, num_wells) * overage_mult

        if not math.isfinite(eff_conc) or eff_conc <= 0:
            return SeedingPlan(
                target_cells_per_well=target_cells_per_well,
                num_wells=num_wells,
                volume_per_well_ml=volume_per_well_ml,
                overage_percent=overage_percent,
                total_cells_needed=round(total_cells, 1),
                total_final_volume_ml=round(total_vol, 3),
                cell_suspension_ml=0.0,
                fresh_media_ml=round(total_vol, 3),
                feasible=False,
                guidance="Measured viable concentration is 0 cells/mL; unable to compute transfer volume.",
            )

        cell_vol = total_cells / eff_conc
        media_vol = total_vol - cell_vol
        feasible = cell_vol <= total_vol

        if not feasible:
            guidance = (
                f"Required cell suspension ({cell_vol:.2f} mL) exceeds total target volume ({total_vol:.2f} mL). "
                f"Centrifuge and resuspend pellet in <= {total_vol:.2f} mL fresh media."
            )
            media_vol = 0.0
        elif cell_vol < 0.01:
            guidance = (
                f"Transfer volume is very small ({cell_vol * 1000:.1f} µL). "
                f"Perform a 1:10 intermediate dilution first for pipetting accuracy."
            )
        else:
            guidance = (
                f"Mix {cell_vol:.3f} mL cell suspension + {media_vol:.3f} mL fresh media "
                f"(includes {overage_percent:.0f}% overage), then dispense {volume_per_well_ml:.2f} mL per well."
            )

        return SeedingPlan(
            target_cells_per_well=target_cells_per_well,
            num_wells=num_wells,
            volume_per_well_ml=volume_per_well_ml,
            overage_percent=overage_percent,
            total_cells_needed=round(total_cells, 1),
            total_final_volume_ml=round(total_vol, 3),
            cell_suspension_ml=round(cell_vol, 4),
            fresh_media_ml=round(media_vol, 4),
            feasible=feasible,
            guidance=guidance,
        )

    @staticmethod
    def _median(xs: List[float]) -> float:
        s = sorted(xs)
        n = len(s)
        if n == 0:
            return 0.0
        if n % 2 == 1:
            return s[n // 2]
        return 0.5 * (s[n // 2 - 1] + s[n // 2])


def pool_replicate_summaries(summaries: Sequence[CountSummary], sample_name: str = "Pooled") -> Dict[str, Any]:
    """Pool separate photos of one sample into a single result.

    The concentration is weighted by counted volume (``counted_area_mm2 * chamber_depth_mm``), falling back
    to equal weight when any photo has missing or non-positive volume. MAD outliers (starting at ``n >= 3``
    photos) are flagged, never dropped; the mean without them is reported alongside. ``cv_percent`` is the
    between-photo CV. The 95% CI is the wider of Student's t on the between-photo SD and Poisson counting
    error, so photos that disagree widen it and photos that agree by luck do not beat counting noise.
    """
    if not summaries:
        raise ValueError("pool_replicate_summaries needs at least one CountSummary")
    n = len(summaries)
    concs = [s.concentration_per_ml for s in summaries]
    if not all(math.isfinite(c) and c >= 0 for c in concs):
        raise ValueError("All replicate concentrations must be finite and non-negative")

    volumes: List[Optional[float]] = []
    for s in summaries:
        area = s.counted_area_mm2
        depth = s.chamber_depth_mm
        if (
            area is not None
            and depth is not None
            and math.isfinite(area)
            and math.isfinite(depth)
            and area > 0
            and depth > 0
        ):
            volumes.append(area * depth)
        else:
            volumes.append(None)
    volumes_known = all(v is not None and v > 0 for v in volumes)
    if volumes_known:
        total_vol = sum(v for v in volumes if v is not None)
        weights = [(v or 0.0) / total_vol for v in volumes]
    else:
        weights = [1.0 / n] * n

    # Concentration that one counted cell stands for, in each photo
    per_cell: List[float] = []
    for c, s, vol in zip(concs, summaries, volumes):
        if s.included_total > 0 and c > 0:
            k = c / s.included_total
        elif vol is not None and vol > 0 and math.isfinite(s.dilution_factor) and s.dilution_factor > 0:
            k = s.dilution_factor * 1000.0 / vol
        else:
            k = 0.0
        if not math.isfinite(k) or k < 0:
            raise ValueError("Replicate volume calibration is not finite")
        per_cell.append(k)

    inliers = CountingEngine.robust_inliers(concs, threshold=2.8, per_count=per_cell, min_n=3)
    mean = sum(c * w for c, w in zip(concs, weights))
    plain_mean = sum(concs) / n
    sd = math.sqrt(sum((c - plain_mean) ** 2 for c in concs) / (n - 1)) if n > 1 else None
    cv = 100.0 * sd / mean if sd is not None and mean > 0 else None

    # Each photo's c = count * k, so Var(c) = c * k and Var(sum(w_i * c_i)) = sum(w_i^2 * c_i * k_i).
    var_poisson = sum((w * w) * c * k for w, c, k in zip(weights, concs, per_cell))
    half_width = 1.96 * math.sqrt(max(var_poisson, 0.0))
    if sd is not None:
        eff_se = sd * math.sqrt(sum(w * w for w in weights))
        half_width = max(half_width, float(stdtrit(n - 1, 0.975)) * eff_se)
    if mean > 0:
        ci_low, ci_high = max(0.0, mean - half_width), mean + half_width
    elif all(k > 0 for k in per_cell):
        # No cells in any photo: the photos add up to one larger empty volume
        ci_low, ci_high = 0.0, ZERO_COUNT_UPPER_95 / sum(1.0 / k for k in per_cell)
    else:
        ci_low, ci_high = 0.0, 0.0
    if not (math.isfinite(ci_low) and math.isfinite(ci_high)):
        raise ValueError("Pooled confidence interval is not finite")

    stained = [s for s in summaries if s.viability_available]
    live = sum(s.included_live for s in stained)
    dead = sum(s.included_dead for s in stained)
    kept_pairs = [(c, w) for c, w, ok in zip(concs, weights, inliers) if ok]
    kept_w_sum = sum(w for _, w in kept_pairs)
    mean_without_outliers = (
        sum(c * w for c, w in kept_pairs) / kept_w_sum if kept_w_sum > 0 else mean
    )
    outliers = [i for i, ok in enumerate(inliers) if not ok]

    warnings: List[str] = []
    if outliers:
        warnings.append(f"Photo(s) {[i + 1 for i in outliers]} flagged as MAD outlier(s); check them before using the pooled mean.")
    if n > 1 and not volumes_known:
        warnings.append("Counted volume is unknown for some photos, so all photos have equal weight.")
    if stained and len(stained) < n:
        warnings.append(f"Viability uses only the {len(stained)} of {n} photos that have color.")

    def shared(values: List[Any], name: str) -> Any:
        if len(set(values)) == 1:
            return values[0]
        warnings.append(f"Photos differ in {name}.")
        return "mixed"

    return {
        "sample_name": sample_name,
        "photo_count": n,
        "weighting": "volume" if volumes_known else "equal",
        "chamber_type": shared([s.chamber_type for s in summaries], "chamber type"),
        "grid_mode": shared([s.grid_mode for s in summaries], "grid mode"),
        "dilution_factor": shared([s.dilution_factor for s in summaries], "dilution factor"),
        "live": sum(s.included_live for s in summaries),
        "dead": sum(s.included_dead for s in summaries),
        "total": sum(s.included_total for s in summaries),
        "viability_available": bool(stained),
        "viability_percent": round(100.0 * live / (live + dead), 2) if live + dead else None,
        "concentration_per_ml": round(mean, 1),
        "sd_per_ml": round(sd, 1) if sd is not None else None,
        "cv_percent": round(cv, 2) if cv is not None else None,
        "ci95_low": round(ci_low, 1),
        "ci95_high": round(ci_high, 1),
        "concentration_per_ml_without_outliers": round(mean_without_outliers, 1),
        "outlier_photos": outliers,
        "per_photo": [
            {
                "index": i,
                "live": s.included_live,
                "dead": s.included_dead,
                "total": s.included_total,
                "viability_percent": s.viability_percent if s.viability_available else None,
                "concentration_per_ml": s.concentration_per_ml,
                "is_outlier": not ok,
            }
            for i, (s, ok) in enumerate(zip(summaries, inliers))
        ],
        "warnings": warnings,
    }

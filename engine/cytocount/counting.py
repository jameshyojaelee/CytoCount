"""Hemocytometer counting math, top/left inclusion rules, Poisson uncertainty, and seeding calculator."""

from __future__ import annotations

import math
from typing import Dict, List, Optional, Tuple

from .models import (
    ChamberType,
    CountSummary,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
    SeedingPlan,
    SquareCount,
)


class CountingEngine:
    """Exact Neubauer Improved / Bürker / Fuchs-Rosenthal hemocytometer mathematics."""

    @staticmethod
    def map_to_square(
        x_px: float,
        y_px: float,
        calibration: GridCalibration,
    ) -> Optional[int]:
        """Map a cell centroid to its large square index with top/left inclusion, bottom/right exclusion.

        - In SINGLE_SQUARE_1MM mode: returns 0 if inside [origin, origin + 1000um) on both axes, else None.
        - In FULL_GRID_3MM mode: returns 0..8 (row-major 3x3) if inside [origin, origin + 3000um), else None.
        - In FREE_FOV mode: returns 0 (all cells in FOV count toward calibrated area).
        """
        if calibration.grid_mode == GridMode.FREE_FOV:
            return 0

        ppm = max(calibration.px_per_micron, 1e-6)
        u_um = (x_px - calibration.origin_x) / ppm
        v_um = (y_px - calibration.origin_y) / ppm

        n_squares = 3 if calibration.grid_mode == GridMode.FULL_GRID_3MM else 1
        span_um = 1000.0 * n_squares

        # Standard hemocytometer border rule: include top (v == 0) & left (u == 0),
        # exclude bottom (v >= span) & right (u >= span)
        if u_um < 0.0 or v_um < 0.0 or u_um >= span_um or v_um >= span_um:
            return None

        col = min(n_squares - 1, int(u_um // 1000.0))
        row = min(n_squares - 1, int(v_um // 1000.0))
        return row * n_squares + col

    @staticmethod
    def robust_inliers(values: List[float], threshold: float = 2.5) -> List[bool]:
        """Modified Z-score (MAD) outlier mask for >= 4 squares."""
        n = len(values)
        if n == 0:
            return []
        if n < 4:
            return [True] * n
        med = CountingEngine._median(values)
        devs = [abs(v - med) for v in values]
        mad = CountingEngine._median(devs)
        if mad <= 1e-9:
            return [True] * n
        return [abs(0.6745 * (v - med) / mad) <= threshold for v in values]

    @staticmethod
    def summarize(
        cells: List[DetectedCell],
        calibration: GridCalibration,
        params: DetectionParams,
        image_size: Tuple[int, int],
    ) -> CountSummary:
        """Compute full count statistics, updating each cell's square_index and is_included."""
        n_grid = 3 if calibration.grid_mode == GridMode.FULL_GRID_3MM else 1
        total_squares = n_grid * n_grid

        if calibration.grid_mode == GridMode.FULL_GRID_3MM:
            selected_set = set(s for s in params.selected_squares if 0 <= s < 9)
            if not selected_set:
                selected_set = {0, 2, 6, 8}
        else:
            selected_set = {0}

        live_by_sq: Dict[int, int] = {i: 0 for i in range(total_squares)}
        dead_by_sq: Dict[int, int] = {i: 0 for i in range(total_squares)}

        total_live = 0
        total_dead = 0
        for cell in cells:
            if cell.is_live:
                total_live += 1
            else:
                total_dead += 1
            sq = CountingEngine.map_to_square(cell.x, cell.y, calibration)
            cell.square_index = sq
            cell.is_included = sq is not None and sq in selected_set
            if sq is not None:
                if cell.is_live:
                    live_by_sq[sq] += 1
                else:
                    dead_by_sq[sq] += 1

        # Important bugfix over v1: include zero-count selected squares in the mean!
        selected_indices = sorted(selected_set)
        selected_totals = [float(live_by_sq[i] + dead_by_sq[i]) for i in selected_indices]
        inlier_mask = CountingEngine.robust_inliers(selected_totals, threshold=2.8)
        outlier_set = {idx for idx, ok in zip(selected_indices, inlier_mask) if not ok}

        per_square: List[SquareCount] = []
        for idx in range(total_squares):
            row, col = divmod(idx, n_grid)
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
                )
            )

        included_live = sum(live_by_sq[i] for i in selected_indices)
        included_dead = sum(dead_by_sq[i] for i in selected_indices)
        included_total = included_live + included_dead

        # Compute effective area in mm^2
        if calibration.grid_mode == GridMode.FREE_FOV:
            ppm = max(calibration.px_per_micron, 1e-6)
            area_mm2 = (image_size[0] / (ppm * 1000.0)) * (image_size[1] / (ppm * 1000.0))
            equiv_large_squares = max(area_mm2, 1e-4)
            mean_per_sq = included_total / equiv_large_squares
            squares_counted = 1
        else:
            # Use all selected squares (with outlier warning if any) — or exclude single extreme outlier if >=4 squares
            inlier_counts = [live_by_sq[i] + dead_by_sq[i] for i in selected_indices if i not in outlier_set]
            used_counts = inlier_counts if len(inlier_counts) >= 2 else [live_by_sq[i] + dead_by_sq[i] for i in selected_indices]
            mean_per_sq = sum(used_counts) / max(len(used_counts), 1)
            squares_counted = len(used_counts)

        # Concentration (cells/mL) = mean_per_large_square * chamber_factor * dilution_factor
        factor = params.chamber_type.volume_factor_per_ml
        conc = mean_per_sq * factor * params.dilution_factor

        # Viability (%) based on included cells (fallback to total detected if none inside grid)
        v_live = included_live if included_total > 0 else total_live
        v_dead = included_dead if included_total > 0 else total_dead
        v_tot = v_live + v_dead
        viability = (100.0 * v_live / v_tot) if v_tot > 0 else 0.0

        # Poisson counting uncertainty (CV% = 100 / sqrt(N_counted)) and 95% confidence interval
        n_eff = max(included_total, 0)
        if n_eff > 0:
            cv_pct = 100.0 / math.sqrt(n_eff)
            se_conc = conc / math.sqrt(n_eff)
            ci_low = max(0.0, conc - 1.96 * se_conc)
            ci_high = conc + 1.96 * se_conc
        else:
            cv_pct = 0.0
            ci_low = 0.0
            ci_high = 0.0

        # Density guidance
        warnings: List[str] = []
        if mean_per_sq == 0:
            density_status = "low"
        elif mean_per_sq < 20:
            density_status = "low"
            warnings.append(f"Low cell density ({mean_per_sq:.1f} cells/square; ideal 25–150). Consider lower dilution or counting more squares.")
        elif mean_per_sq > 200:
            density_status = "high"
            warnings.append(f"High cell density ({mean_per_sq:.1f} cells/square; ideal 25–150). Consider higher dilution to reduce clumping.")
        else:
            density_status = "optimal"

        if outlier_set:
            warnings.append(f"Uneven distribution: square(s) {sorted(outlier_set)} flagged as MAD outlier(s); resuspend gently before loading.")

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
        )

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
        eff_conc = concentration_per_ml * (viability_percent / 100.0 if use_live_only else 1.0)
        overage_mult = 1.0 + max(0.0, overage_percent) / 100.0
        total_cells = target_cells_per_well * max(1, num_wells) * overage_mult
        total_vol = volume_per_well_ml * max(1, num_wells) * overage_mult

        if eff_conc <= 0:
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

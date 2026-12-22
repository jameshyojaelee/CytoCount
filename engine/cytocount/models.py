"""Core typed domain models for CytoCount."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Tuple


class ChamberType(str, Enum):
    NEUBAUER_IMPROVED = "neubauer_improved"  # 1x1 mm large square, 0.1 mm depth -> 1e4 factor
    BURKER = "burker"                        # 1x1 mm large square, 0.1 mm depth -> 1e4 factor
    FUCHS_ROSENTHAL = "fuchs_rosenthal"      # 1x1 mm large square, 0.2 mm depth -> 5e3 factor

    @property
    def depth_mm(self) -> float:
        if self == ChamberType.FUCHS_ROSENTHAL:
            return 0.2
        return 0.1

    @property
    def large_square_mm(self) -> float:
        return 1.0

    @property
    def volume_factor_per_ml(self) -> float:
        """Multiplier converting average cells per 1x1 mm large square to cells/mL."""
        # volume (mL) = (1 mm * 1 mm * depth_mm) / 1000 mm^3/mL
        vol_ml = (self.large_square_mm * self.large_square_mm * self.depth_mm) / 1000.0
        return 1.0 / vol_ml


class GridMode(str, Enum):
    SINGLE_SQUARE_1MM = "single_square_1mm"  # Typical 10x eyepiece FOV: one 1x1 mm square
    FULL_GRID_3MM = "full_grid_3mm"          # 4x / wide FOV: 3x3 large squares (9 mm^2)
    FREE_FOV = "free_fov"                    # Arbitrary calibrated FOV area


@dataclass
class DetectionParams:
    """User-tunable, physically meaningful parameters for hemocytometer cell detection."""

    # Cell size constraints (microns)
    min_cell_diameter_um: float = 6.0
    max_cell_diameter_um: float = 34.0

    # Detection sensitivity & morphology
    sensitivity: float = 0.55            # 0.1 (conservative) .. 0.95 (sensitive)
    min_circularity: float = 0.42
    min_solidity: float = 0.68
    max_aspect_ratio: float = 2.1
    split_clumps: bool = True
    nms_iou_threshold: float = 0.38

    # Trypan Blue dead-cell viability thresholds
    blue_hue_min: float = 188.0          # degrees
    blue_hue_max: float = 268.0          # degrees
    min_blue_saturation: float = 0.12
    blue_lab_b_threshold: float = -4.5   # CIE LAB b* < threshold indicates blue stain
    blue_excess_threshold: float = 0.035 # Flat-fielded (B - R) excess

    # Grid & calibration
    grid_mode: GridMode = GridMode.SINGLE_SQUARE_1MM
    chamber_type: ChamberType = ChamberType.NEUBAUER_IMPROVED
    dilution_factor: float = 2.0         # Standard 1:1 Trypan Blue mix = 2x dilution
    enable_grid_suppression: bool = True
    auto_deskew: bool = True
    manual_px_per_micron: Optional[float] = None
    selected_squares: List[int] = field(default_factory=lambda: [0, 2, 6, 8])

    # Processing resolution cap (long side px)
    max_processing_dim: int = 1280

    # Quality control thresholds
    min_focus_score: float = 25.0
    max_glare_ratio: float = 0.12

    def to_dict(self) -> Dict[str, Any]:
        d = asdict(self)
        d["grid_mode"] = self.grid_mode.value
        d["chamber_type"] = self.chamber_type.value
        return d

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "DetectionParams":
        valid = {}
        for k, v in data.items():
            if k == "grid_mode" and isinstance(v, str):
                valid[k] = GridMode(v)
            elif k == "chamber_type" and isinstance(v, str):
                valid[k] = ChamberType(v)
            elif hasattr(cls, k):
                valid[k] = v
        return cls(**valid)


@dataclass
class DetectedCell:
    """Single detected cell in original image pixel coordinates."""

    id: int
    x: float
    y: float
    radius_px: float
    diameter_um: float
    area_px: float
    circularity: float
    solidity: float
    is_live: bool
    confidence: float
    # Diagnostic color & signal features
    hue: float = 0.0
    saturation: float = 0.0
    value: float = 0.0
    lab_l: float = 50.0
    lab_a: float = 0.0
    lab_b: float = 0.0
    core_contrast: float = 0.0
    was_clump_split: bool = False
    square_index: Optional[int] = None
    is_included: bool = True
    is_manual: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class GridCalibration:
    """Estimated or manually specified hemocytometer grid geometry."""

    px_per_micron: float
    grid_mode: GridMode
    origin_x: float
    origin_y: float
    grid_width_px: float
    grid_height_px: float
    rotation_deg: float = 0.0
    auto_detected: bool = False
    confidence: float = 0.0
    h_line_positions: List[float] = field(default_factory=list)
    v_line_positions: List[float] = field(default_factory=list)
    sub_spacing_px: Optional[float] = None
    large_square_px: float = 0.0

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class QualityMetrics:
    """Image and sample quality control diagnostics."""

    focus_score: float
    glare_ratio: float
    illumination_uniformity: float  # 0..1, 1 = perfectly uniform
    eyepiece_vignette_detected: bool
    fov_coverage_ratio: float
    warnings: List[str] = field(default_factory=list)
    qc_status: str = "pass"         # "pass", "warn", "fail"

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class SquareCount:
    index: int
    row: int
    col: int
    live: int
    dead: int
    total: int
    selected: bool
    is_outlier: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class CountSummary:
    """Computed hemocytometer concentration, viability, and uncertainty."""

    live_count: int
    dead_count: int
    total_count: int
    included_live: int
    included_dead: int
    included_total: int
    viability_percent: float
    mean_per_large_square: float
    concentration_per_ml: float
    poisson_cv_percent: float
    concentration_ci95_low: float
    concentration_ci95_high: float
    squares_counted: int
    dilution_factor: float
    chamber_type: str
    grid_mode: str
    per_square: List[SquareCount] = field(default_factory=list)
    density_status: str = "optimal"  # "low", "optimal", "high"
    warnings: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        d = asdict(self)
        return d


@dataclass
class SeedingPlan:
    """Calculated pipetting volumes for cell seeding / passaging."""

    target_cells_per_well: float
    num_wells: int
    volume_per_well_ml: float
    overage_percent: float
    total_cells_needed: float
    total_final_volume_ml: float
    cell_suspension_ml: float
    fresh_media_ml: float
    feasible: bool
    guidance: str

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class AnalysisResult:
    """Full end-to-end pipeline output."""

    image_width: int
    image_height: int
    cells: List[DetectedCell]
    calibration: GridCalibration
    quality: QualityMetrics
    summary: CountSummary
    params: DetectionParams
    timings_ms: Dict[str, float] = field(default_factory=dict)
    debug_layers: Dict[str, Any] = field(default_factory=dict)

    def to_api_dict(self) -> Dict[str, Any]:
        return {
            "image_width": self.image_width,
            "image_height": self.image_height,
            "cells": [c.to_dict() for c in self.cells],
            "calibration": self.calibration.to_dict(),
            "quality": self.quality.to_dict(),
            "summary": self.summary.to_dict(),
            "params": self.params.to_dict(),
            "timings_ms": self.timings_ms,
        }

"""Core typed domain models for CytoCount."""

from __future__ import annotations

import math
from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Tuple

# A counting square with less than this fraction inside the image and field of view is clipped
CLIP_COVERAGE = 0.92

# Smallest accepted manual scale (px/um); anything lower is a unit mistake
MIN_PX_PER_MICRON = 1e-4

# Scale warnings. ``QualityMetrics`` lowers ``qc_status`` when it sees one of them.
SCALE_ESTIMATED_WARNING = "Grid lines not detected; scale is estimated - confirm scale or switch to Free FOV"
SCALE_AMBIGUOUS_WARNING = "Ruling spacing is ambiguous"  # followed by the details
# Doubts about the detections themselves; these lower ``qc_status`` too
RULING_ARTIFACT_WARNING = "Many counted objects lie on the ruling lines"
LARGE_AREA_WARNING = "Ignored dark areas far larger than a cell"
SMALL_CELL_WARNING = (
    "Cells are very small at this magnification (<6.5 px); live/dead viability may underestimate live cells "
    "- use 10x for viability."
)
INVERTED_CELL_WARNING = (
    "Many cells are dark with a bright halo, as in phase contrast or out of focus; "
    "refocus microscope until live cells have bright centers."
)


class _WarningCodeMap(Dict[str, str]):
    """Canonical warning code registry supporting membership, dict lookup, and attribute access."""

    def __getattr__(self, name: str) -> str:
        try:
            return self[name]
        except KeyError as exc:
            raise AttributeError(name) from exc


WARNING_CODES: _WarningCodeMap = _WarningCodeMap({
    "SCALE_ESTIMATED": "SCALE_ESTIMATED",
    "SCALE_AMBIGUOUS": "SCALE_AMBIGUOUS",
    "FOCUS_FAIL": "FOCUS_FAIL",
    "FOCUS_SOFT": "FOCUS_SOFT",
    "CROWDING_SATURATED": "CROWDING_SATURATED",
    "CROWDING_CAUTION": "CROWDING_CAUTION",
    "PACKING_HIGH": "PACKING_HIGH",
    "CLIPPED_GRID": "CLIPPED_GRID",
    "PARTIAL_GRID": "PARTIAL_GRID",
    "UNEVEN_SQUARES": "UNEVEN_SQUARES",
    "LOW_COUNT": "LOW_COUNT",
    "RULING_ARTIFACTS": "RULING_ARTIFACTS",
    "LARGE_AREA_IGNORED": "LARGE_AREA_IGNORED",
    "SMALL_CELL_RES": "SMALL_CELL_RES",
    "INVERTED_PHASE": "INVERTED_PHASE",
    "VIABILITY_UNAVAILABLE": "VIABILITY_UNAVAILABLE",
    "GLARE_HIGH": "GLARE_HIGH",
    "UNEVEN_LIGHTING": "UNEVEN_LIGHTING",
})

VALID_STAIN_SEMANTICS = ("trypan_live_dead", "stained_is_target")


def rotate_offset(dx: float, dy: float, degrees: float) -> Tuple[float, float]:
    """Turn an offset from the straightened image into the photo. Use ``-degrees`` for the way back.

    Same direction as ``scipy.ndimage.rotate``: positive angles turn counter-clockwise on screen (y down).
    """
    angle = math.radians(degrees)
    c, s = math.cos(angle), math.sin(angle)
    return dx * c + dy * s, dy * c - dx * s


class ChamberType(str, Enum):
    """Supported counting chambers. Depths, labels and rulings live in ``CHAMBER_SPECS``."""

    NEUBAUER_IMPROVED = "neubauer_improved"
    BURKER = "burker"
    FUCHS_ROSENTHAL = "fuchs_rosenthal"
    BURKER_TURK = "burker_turk"
    MALASSEZ = "malassez"
    MAKLER = "makler"
    KOVA = "kova"
    COUNTESS_3 = "countess_3"

    @property
    def spec(self) -> "ChamberSpec":
        return CHAMBER_SPECS[self]

    @property
    def label(self) -> str:
        return self.spec.label

    @property
    def depth_mm(self) -> float:
        return self.spec.depth_mm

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
    CENTER_5X5_SUBSQUARES = "center_5x5_1mm"  # Central 1x1 mm square split into 25 squares of 0.2x0.2 mm

    @property
    def squares_per_side(self) -> int:
        return {GridMode.FULL_GRID_3MM: 3, GridMode.CENTER_5X5_SUBSQUARES: 5}.get(self, 1)

    @property
    def square_um(self) -> float:
        """Side length of one counted square."""
        return 200.0 if self == GridMode.CENTER_5X5_SUBSQUARES else 1000.0

    @property
    def square_area_mm2(self) -> float:
        return (self.square_um / 1000.0) ** 2

    @property
    def default_selected_squares(self) -> List[int]:
        """Four corners, plus the center square in 5x5 mode (row-major indices)."""
        return [0, 4, 12, 20, 24] if self == GridMode.CENTER_5X5_SUBSQUARES else [0, 2, 6, 8]

    def resolve_selected_squares(self, requested: Optional[List[int]]) -> List[int]:
        """Valid requested squares, or this mode's default if none are valid.

        A list equal to another mode's default is a leftover from switching modes, not a choice.
        The web and Swift engines apply the same rule.
        """
        default = self.default_selected_squares
        chosen = sorted(set(requested or []))
        if chosen != default and any(chosen == m.default_selected_squares for m in GridMode):
            return default
        return [s for s in chosen if 0 <= s < self.squares_per_side ** 2] or default


@dataclass(frozen=True)
class ChamberSpec:
    """Physical description of a counting chamber."""

    label: str
    depth_mm: float
    # Finest regular ruling (um) used for auto-calibration; two values if the axes differ
    ruling_um: Tuple[float, ...] = (250.0,)
    # Set for slides with no ruling, where the whole calibrated field is counted
    default_px_per_micron: Optional[float] = None
    # (width, height) of the native capture that default_px_per_micron belongs to
    default_image_size: Optional[Tuple[int, int]] = None
    # Each ruling is a pair of lines this far apart (um); ``ruling_um`` is then the pitch between pair centers
    double_line_um: Optional[float] = None

    def default_scale_for(self, width: float, height: float) -> Optional[float]:
        """``default_px_per_micron`` for an image that may have been resized from the native capture.

        Only an image with the native aspect ratio is taken as resized. Any other shape is a crop, which
        keeps the native scale.
        """
        if self.default_px_per_micron is None or self.default_image_size is None:
            return self.default_px_per_micron
        native_long, native_short = max(self.default_image_size), min(self.default_image_size)
        long_side, short_side = max(width, height), min(width, height)
        if short_side <= 0 or abs((long_side / short_side) / (native_long / native_short) - 1.0) > 0.01:
            return self.default_px_per_micron
        ratio = long_side / native_long
        return self.default_px_per_micron * (1.0 if abs(ratio - 1.0) < 0.002 else ratio)


CHAMBER_SPECS: Dict[ChamberType, ChamberSpec] = {
    ChamberType.NEUBAUER_IMPROVED: ChamberSpec("Neubauer Improved", 0.1),
    ChamberType.BURKER: ChamberSpec("Bürker", 0.1, double_line_um=50.0),
    ChamberType.FUCHS_ROSENTHAL: ChamberSpec("Fuchs-Rosenthal", 0.2),
    ChamberType.BURKER_TURK: ChamberSpec("Bürker-Türk", 0.1, double_line_um=50.0),
    ChamberType.MALASSEZ: ChamberSpec("Malassez", 0.2, ruling_um=(200.0, 250.0)),
    ChamberType.MAKLER: ChamberSpec("Makler", 0.01, ruling_um=(100.0,)),
    ChamberType.KOVA: ChamberSpec("KOVA Glasstic", 0.1, ruling_um=(1000.0 / 3.0,)),
    # 2592 x 1944 px capture = 2.26 x 1.69 mm = 3.823 mm^2 = 0.3823 uL
    ChamberType.COUNTESS_3: ChamberSpec(
        "Countess 3 slide", 0.1, default_px_per_micron=1.1481, default_image_size=(2592, 1944)
    ),
}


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
    # None = the grid mode's standard squares (resolved in __post_init__)
    selected_squares: Optional[List[int]] = None
    # Measured or non-standard chamber depth; when positive it replaces the chamber's own depth
    custom_depth_mm: Optional[float] = None

    # Processing resolution cap (long side px)
    max_processing_dim: int = 1280

    # Quality control thresholds
    min_focus_score: float = 25.0
    max_glare_ratio: float = 0.12

    # Sample-type semantics
    cell_profile: str = "cell_line"
    expected_diameter_um: float = 14.0
    stain_semantics: str = "trypan_live_dead"  # "trypan_live_dead" | "stained_is_target"
    viability_applicable: bool = True
    enable_bokeh_filter: bool = False  # Optional on-device ML refiner (bokeh-mlp-v1)

    def __post_init__(self) -> None:
        self._validate()
        if self.stain_semantics == "stained_is_target":
            self.viability_applicable = False
        spec = self.chamber_type.spec
        if spec.default_px_per_micron is not None:
            # No ruling on the slide: count the whole field and never look for grid lines
            self.grid_mode = GridMode.FREE_FOV
            self.enable_grid_suppression = False
            self.auto_deskew = False
            if self.manual_px_per_micron is None:
                self.manual_px_per_micron = spec.default_px_per_micron
        if self.selected_squares is None:
            self.selected_squares = list(self.grid_mode.default_selected_squares)

    def _validate(self) -> None:
        """Reject values that would silently give a meaningless concentration."""

        def number(name: str) -> float:
            try:
                value = float(getattr(self, name))
            except (TypeError, ValueError):
                value = math.nan
            if not math.isfinite(value):
                raise ValueError(f"{name} must be a finite number, got {getattr(self, name)!r}")
            return value

        if not 1e-4 <= number("dilution_factor") <= 1e9:
            raise ValueError(f"dilution_factor must be between 1e-4 and 1e9, got {self.dilution_factor!r}")
        if number("min_cell_diameter_um") <= 0:
            raise ValueError(f"min_cell_diameter_um must be greater than 0, got {self.min_cell_diameter_um!r}")
        if number("max_cell_diameter_um") <= number("min_cell_diameter_um"):
            raise ValueError(
                f"max_cell_diameter_um ({self.max_cell_diameter_um!r}) must be greater than "
                f"min_cell_diameter_um ({self.min_cell_diameter_um!r})"
            )
        if not 0.0 <= number("sensitivity") <= 1.0:
            raise ValueError(f"sensitivity must be between 0 and 1, got {self.sensitivity!r}")
        if self.manual_px_per_micron is not None and number("manual_px_per_micron") < MIN_PX_PER_MICRON:
            raise ValueError(
                f"manual_px_per_micron must be at least {MIN_PX_PER_MICRON}, got {self.manual_px_per_micron!r}"
            )
        if self.custom_depth_mm is not None:
            depth = number("custom_depth_mm")
            if depth > 0 and not 1e-4 <= depth <= 100.0:
                raise ValueError(f"custom_depth_mm must be between 1e-4 and 100, got {self.custom_depth_mm!r}")
        if number("max_processing_dim") < 64:
            raise ValueError(f"max_processing_dim must be at least 64, got {self.max_processing_dim!r}")
        if number("expected_diameter_um") <= 0:
            raise ValueError(f"expected_diameter_um must be greater than 0, got {self.expected_diameter_um!r}")
        if not isinstance(self.cell_profile, str) or not self.cell_profile.strip():
            raise ValueError(f"cell_profile must be a non-empty string, got {self.cell_profile!r}")
        if self.stain_semantics not in VALID_STAIN_SEMANTICS:
            raise ValueError(
                f"stain_semantics must be one of {VALID_STAIN_SEMANTICS}, got {self.stain_semantics!r}"
            )

    @property
    def effective_depth_mm(self) -> float:
        if self.custom_depth_mm is not None and self.custom_depth_mm > 0:
            return float(self.custom_depth_mm)
        return self.chamber_type.depth_mm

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
            elif k in cls.__dataclass_fields__:
                valid[k] = v
        return cls(**valid)


@dataclass
class DetectedCell:
    """Single detected cell in original image pixel coordinates."""

    id: int
    x: float
    y: float
    radius_px: float                     # bright core (live) or stained body (dead)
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
    # Live cells: radius where the dark rim recovers to background (0 = not measured)
    outer_radius_px: float = 0.0

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class GridCalibration:
    """Estimated or manually specified hemocytometer grid geometry.

    With a nonzero ``rotation_deg`` the counted box is tilted about its own center: ``origin_x`` and
    ``origin_y`` are its top-left corner before that rotation. The partial-grid lattice works the same way.
    ``h_line_positions`` and ``v_line_positions`` are measured in the straightened image.
    """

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
    # Partial grid: the 1x1 mm square does not fit in view, so its smaller ruled squares are counted instead.
    # They form a row-major lattice over the whole image; the origin is the top-left corner of cell (0, 0).
    is_partial_grid: bool = False
    sub_grid_rows: int = 0
    sub_grid_cols: int = 0
    sub_square_area_mm2: float = 0.0
    sub_square_origin_x: float = 0.0
    sub_square_origin_y: float = 0.0
    sub_square_step_x: float = 0.0
    sub_square_step_y: float = 0.0
    fov_area_fraction: float = 1.0   # fraction of the image inside the eyepiece field of view
    # Visible fraction of each counting square (row-major); empty = not measured, treated as fully visible
    square_coverages: List[float] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)  # doubts about the scale, repeated in the count summary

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

    def __post_init__(self) -> None:
        # Every concentration rests on the scale, so a doubtful scale never passes. Nor do counts that may be
        # mostly pieces of the ruling, or that leave out part of the view. A status is only lowered.
        if SCALE_ESTIMATED_WARNING in self.warnings or any(
            w.startswith(SCALE_AMBIGUOUS_WARNING) and "read as 1 mm" in w for w in self.warnings
        ):
            self.qc_status = "fail"
        elif self.qc_status == "pass" and any(
            w.startswith((
                SCALE_AMBIGUOUS_WARNING,
                RULING_ARTIFACT_WARNING,
                LARGE_AREA_WARNING,
                SMALL_CELL_WARNING,
                INVERTED_CELL_WARNING,
            ))
            for w in self.warnings
        ):
            self.qc_status = "warn"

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
    is_clipped: bool = False
    fov_coverage: float = 1.0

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
    mean_per_large_square: float     # mean per 0.2 x 0.2 mm square in 5x5 mode, else per 1 x 1 mm (partial grids too)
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
    chamber_depth_mm: float = 0.1
    viability_available: bool = True  # False for grayscale images: Trypan Blue cannot be seen
    counted_area_mm2: float = 1.0     # area behind concentration_per_ml
    is_partial_grid: bool = False
    clipped_squares: int = 0
    warning_codes: List[str] = field(default_factory=list)
    range_status: str = "optimal"     # "none", "low_severe", "low_caution", "optimal", "crowded", "saturated"
    range_reason: str = ""
    packing_fraction: float = 0.0
    unexplained_pct: Optional[float] = None
    occupied_pct: Optional[float] = None
    viability_ci95_low: Optional[float] = None
    viability_ci95_high: Optional[float] = None
    dispersion_p_value: Optional[float] = None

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

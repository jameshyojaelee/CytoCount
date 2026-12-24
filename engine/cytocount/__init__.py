"""CytoCount 2.7: On-device hemocytometer cell counting & viability engine."""

__version__ = "2.7.0"

from .counting import CountingEngine, pool_replicate_summaries
from .detector import CellDetector
from .export import export_bulk_summary_csv
from .fl_compensation import (
    ControlCalibration,
    ControlChannelCalibration,
    SpilloverMatrix,
    apply_spillover_compensation,
    build_spillover_matrix,
    calibrate_from_control,
    estimate_spillover_from_single_stain,
    restore_raw_intensities,
)
from .fluorescence import (
    CHANNEL_PRESETS,
    ChannelMeasurement,
    ChannelSummary,
    CoexpressionClass,
    FluorescenceAnalysisResult,
    FluorescenceCellResult,
    FluorescenceChannelSpec,
    FluorescenceSummary,
    analyze_brightfield_fluorescence,
    analyze_fluorescence_only,
    channel_preset,
    generate_synthetic_fluorescence,
)
from .grid import GridDetector
from .models import (
    AnalysisResult,
    CHAMBER_SPECS,
    ChamberType,
    CountSummary,
    DetectionParams,
    DetectedCell,
    GridCalibration,
    GridMode,
    QualityMetrics,
    SeedingPlan,
    SquareCount,
)
from .preprocessing import ImagePreprocessor

__all__ = [
    "AnalysisResult",
    "CHAMBER_SPECS",
    "CHANNEL_PRESETS",
    "CellDetector",
    "ChamberType",
    "ChannelMeasurement",
    "ChannelSummary",
    "CoexpressionClass",
    "ControlCalibration",
    "ControlChannelCalibration",
    "CountSummary",
    "CountingEngine",
    "DetectionParams",
    "DetectedCell",
    "FluorescenceAnalysisResult",
    "FluorescenceCellResult",
    "FluorescenceChannelSpec",
    "FluorescenceSummary",
    "GridCalibration",
    "GridDetector",
    "GridMode",
    "ImagePreprocessor",
    "QualityMetrics",
    "SeedingPlan",
    "SpilloverMatrix",
    "SquareCount",
    "analyze_brightfield_fluorescence",
    "analyze_fluorescence_only",
    "apply_spillover_compensation",
    "build_spillover_matrix",
    "calibrate_from_control",
    "channel_preset",
    "estimate_spillover_from_single_stain",
    "export_bulk_summary_csv",
    "generate_synthetic_fluorescence",
    "pool_replicate_summaries",
    "restore_raw_intensities",
]

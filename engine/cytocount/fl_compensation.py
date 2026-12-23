"""Control-anchored fluorescence gating and flow-cytometry-style linear spillover compensation.

Matches ``web/engine/fl-compensation.js`` numerically, except that only this module sets aside bright
outliers in the control, locks no gate from an empty control, and re-gates after compensation.

Two capabilities:

1. ``calibrate_from_control``: locks empirical false-positive-controlled positivity thresholds per
   channel from an unstained / wild-type (WT) negative control stack (default ``quantile=0.995``),
   with a safe sigma floor so small-N controls cannot collapse to zero. Bright outliers (debris) are
   left out of the quantile, and an empty control locks no threshold at all.
2. ``build_spillover_matrix``, ``estimate_spillover_from_single_stain``, and
   ``apply_spillover_compensation``: linear spectral unmixing (``S_comp = M^-1 * S_raw``) that
   preserves ``fl_raw`` on every cell so sliders remain live, drift-free, and bit-for-bit
   reversible. Given thresholds or a ``FluorescenceAnalysisResult`` it also re-calls every cell and
   rebuilds the summary, so counts follow the compensated intensities.
"""

from __future__ import annotations

import copy
import math
import warnings as py_warnings
from dataclasses import asdict, dataclass, field, replace
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union, overload

import numpy as np

from .fluorescence import FluorescenceAnalysisResult, _phenotype, regate_and_summarize

MAD_SCALE = 1.4826
MIN_SIGMA_FLOOR_ABS = 0.25
CONTROL_OUTLIER_SIGMAS = 10.0  # control cells this far above the median are debris or labeled cells
SINGULAR_DET_EPS = 1e-6
HIGH_CONDITION_WARN = 10.0
IDENTITY_TOL = 1e-12


# ---- Domain Models ----


@dataclass
class ControlChannelCalibration:
    """Per-channel threshold and distribution metrics derived from a negative control."""

    threshold: float
    quantile_value: float
    control_median: float
    control_mad: float
    control_fp_percent: float
    n_outliers: int = 0  # bright cells left out of the quantile; still counted as false positives

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class ControlCalibration:
    """Control-anchored fluorescence gating result across all channels."""

    control_name: str
    n_cells: int
    quantile: float
    min_sigma_floor: float
    control_fp_percent: float
    thresholds: Dict[str, float]
    channels: Dict[str, ControlChannelCalibration]
    warnings: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "control_name": self.control_name,
            "n_cells": self.n_cells,
            "quantile": self.quantile,
            "min_sigma_floor": self.min_sigma_floor,
            "control_fp_percent": self.control_fp_percent,
            "thresholds": dict(self.thresholds),
            "channels": {k: v.to_dict() for k, v in self.channels.items()},
            "warnings": list(self.warnings),
        }


@dataclass
class SpilloverMatrix:
    """Validated K x K linear fluorescence spillover matrix M and its exact inverse M^-1."""

    channels: List[str]
    coeffs: Dict[str, float]
    matrix: List[List[float]]
    inverse: List[List[float]]
    determinant: float
    condition_number: float
    is_identity: bool
    warnings: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class SpilloverChannelEstimate:
    """Single-stain spillover slope diagnostics for one target channel."""

    coefficient: float
    raw_slope: float
    slope_mad: float
    source_neg_median: float
    target_neg_median: float
    n_positive: int
    n_negative: int

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class SpilloverEstimate:
    """Estimated spillover coefficients from a single-stained control sample."""

    source_channel: str
    target_channels: List[str]
    positive_threshold: float
    n_cells: int
    n_positive: int
    n_negative: int
    coeffs: Dict[str, float]
    details: Dict[str, SpilloverChannelEstimate]
    warnings: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "source_channel": self.source_channel,
            "target_channels": list(self.target_channels),
            "positive_threshold": self.positive_threshold,
            "n_cells": self.n_cells,
            "n_positive": self.n_positive,
            "n_negative": self.n_negative,
            "coeffs": dict(self.coeffs),
            "details": {k: v.to_dict() for k, v in self.details.items()},
            "warnings": list(self.warnings),
        }


# ---- Exact Float64 Statistical Primitives ----


def linear_quantile(values: Sequence[float] | np.ndarray, q: float) -> float:
    """Exact linear-interpolated quantile (Hyndman & Fan Type 7, identical to JS linearQuantile)."""
    if not math.isfinite(q) or q < 0.0 or q > 1.0:
        raise ValueError(f"quantile must be in [0, 1], got {q}")
    arr = np.asarray(values, dtype=np.float64)
    n = arr.size
    if n == 0:
        return 0.0
    s = np.sort(arr)
    if n == 1:
        return float(s[0])
    pos = q * (n - 1)
    lo = int(math.floor(pos))
    hi = min(lo + 1, n - 1)
    frac = pos - lo
    return float(s[lo] + frac * (s[hi] - s[lo]))


def median_mad(values: Sequence[float] | np.ndarray) -> Tuple[float, float]:
    """Return ``(median, mad_sigma)`` where ``mad_sigma = 1.4826 * median(|x - median|)``."""
    arr = np.asarray(values, dtype=np.float64)
    if arr.size == 0:
        return 0.0, 0.0
    med = linear_quantile(arr, 0.5)
    abs_dev = np.abs(arr - med)
    mad_sigma = MAD_SCALE * linear_quantile(abs_dev, 0.5)
    return float(med), float(mad_sigma)


# ---- Cell Intensity Access Helpers ----


def _is_cell_included(cell: Any) -> bool:
    if cell is None:
        return False
    if isinstance(cell, Mapping):
        return cell.get("is_included", True) is not False
    return getattr(cell, "is_included", True) is not False


def _to_finite_float(value: Any) -> float:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return 0.0
    return v if math.isfinite(v) else 0.0


def _get_cell_intensity(cell: Any, ch: str, use_raw: bool = False) -> float:
    if cell is None:
        return 0.0
    if isinstance(cell, Mapping):
        if use_raw:
            fl_raw = cell.get("fl_raw")
            if isinstance(fl_raw, Mapping) and ch in fl_raw:
                return _to_finite_float(fl_raw[ch])
        fl = cell.get("fl")
        if isinstance(fl, Mapping) and ch in fl:
            return _to_finite_float(fl[ch])
        ch_map = cell.get("channels")
        if isinstance(ch_map, Mapping) and ch in ch_map:
            entry = ch_map[ch]
            if isinstance(entry, Mapping):
                return _to_finite_float(entry.get("signal", 0.0))
            if hasattr(entry, "signal"):
                return _to_finite_float(entry.signal)
            return _to_finite_float(entry)
        if ch in cell:
            return _to_finite_float(cell[ch])
        return 0.0

    # Object cell (e.g., FluorescenceCellResult)
    if use_raw:
        fl_raw = getattr(cell, "fl_raw", None)
        if isinstance(fl_raw, Mapping) and ch in fl_raw:
            return _to_finite_float(fl_raw[ch])
    fl = getattr(cell, "fl", None)
    if isinstance(fl, Mapping) and ch in fl:
        return _to_finite_float(fl[ch])
    ch_map = getattr(cell, "channels", None)
    if isinstance(ch_map, Mapping) and ch in ch_map:
        entry = ch_map[ch]
        if isinstance(entry, Mapping):
            return _to_finite_float(entry.get("signal", 0.0))
        if hasattr(entry, "signal"):
            return _to_finite_float(entry.signal)
        return _to_finite_float(entry)
    return 0.0


def _infer_channels(cells: Sequence[Any]) -> List[str]:
    for c in cells:
        if c is None:
            continue
        if isinstance(c, Mapping):
            fl = c.get("fl")
            if isinstance(fl, Mapping) and fl:
                return [str(k) for k in fl.keys()]
            ch_map = c.get("channels")
            if isinstance(ch_map, Mapping) and ch_map:
                return [str(k) for k in ch_map.keys()]
        else:
            fl = getattr(c, "fl", None)
            if isinstance(fl, Mapping) and fl:
                return [str(k) for k in fl.keys()]
            ch_map = getattr(c, "channels", None)
            if isinstance(ch_map, Mapping) and ch_map:
                return [str(k) for k in ch_map.keys()]
    return []


def _snapshot_cell_raw(cell: Any, channels: Sequence[str]) -> Dict[str, float]:
    if isinstance(cell, dict):
        fl_raw = cell.get("fl_raw")
        if not isinstance(fl_raw, dict):
            fl_raw = {}
            fl = cell.get("fl")
            if isinstance(fl, Mapping):
                for k, v in fl.items():
                    fl_raw[str(k)] = _to_finite_float(v)
            else:
                ch_map = cell.get("channels")
                if isinstance(ch_map, Mapping):
                    for k, v in ch_map.items():
                        if isinstance(v, Mapping):
                            fl_raw[str(k)] = _to_finite_float(v.get("signal", 0.0))
                        elif hasattr(v, "signal"):
                            fl_raw[str(k)] = _to_finite_float(v.signal)
                        else:
                            fl_raw[str(k)] = _to_finite_float(v)
            cell["fl_raw"] = fl_raw
        for ch in channels:
            if ch not in fl_raw:
                fl_raw[ch] = _get_cell_intensity(cell, ch, use_raw=False)
        return fl_raw

    fl_raw = getattr(cell, "fl_raw", None)
    if not isinstance(fl_raw, dict):
        fl_raw = {}
        fl = getattr(cell, "fl", None)
        if isinstance(fl, Mapping):
            for k, v in fl.items():
                fl_raw[str(k)] = _to_finite_float(v)
        else:
            ch_map = getattr(cell, "channels", None)
            if isinstance(ch_map, Mapping):
                for k, v in ch_map.items():
                    if isinstance(v, Mapping):
                        fl_raw[str(k)] = _to_finite_float(v.get("signal", 0.0))
                    elif hasattr(v, "signal"):
                        fl_raw[str(k)] = _to_finite_float(v.signal)
                    else:
                        fl_raw[str(k)] = _to_finite_float(v)
        setattr(cell, "fl_raw", fl_raw)
    for ch in channels:
        if ch not in fl_raw:
            fl_raw[ch] = _get_cell_intensity(cell, ch, use_raw=False)
    return fl_raw


def _write_cell_intensity(cell: Any, ch: str, value: float) -> None:
    val = float(value)
    if isinstance(cell, dict):
        has_fl = isinstance(cell.get("fl"), dict)
        has_channels = isinstance(cell.get("channels"), dict) and ch in cell["channels"]
        if has_fl or not has_channels:
            if not isinstance(cell.get("fl"), dict):
                cell["fl"] = {}
            cell["fl"][ch] = val
        if has_channels:
            entry = cell["channels"][ch]
            if isinstance(entry, dict):
                entry["signal"] = val
            elif hasattr(entry, "signal"):
                entry.signal = val
            else:
                cell["channels"][ch] = val
        return

    fl = getattr(cell, "fl", None)
    if isinstance(fl, dict):
        fl[ch] = val
    ch_map = getattr(cell, "channels", None)
    if isinstance(ch_map, Mapping) and ch in ch_map:
        entry = ch_map[ch]
        if isinstance(entry, dict):
            entry["signal"] = val
        elif hasattr(entry, "signal"):
            entry.signal = val


# ---- 1. Control-Anchored Fluorescence Gating ----


def calibrate_from_control(
    cells: Sequence[Any],
    channels: Optional[Sequence[str]] = None,
    quantile: float = 0.995,
    min_sigma_floor: float = 3.0,
    noise_sigmas: Optional[Mapping[str, float]] = None,
    control_name: str = "WT Control",
) -> ControlCalibration:
    """Calibrate empirical false-positive-controlled thresholds from a negative control sample.

    Filters to included cells (``is_included is not False``), computes the exact linear-interpolated
    ``quantile`` plus median and MAD-sigma per channel, and floors each threshold at::

        sigma = max(control_mad, channel_noise_sigma, 0.25)
        max(q_val, control_median + min_sigma_floor * sigma)

    Cells above ``control_median + 10 * sigma`` (debris, stray labeled cells) are left out of ``q_val``
    with a warning, but still count in ``control_fp_percent``. A control without included cells yields
    no thresholds: a gate from the noise floor alone would sit below the auto threshold.
    """
    q = float(quantile)
    floor_mult = float(min_sigma_floor)
    if not math.isfinite(q) or q < 0.0 or q > 1.0:
        raise ValueError(f"quantile must be in [0, 1], got {quantile}")
    if not math.isfinite(floor_mult) or floor_mult < 0.0:
        raise ValueError(f"min_sigma_floor must be non-negative, got {min_sigma_floor}")

    cell_list = list(cells)
    included = [c for c in cell_list if _is_cell_included(c)]
    channel_keys = (
        [str(c) for c in channels]
        if channels is not None and len(channels) > 0
        else _infer_channels(included if included else cell_list)
    )
    noise_map = dict(noise_sigmas) if noise_sigmas is not None else {}

    warnings: List[str] = []
    n_cells = len(included)
    if n_cells == 0:
        warnings.append("Control sample has 0 included cells; no gate was locked. Keep the auto thresholds or use another control.")
    elif n_cells < 30:
        warnings.append(
            f"Control sample has only {n_cells} included cells; empirical quantile may be coarse and floor protection is active."
        )

    channel_results: Dict[str, ControlChannelCalibration] = {}
    thresholds: Dict[str, float] = {}
    per_channel_values: Dict[str, np.ndarray] = {}

    for ch in channel_keys if n_cells else []:
        raw_noise = _to_finite_float(noise_map.get(ch, 0.0))
        channel_noise_sigma = raw_noise if raw_noise > 0.0 else 0.0

        vals = np.array([_get_cell_intensity(c, ch, use_raw=False) for c in included], dtype=np.float64)
        per_channel_values[ch] = vals

        control_median, control_mad = median_mad(vals)
        sigma_eff = max(control_mad, channel_noise_sigma, MIN_SIGMA_FLOOR_ABS)
        typical = vals[vals <= control_median + CONTROL_OUTLIER_SIGMAS * sigma_eff]
        n_outliers = n_cells - typical.size
        if n_outliers:
            warnings.append(
                f"{ch}: left {n_outliers} of {n_cells} control cells ({100.0 * n_outliers / n_cells:.1f}%) out of the "
                f"gate because they are more than {CONTROL_OUTLIER_SIGMAS:g} sigma above the median; check the "
                "control for debris or labeled cells."
            )
        q_val = linear_quantile(typical, q)
        floor_threshold = control_median + floor_mult * sigma_eff
        threshold = max(q_val, floor_threshold)

        fp_count = int(np.sum(vals >= threshold))
        control_fp_percent = (100.0 * fp_count) / n_cells

        thresholds[ch] = threshold
        channel_results[ch] = ControlChannelCalibration(
            threshold=threshold,
            quantile_value=q_val,
            control_median=control_median,
            control_mad=control_mad,
            control_fp_percent=control_fp_percent,
            n_outliers=n_outliers,
        )

    any_fp_count = 0
    if n_cells > 0 and channel_keys:
        any_pos = np.zeros(n_cells, dtype=bool)
        for ch in channel_keys:
            any_pos |= per_channel_values[ch] >= thresholds[ch]
        any_fp_count = int(np.sum(any_pos))
    overall_fp_percent = (100.0 * any_fp_count) / n_cells if n_cells > 0 else 0.0

    return ControlCalibration(
        control_name=str(control_name),
        n_cells=n_cells,
        quantile=q,
        min_sigma_floor=floor_mult,
        control_fp_percent=overall_fp_percent,
        thresholds=thresholds,
        channels=channel_results,
        warnings=warnings,
    )


# ---- 2A. Build Spillover Matrix ----


def _is_identity_array(mat: np.ndarray, tol: float = IDENTITY_TOL) -> bool:
    if mat.ndim != 2 or mat.shape[0] != mat.shape[1]:
        return False
    return bool(np.all(np.abs(mat - np.eye(mat.shape[0], dtype=np.float64)) <= tol))


def _matrix_inf_norm(mat: np.ndarray) -> float:
    return float(np.max(np.sum(np.abs(mat), axis=1))) if mat.size else 0.0


def _invert_and_validate(mat: np.ndarray) -> Tuple[float, np.ndarray]:
    if mat.ndim != 2 or mat.shape[0] != mat.shape[1] or mat.shape[0] == 0:
        raise ValueError("Spillover matrix must be a non-empty square matrix.")
    det = float(np.linalg.det(mat))
    if not math.isfinite(det) or abs(det) < SINGULAR_DET_EPS:
        raise ValueError(f"Spillover matrix is singular or nearly singular (det={det}); cannot invert.")
    inv = np.linalg.inv(mat)
    return det, inv


def build_spillover_matrix(
    channels: Sequence[str],
    coeffs: Optional[Mapping[str, Any]] = None,
) -> SpilloverMatrix:
    """Build a K x K spillover matrix ``M`` and its exact inverse ``M^-1``.

    Convention:
        ``M[i, i] = 1.0``
        ``M[target, source] = spillover_fraction`` (e.g. ``coeffs["GFP->RFP"] = 0.12`` means 12%
        of GFP signal leaks into RFP, so ``S_raw = M @ S_true`` and ``S_comp = M^-1 @ S_raw``).
    """
    ch_list = [str(c) for c in channels]
    if not ch_list:
        raise ValueError("channels must be a non-empty sequence of channel keys.")
    if len(set(ch_list)) != len(ch_list):
        raise ValueError(f"Duplicate channel keys in spillover matrix: {ch_list}")

    index_of = {ch: i for i, ch in enumerate(ch_list)}
    k = len(ch_list)
    mat = np.eye(k, dtype=np.float64)
    warnings: List[str] = []
    normalized_coeffs: Dict[str, float] = {}

    def assign_coeff(src: str, tgt: str, raw_val: Any) -> None:
        try:
            val = float(raw_val)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Spillover coefficient for {src}->{tgt} must be finite, got {raw_val}") from exc
        if not math.isfinite(val):
            raise ValueError(f"Spillover coefficient for {src}->{tgt} must be finite, got {raw_val}")
        if src not in index_of or tgt not in index_of:
            warnings.append(f"Ignored spillover entry {src}->{tgt}: channel not in [{', '.join(ch_list)}].")
            return
        if src == tgt:
            if abs(val - 1.0) > IDENTITY_TOL:
                warnings.append(
                    f"Ignored non-unit diagonal spillover entry {src}->{tgt} ({val}); diagonal is fixed at 1.0."
                )
            return
        if val < 0.0 or val >= 1.0:
            warnings.append(
                f"Spillover coefficient {src}->{tgt} ({val}) is outside the typical physical range [0, 1)."
            )
        mat[index_of[tgt], index_of[src]] = val
        normalized_coeffs[f"{src}->{tgt}"] = val

    if coeffs is not None:
        for key, value in coeffs.items():
            key_str = str(key)
            if "->" in key_str:
                parts = key_str.split("->")
                if len(parts) != 2:
                    raise ValueError(f'Invalid spillover key "{key_str}"; expected "SOURCE->TARGET".')
                assign_coeff(parts[0].strip(), parts[1].strip(), value)
            elif isinstance(value, Mapping):
                for tgt, v in value.items():
                    assign_coeff(key_str.strip(), str(tgt).strip(), v)
            else:
                raise ValueError(f'Invalid spillover key "{key_str}"; expected "SOURCE->TARGET".')

    det, inv = _invert_and_validate(mat)
    cond = _matrix_inf_norm(mat) * _matrix_inf_norm(inv)
    if cond > HIGH_CONDITION_WARN:
        warnings.append(
            f"High spillover matrix condition number ({cond:.2f}); compensation may amplify measurement noise."
        )

    return SpilloverMatrix(
        channels=ch_list,
        coeffs=normalized_coeffs,
        matrix=mat.tolist(),
        inverse=inv.tolist(),
        determinant=det,
        condition_number=cond,
        is_identity=_is_identity_array(mat),
        warnings=warnings,
    )


# ---- 2B. Estimate Spillover From Single-Stain Control ----


def estimate_spillover_from_single_stain(
    cells: Sequence[Any],
    source_channel: str,
    target_channels: Union[str, Sequence[str]],
    positive_threshold: Optional[float],
    min_positive_cells: int = 5,
    clamp_max: float = 0.95,
    use_raw: bool = True,
) -> SpilloverEstimate:
    """Estimate spillover coefficients from a single-stained control (e.g. GFP-only cells).

    Computes ``median((target - target_neg_med) / (source - source_neg_med))`` over positive cells
    (``source >= positive_threshold`` and ``source - source_neg_med > 1e-6``), clamped to
    ``[0, clamp_max]``.
    """
    src_ch = str(source_channel)
    if isinstance(target_channels, str):
        raw_targets = [target_channels]
    else:
        raw_targets = list(target_channels)
    targets = [str(t) for t in raw_targets if str(t) != src_ch]

    included = [c for c in cells if _is_cell_included(c)]
    n_cells = len(included)
    warnings: List[str] = []

    src_vals = np.array([_get_cell_intensity(c, src_ch, use_raw=use_raw) for c in included], dtype=np.float64)

    if positive_threshold is None:
        med, mad = median_mad(src_vals)
        threshold = med + 3.0 * max(mad, MIN_SIGMA_FLOOR_ABS)
    else:
        threshold = float(positive_threshold)
        if not math.isfinite(threshold):
            raise ValueError(f"positive_threshold must be finite, got {positive_threshold}")

    pos_indices = [i for i in range(n_cells) if src_vals[i] >= threshold]
    neg_indices = [i for i in range(n_cells) if src_vals[i] < threshold]

    if len(pos_indices) < min_positive_cells:
        warnings.append(
            f"Only {len(pos_indices)} positive {src_ch} cells found above threshold {threshold:.2f} "
            f"(recommended >= {min_positive_cells})."
        )

    if neg_indices:
        source_neg_med = linear_quantile(src_vals[neg_indices], 0.5)
    else:
        source_neg_med = 0.0
        if n_cells > 0:
            warnings.append(
                f"No negative {src_ch} reference cells below threshold {threshold:.2f}; using 0.0 baseline."
            )

    coeffs: Dict[str, float] = {}
    details: Dict[str, SpilloverChannelEstimate] = {}

    for tgt_ch in targets:
        if neg_indices:
            neg_tgt = np.array(
                [_get_cell_intensity(included[i], tgt_ch, use_raw=use_raw) for i in neg_indices],
                dtype=np.float64,
            )
            target_neg_med = linear_quantile(neg_tgt, 0.5)
        else:
            target_neg_med = 0.0

        slopes: List[float] = []
        for idx in pos_indices:
            denom = float(src_vals[idx] - source_neg_med)
            if denom <= 1e-6:
                continue
            tgt_val = _get_cell_intensity(included[idx], tgt_ch, use_raw=use_raw)
            slopes.append((tgt_val - target_neg_med) / denom)

        if slopes:
            raw_slope, slope_mad = median_mad(slopes)
        else:
            raw_slope, slope_mad = 0.0, 0.0

        coefficient = raw_slope
        if coefficient < 0.0:
            coefficient = 0.0
        elif coefficient > clamp_max:
            warnings.append(
                f"Estimated spillover {src_ch}->{tgt_ch} ({raw_slope:.4f}) exceeded {clamp_max}; clamped to {clamp_max}."
            )
            coefficient = float(clamp_max)

        coeffs[f"{src_ch}->{tgt_ch}"] = coefficient
        details[tgt_ch] = SpilloverChannelEstimate(
            coefficient=coefficient,
            raw_slope=raw_slope,
            slope_mad=slope_mad,
            source_neg_median=source_neg_med,
            target_neg_median=target_neg_med,
            n_positive=len(slopes),
            n_negative=len(neg_indices),
        )

    return SpilloverEstimate(
        source_channel=src_ch,
        target_channels=targets,
        positive_threshold=threshold,
        n_cells=n_cells,
        n_positive=len(pos_indices),
        n_negative=len(neg_indices),
        coeffs=coeffs,
        details=details,
        warnings=warnings,
    )


# ---- 2C. Apply Spillover Compensation & Restore Raw ----


def restore_raw_intensities(
    cells: Sequence[Any],
    channels: Optional[Sequence[str]] = None,
) -> List[Any]:
    """Restore original raw intensities (``fl_raw``) bit-for-bit on every cell.

    Calls are left alone; use ``apply_spillover_compensation(result, None, None)`` to re-gate as well.
    """
    out = list(cells)
    for cell in out:
        if cell is None:
            continue
        fl_raw = cell.get("fl_raw") if isinstance(cell, Mapping) else getattr(cell, "fl_raw", None)
        if not isinstance(fl_raw, Mapping):
            continue
        keys = [str(c) for c in channels] if channels is not None and len(channels) > 0 else list(fl_raw.keys())
        for ch in keys:
            if ch in fl_raw:
                _write_cell_intensity(cell, ch, fl_raw[ch])
    return out


MatrixInput = Union[SpilloverMatrix, Mapping[str, Any], np.ndarray, Sequence[Sequence[float]]]
ThresholdInput = Union[Mapping[str, float], ControlCalibration]


def _threshold_map(thresholds: ThresholdInput) -> Dict[str, float]:
    source = thresholds.thresholds if isinstance(thresholds, ControlCalibration) else thresholds
    if not isinstance(source, Mapping):
        raise TypeError(
            "thresholds must map channels to values or be a ControlCalibration; pass a "
            "FluorescenceAnalysisResult as the first argument to use its own thresholds"
        )
    out = {str(ch): float(v) for ch, v in source.items()}
    if not all(math.isfinite(v) for v in out.values()):
        raise ValueError(f"thresholds must be finite, got {out}")
    return out


def _calls_of(cell: Any) -> Dict[str, bool]:
    """Positive/negative calls stored on a cell; empty if it has none."""
    is_map = isinstance(cell, Mapping)
    entries = cell.get("channels") if is_map else getattr(cell, "channels", None)
    calls: Dict[str, bool] = {}
    if isinstance(entries, Mapping):
        for ch, m in entries.items():
            flag = m.get("is_positive") if isinstance(m, Mapping) else getattr(m, "is_positive", None)
            if flag is not None:
                calls[str(ch)] = bool(flag)
    if not calls and is_map and isinstance(cell.get("pos"), Mapping):
        calls = {str(ch): bool(v) for ch, v in cell["pos"].items()}
    return calls


def _regate_cell(cell: Any, thresholds: Mapping[str, float]) -> None:
    """Re-call one cell. Cells that only have ``fl`` get a ``pos`` map, as in the web app."""
    is_dict = isinstance(cell, dict)
    entries = (cell.get("channels") if is_dict else getattr(cell, "channels", None)) or {}
    fl = (cell.get("fl") if is_dict else None) or {}
    pos = dict(cell.get("pos") or {}) if is_dict else {}
    for ch, threshold in thresholds.items():
        positive = _get_cell_intensity(cell, ch) > threshold
        entry = entries.get(ch)
        if isinstance(entry, dict):
            entry["is_positive"] = positive
        elif hasattr(entry, "is_positive"):
            entry.is_positive = positive
        if ch in pos or (ch in fl and ch not in entries):
            pos[ch] = positive
    if pos:
        cell["pos"] = pos
    phenotype = _phenotype([ch for ch, on in _calls_of(cell).items() if on])
    if is_dict:
        cell["phenotype"] = phenotype
    elif hasattr(cell, "phenotype"):
        cell.phenotype = phenotype


@overload
def apply_spillover_compensation(
    cells: FluorescenceAnalysisResult,
    channels: Optional[Sequence[str]],
    spillover_matrix: Optional[MatrixInput],
    in_place: bool = True,
    restore_raw: bool = False,
    thresholds: Optional[ThresholdInput] = None,
) -> FluorescenceAnalysisResult: ...


@overload
def apply_spillover_compensation(
    cells: Sequence[Any],
    channels: Optional[Sequence[str]],
    spillover_matrix: Optional[MatrixInput],
    in_place: bool = True,
    restore_raw: bool = False,
    thresholds: Optional[ThresholdInput] = None,
) -> List[Any]: ...


def apply_spillover_compensation(
    cells: Union[FluorescenceAnalysisResult, Sequence[Any]],
    channels: Optional[Sequence[str]],
    spillover_matrix: Optional[MatrixInput],
    in_place: bool = True,
    restore_raw: bool = False,
    thresholds: Optional[ThresholdInput] = None,
) -> Union[FluorescenceAnalysisResult, List[Any]]:
    """Apply ``S_comp = M^-1 @ S_raw`` to each cell while preserving ``fl_raw``, then re-gate.

    Passing ``spillover_matrix=None``, an identity matrix, or ``restore_raw=True`` restores
    ``fl_raw`` bit-for-bit with zero floating-point drift.

    - ``cells`` is a ``FluorescenceAnalysisResult``: every cell is re-called (``signal > threshold``) and
      the summary (counts, percentages, co-expression, concentrations, histograms) is rebuilt. Channels
      missing from ``thresholds`` keep the threshold in the summary. Returns the result.
    - ``cells`` is a list: calls are updated for the channels in ``thresholds``. Returns the list. Without
      thresholds only intensities change, and a ``UserWarning`` says so if the cells carry calls.
    """
    gates = _threshold_map(thresholds) if thresholds is not None else {}

    if isinstance(cells, FluorescenceAnalysisResult):
        names = list(cells.summary.channels)
        unknown = [ch for ch in [*(channels or []), *(gates if isinstance(thresholds, Mapping) else [])] if ch not in names]
        if unknown:
            raise ValueError(f"Channels {unknown} are not in the fluorescence result {names}")
        compensated = _compensate_cells(cells.cell_results, channels or names, spillover_matrix, in_place, restore_raw)
        summary = regate_and_summarize(compensated, cells.summary, gates)
        if not in_place:
            return replace(cells, cell_results=compensated, summary=summary)
        cells.summary = summary
        return cells

    compensated = _compensate_cells(cells, channels, spillover_matrix, in_place, restore_raw)
    if gates:
        for cell in compensated:
            if cell is not None:
                _regate_cell(cell, gates)
    elif any(_calls_of(c) for c in compensated if c is not None):
        py_warnings.warn(
            "Intensities changed but positive calls were not updated; pass thresholds or the "
            "FluorescenceAnalysisResult to re-gate",
            stacklevel=2,
        )
    return compensated


def _compensate_cells(
    cells: Sequence[Any],
    channels: Optional[Sequence[str]],
    spillover_matrix: Optional[MatrixInput],
    in_place: bool,
    restore_raw: bool,
) -> List[Any]:
    """Write compensated (or restored) intensities to every cell. Calls are left alone."""
    target_cells = list(cells) if in_place else [copy.deepcopy(c) for c in cells]

    matrix_channels: Optional[List[str]] = (
        [str(c) for c in channels] if channels is not None and len(channels) > 0 else None
    )
    inverse: Optional[np.ndarray] = None
    turn_off = restore_raw or spillover_matrix is None

    if not turn_off:
        if isinstance(spillover_matrix, SpilloverMatrix):
            sm_channels = list(spillover_matrix.channels)
            if matrix_channels is not None:
                provided = set(matrix_channels)
                for ch in sm_channels:
                    if ch not in provided:
                        raise ValueError(
                            f'SpilloverMatrix channel "{ch}" is missing from provided channels {matrix_channels}.'
                        )
            matrix_channels = sm_channels
            if spillover_matrix.is_identity:
                turn_off = True
            else:
                inverse = np.asarray(spillover_matrix.inverse, dtype=np.float64)
        elif isinstance(spillover_matrix, Mapping) and "inverse" in spillover_matrix:
            sm_channels = [str(c) for c in spillover_matrix.get("channels", matrix_channels or [])]
            inv_arr = np.asarray(spillover_matrix["inverse"], dtype=np.float64)
            if len(sm_channels) != inv_arr.shape[0]:
                raise ValueError("SpilloverMatrix channels do not match inverse dimensions.")
            if matrix_channels is not None:
                provided = set(matrix_channels)
                for ch in sm_channels:
                    if ch not in provided:
                        raise ValueError(
                            f'SpilloverMatrix channel "{ch}" is missing from provided channels {matrix_channels}.'
                        )
            matrix_channels = sm_channels
            mat_arr = np.asarray(spillover_matrix.get("matrix", inv_arr), dtype=np.float64)
            if spillover_matrix.get("is_identity") is True or _is_identity_array(mat_arr):
                turn_off = True
            else:
                inverse = inv_arr
        else:
            raw_mat = np.asarray(spillover_matrix, dtype=np.float64)
            if matrix_channels is None:
                matrix_channels = _infer_channels(target_cells)
            if raw_mat.ndim != 2 or raw_mat.shape[0] != raw_mat.shape[1] or raw_mat.shape[0] != len(matrix_channels):
                raise ValueError(
                    f"Raw spillover matrix shape {raw_mat.shape} does not match channels length ({len(matrix_channels)})."
                )
            if _is_identity_array(raw_mat):
                turn_off = True
            else:
                _, inverse = _invert_and_validate(raw_mat)

    all_channels: List[str] = []
    if channels is not None and len(channels) > 0:
        for ch in channels:
            s = str(ch)
            if s not in all_channels:
                all_channels.append(s)
    if matrix_channels is not None:
        for ch in matrix_channels:
            if ch not in all_channels:
                all_channels.append(ch)
    if not all_channels:
        all_channels = _infer_channels(target_cells)

    if turn_off:
        for cell in target_cells:
            if cell is None:
                continue
            _snapshot_cell_raw(cell, all_channels)
        return restore_raw_intensities(target_cells, all_channels if all_channels else None)

    assert matrix_channels is not None and inverse is not None
    k = len(matrix_channels)
    extra_channels = [ch for ch in all_channels if ch not in matrix_channels]

    for cell in target_cells:
        if cell is None:
            continue
        fl_raw = _snapshot_cell_raw(cell, all_channels)
        raw_vec = np.array([fl_raw[ch] for ch in matrix_channels], dtype=np.float64)
        comp_vec = inverse @ raw_vec
        for i, ch in enumerate(matrix_channels):
            _write_cell_intensity(cell, ch, float(comp_vec[i]))
        for ch in extra_channels:
            _write_cell_intensity(cell, ch, fl_raw[ch])

    return target_cells

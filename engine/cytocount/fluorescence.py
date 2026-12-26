"""Multi-channel fluorescence cell counting, transduction efficiency & co-expression analysis.

Two entry points:

- ``analyze_brightfield_fluorescence`` (Mode A): cells come from brightfield (``CellDetector`` or the
  caller) and every cell is scored positive/negative in 1-3 aligned fluorescence channels.
- ``analyze_fluorescence_only`` (Mode B): cells are segmented from the fluorescence itself.

Classification rule (shared by both modes)::

    background = (1 - w) * global + w * local         (w = 0.5)
    signal     = mean(interior disk, r <= 0.85 R) - background
    positive   = signal > auto_threshold_sigma * noise

``R`` is the full cell radius: ``outer_radius_px`` where the detector measured it, else ``radius_px``.
``global`` is the level of cell-free pixels, ``noise`` their high-pass pixel noise, and ``local`` the
annular ring (1.3-2.0 R) limited to stay close to the morphological top-hat background. A purely
ring-subtracted signal is *not* used: in clumps the ring picks up neighbour glow and real positives
are lost (measured against Countess 3 FL captures). The ring background and ring SNR are reported.

In crowded fields (cell-free fraction < 25%) background and noise come from the darkest pixels of the
whole image, because what little lies between the cells is lit by them.

The auto threshold depends on per-pixel noise, so it assumes raw camera output. For denoised or
heavily compressed images set ``FluorescenceChannelSpec.threshold`` explicitly.
"""

from __future__ import annotations

import io
import math
import time
from collections import Counter
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union

import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage
from skimage.measure import regionprops
from skimage.segmentation import watershed

from .detector import CellDetector
from .models import AnalysisResult, DetectedCell, DetectionParams

ImageSource = Union[Image.Image, np.ndarray, str, Path, bytes]

INTERIOR_RADIUS = 0.85
RING_INNER = 1.3
RING_OUTER = 2.0
CELL_MASK_RADIUS = 1.6
LOCAL_BACKGROUND_WEIGHT = 0.5
CROWDED_FREE_FRACTION = 0.25  # below this, background comes from the darkest pixels of the image
WARN_FREE_FRACTION = 0.05     # reached when cells cover about half the field
HISTOGRAM_BINS = 32
MAX_CHANNELS = 3
PHOTOMETRIC_TAG = 262

# Mode B clump splitting, in units of the typical cell radius
SEED_SCALES = (0.5, 0.7)
SEED_SPACING = 0.7
SEED_MIN_RESPONSE = 0.05


# ---- Domain models ----


@dataclass(frozen=True)
class FluorescenceChannelSpec:
    """One fluorescence channel and how to call cells positive in it.

    ``threshold`` is in background-subtracted intensity units of the input image (the same units as
    the reported signal and histogram). When set it is used as is; otherwise the threshold is
    ``max(auto_threshold_sigma, min_snr) * noise``.
    """

    name: str
    color: str
    threshold: Optional[float] = None
    auto_threshold_sigma: float = 4.0
    min_snr: float = 3.0


CHANNEL_PRESETS: Dict[str, FluorescenceChannelSpec] = {
    name: FluorescenceChannelSpec(name=name, color=color)
    for name, color in (
        ("GFP", "#22c55e"),
        ("FITC", "#22c55e"),
        ("AO", "#22c55e"),
        ("RFP", "#ef4444"),
        ("mCherry", "#e11d48"),
        ("TexasRed", "#dc2626"),
        ("PI", "#ef4444"),
        ("CFP", "#06b6d4"),
        ("DAPI", "#3b82f6"),
        ("BFP", "#2563eb"),
    )
}
_PRESET_LOOKUP = {k.lower(): v for k, v in CHANNEL_PRESETS.items()}
_PRESET_LOOKUP.update({
    "hoechst": CHANNEL_PRESETS["DAPI"],
    "mch": CHANNEL_PRESETS["mCherry"],
    "acridineorange": CHANNEL_PRESETS["AO"],
    "propidiumiodide": CHANNEL_PRESETS["PI"],
})


def channel_preset(name: str) -> FluorescenceChannelSpec:
    """Spec for a channel name; case, spaces and punctuation are ignored. Unknown names get gray."""
    key = "".join(ch for ch in name.lower() if ch.isalnum())
    preset = _PRESET_LOOKUP.get(key)
    if preset is None:
        return FluorescenceChannelSpec(name=name, color="#a3a3a3")
    return preset


ChannelKey = Union[str, FluorescenceChannelSpec]
ChannelInput = Union[Mapping[ChannelKey, ImageSource], Sequence[Tuple[ChannelKey, ImageSource]]]


@dataclass
class ChannelMeasurement:
    """One cell in one channel. ``signal`` and ``peak_signal`` are background-subtracted."""

    raw_mean: float
    signal: float
    peak_signal: float
    background: float
    ring_background: float
    snr: float        # signal / noise; this is what the auto threshold acts on
    local_snr: float  # (raw_mean - ring_background) / noise; diagnostic only
    is_positive: bool


@dataclass
class FluorescenceCellResult:
    """Per-cell fluorescence calls, keyed by channel name."""

    cell_id: int
    x: float
    y: float
    radius_px: float
    is_live: bool
    is_included: bool
    channels: Dict[str, ChannelMeasurement]
    phenotype: str

    @property
    def positive_channels(self) -> List[str]:
        return [name for name, m in self.channels.items() if m.is_positive]

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class IntensityHistogram:
    """Distribution of per-cell signal over all counted cells (``len(bin_edges) == len(counts) + 1``)."""

    bin_edges: List[float]
    counts: List[int]


# Exact 95% two-sided normal quantile for Wilson score intervals (matching counting.py & JS)
WILSON_Z_95 = 1.959963984540054


def _wilson_ci95(positive: int, total: int) -> Tuple[Optional[float], Optional[float]]:
    """Exact Wilson score 95% CI in [0, 100] rounded to 2 decimals, or (None, None) when total <= 0."""
    if total <= 0:
        return None, None
    n = float(total)
    p = max(0.0, min(1.0, float(positive) / n))
    z2 = WILSON_Z_95 * WILSON_Z_95
    denom = 1.0 + z2 / n
    center = (p + z2 / (2.0 * n)) / denom
    half = (WILSON_Z_95 * math.sqrt((p * (1.0 - p) + z2 / (4.0 * n)) / n)) / denom
    lo = round(max(0.0, min(100.0, (center - half) * 100.0)), 2)
    hi = round(max(0.0, min(100.0, (center + half) * 100.0)), 2)
    return lo, hi


@dataclass
class ChannelSummary:
    """Per-channel statistics. Intensity and SNR averages are over positive cells (0 if there are none)."""

    name: str
    color: str
    positive_count: int
    positive_percent: float
    positive_live_count: int
    live_positive_percent: float
    positive_concentration_per_ml: Optional[float]
    mean_intensity: float
    median_intensity: float
    mean_snr: float
    median_snr: float
    threshold: float
    threshold_is_auto: bool
    background_level: float
    noise_sigma: float
    saturated_pixel_fraction: float
    histogram: IntensityHistogram
    percent_ci95_low: Optional[float] = None
    percent_ci95_high: Optional[float] = None
    live_percent_ci95_low: Optional[float] = None
    live_percent_ci95_high: Optional[float] = None


@dataclass
class CoexpressionClass:
    """Mutually exclusive phenotype; all classes, including ``negative``, sum to the total count."""

    label: str
    positive_channels: List[str]
    count: int
    percent: float
    concentration_per_ml: Optional[float]
    percent_ci95_low: Optional[float] = None
    percent_ci95_high: Optional[float] = None


@dataclass
class AOPIViabilitySummary:
    """AO/PI dual-fluorescence nucleated viability (ignores anucleate AO- PI- RBCs/platelets)."""

    ao_channel: str
    pi_channel: str
    live_nucleated: int
    dead_nucleated: int
    total_nucleated: int
    double_positive_dead: int
    pi_only_quenched_dead: int
    rbc_or_unlabeled_ignored: int
    viability_percent: Optional[float]
    viability_ci95_low: Optional[float]
    viability_ci95_high: Optional[float]
    nucleated_concentration_per_ml: Optional[float]
    live_nucleated_concentration_per_ml: Optional[float]
    dead_nucleated_concentration_per_ml: Optional[float]


def summarize_aopi_viability(
    results: Sequence[FluorescenceCellResult],
    cells_per_ml_per_count: Optional[float] = None,
    ao_channel: str = "AO",
    pi_channel: str = "PI",
) -> AOPIViabilitySummary:
    """Compute AO/PI nucleated viability from per-cell fluorescence calls.

    Dead nucleated = PI+ (whether AO+ or AO-, handling PI FRET quenching of AO).
    Live nucleated = AO+ and not PI+.
    Anucleate RBCs / debris = AO- and PI-, excluded from nucleated count and viability.
    """
    included = [r for r in results if r.is_included]
    live_nuc = 0
    dead_nuc = 0
    dbl_dead = 0
    quenched_dead = 0
    ignored = 0
    for r in included:
        ao_pos = bool(r.channels[ao_channel].is_positive) if ao_channel in r.channels else False
        pi_pos = bool(r.channels[pi_channel].is_positive) if pi_channel in r.channels else False
        if pi_pos:
            dead_nuc += 1
            if ao_pos:
                dbl_dead += 1
            else:
                quenched_dead += 1
        elif ao_pos:
            live_nuc += 1
        else:
            ignored += 1

    total_nuc = live_nuc + dead_nuc
    viab = round(100.0 * live_nuc / total_nuc, 2) if total_nuc > 0 else None
    v_lo, v_hi = _wilson_ci95(live_nuc, total_nuc)
    conc = lambda n: round(n * cells_per_ml_per_count, 1) if cells_per_ml_per_count is not None else None
    return AOPIViabilitySummary(
        ao_channel=ao_channel,
        pi_channel=pi_channel,
        live_nucleated=live_nuc,
        dead_nucleated=dead_nuc,
        total_nucleated=total_nuc,
        double_positive_dead=dbl_dead,
        pi_only_quenched_dead=quenched_dead,
        rbc_or_unlabeled_ignored=ignored,
        viability_percent=viab,
        viability_ci95_low=v_lo,
        viability_ci95_high=v_hi,
        nucleated_concentration_per_ml=conc(total_nuc),
        live_nucleated_concentration_per_ml=conc(live_nuc),
        dead_nucleated_concentration_per_ml=conc(dead_nuc),
    )


@dataclass
class FluorescenceSummary:
    mode: str  # "brightfield_fluorescence" or "fluorescence_only"
    total_count: int
    live_count: int
    total_concentration_per_ml: Optional[float]
    channels: Dict[str, ChannelSummary]
    coexpression: List[CoexpressionClass] = field(default_factory=list)  # filled for >= 2 channels
    warnings: List[str] = field(default_factory=list)
    aopi: Optional[AOPIViabilitySummary] = None

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class FluorescenceAnalysisResult:
    image_width: int
    image_height: int
    cells: List[DetectedCell]
    cell_results: List[FluorescenceCellResult]
    summary: FluorescenceSummary
    brightfield: Optional[AnalysisResult] = None
    timings_ms: Dict[str, float] = field(default_factory=dict)

    def to_api_dict(self) -> Dict[str, Any]:
        return {
            "image_width": self.image_width,
            "image_height": self.image_height,
            "cells": [c.to_dict() for c in self.cells],
            "cell_results": [c.to_dict() for c in self.cell_results],
            "summary": self.summary.to_dict(),
            "brightfield": self.brightfield.to_api_dict() if self.brightfield else None,
            "timings_ms": self.timings_ms,
        }


# ---- Image loading ----


def load_fluorescence_image(source: ImageSource) -> np.ndarray:
    """Load one channel as a 2-D array in its native dtype (8-bit, 16-bit or float).

    Pseudo-colored RGB exports are reduced with a max over color planes, which keeps the full signal
    of a single-dye image. Do not pass multi-dye composites. WhiteIsZero TIFFs are returned with
    bright = high, at any bit depth.
    """
    if isinstance(source, np.ndarray):
        arr = source
    else:
        if isinstance(source, Image.Image):
            img = source
        else:
            img = Image.open(io.BytesIO(source) if isinstance(source, bytes) else source)
        if getattr(img, "n_frames", 1) > 1:
            raise ValueError("Multi-page image: pass each fluorescence channel as its own 2-D image")
        # Pillow inverts WhiteIsZero (photometric 0) up to 8 bits but returns 16-bit samples unchanged.
        # Read the tag here: transposing and converting drop it.
        photometric = getattr(img, "tag_v2", {}).get(PHOTOMETRIC_TAG)
        invert = photometric == 0 and img.mode.startswith("I;16")
        img = ImageOps.exif_transpose(img)
        if img.mode in ("P", "1", "CMYK", "YCbCr"):
            img = img.convert("RGB")
        arr = np.asarray(img)
        if img.mode == "LA":
            arr = arr[..., 0]
        if invert:
            arr = 65535 - arr
    if arr.ndim == 3 and arr.shape[2] in (1, 3, 4):
        arr = arr[..., :3].max(axis=2)
    if arr.ndim != 2 or min(arr.shape) < 16:
        raise ValueError(f"Expected a 2-D fluorescence image of at least 16x16 px, got shape {arr.shape}")
    if arr.dtype.kind == "f" and not np.all(np.isfinite(arr)):
        raise ValueError("Fluorescence image contains NaN or infinite pixels")
    return arr


def _resolve_channels(channels: ChannelInput) -> List[Tuple[FluorescenceChannelSpec, np.ndarray]]:
    pairs = list(channels.items()) if isinstance(channels, Mapping) else list(channels)
    if not 1 <= len(pairs) <= MAX_CHANNELS:
        raise ValueError(f"Expected 1-{MAX_CHANNELS} fluorescence channels, got {len(pairs)}")
    loaded = [
        (channel_preset(key) if isinstance(key, str) else key, load_fluorescence_image(src))
        for key, src in pairs
    ]
    names = [spec.name for spec, _ in loaded]
    if len(set(names)) != len(names):
        raise ValueError(f"Channel names must be unique, got {names}")
    if len({img.shape for _, img in loaded}) != 1:
        raise ValueError(f"Fluorescence channels differ in size: {[img.shape for _, img in loaded]}")
    return loaded


# ---- Background & noise ----


@dataclass
class BackgroundModel:
    """Background of one channel: smooth top-hat field, cell-free level and per-pixel noise."""

    field: np.ndarray
    level: float
    noise_sigma: float


def _disk_window(
    x: float, y: float, r: float, shape: Tuple[int, int]
) -> Optional[Tuple[Tuple[slice, slice], np.ndarray]]:
    """Window around a disk and squared center distances inside it; None if it misses the image."""
    h, w = shape
    x0, x1 = max(0, int(np.floor(x - r))), min(w, int(np.ceil(x + r)) + 1)
    y0, y1 = max(0, int(np.floor(y - r))), min(h, int(np.ceil(y + r)) + 1)
    if x0 >= x1 or y0 >= y1:
        return None
    yy, xx = np.ogrid[y0:y1, x0:x1]
    return (slice(y0, y1), slice(x0, x1)), (xx - x) ** 2 + (yy - y) ** 2


def _effective_radius_px(c: DetectedCell) -> float:
    """Full cell radius. ``radius_px`` of a detected live cell is only its bright core (about 0.43 R)."""
    outer = c.outer_radius_px
    return outer if outer is not None and outer > c.radius_px else c.radius_px


def _cell_mask(cells: Sequence[DetectedCell], shape: Tuple[int, int], scale: float) -> np.ndarray:
    mask = np.zeros(shape, dtype=bool)
    for c in cells:
        r = _effective_radius_px(c) * scale
        win = _disk_window(c.x, c.y, r, shape)
        if win is not None:
            mask[win[0]] |= win[1] <= r * r
    return mask


def _noise_floor(image: np.ndarray) -> float:
    """Smallest credible noise, so a clean or blank image cannot yield a near-zero threshold.

    8-bit images: 0.5 gray levels. 16-bit images: 1% of the background, at least 0.5 counts and at most
    the equivalent of 0.5 on the 8-bit scale (128.5). The cap alone would exceed the real noise of
    12-bit cameras, whose data often sit in the bottom of a 16-bit range.
    """
    level = max(0.0, float(np.percentile(image, 10)))
    if image.dtype.kind in "iu":
        return float(np.clip(0.01 * level, 0.5, 0.5 * np.iinfo(image.dtype).max / 255.0))
    if image.dtype.kind == "b":
        return 0.5
    return max(0.01 * level, 1e-3 * float(np.percentile(np.abs(image), 99.9)), 1e-9)


def _low_level(values: np.ndarray, sigma: float) -> float:
    """Background level of pixels that may be partly lit by cells: noise-corrected 20th percentile.

    For pure background this matches the median; adding 0.84 sigma undoes the bias of a low percentile.
    """
    return min(float(np.median(values)), float(np.percentile(values, 20)) + 0.8416 * sigma)


def _crowded_background(
    img: np.ndarray, fld: np.ndarray, floor: float
) -> Tuple[np.ndarray, np.ndarray, float]:
    """Background field, background pixels and their noise when cells cover most of the image.

    Patches of trapped glow make ``fld`` uneven, which would pass for uneven illumination. Illumination
    varies slowly over the whole image, so only a quadratic fit of the field is kept.

    Starts from the 10th percentile of the locally averaged, shading-corrected image. Noise comes from
    second differences: a high-pass over a wider window would mistake the neighboring cells for noise.
    """
    h, w = img.shape
    y, x = np.linspace(-1.0, 1.0, h)[:, None], np.linspace(-1.0, 1.0, w)[None, :]
    terms = [np.broadcast_to(t, (h, w)) for t in (np.ones((1, 1)), x, y, x * x, x * y, y * y)]
    step = max(1, min(h, w) // 64)
    design = np.stack([t[::step, ::step].ravel() for t in terms], axis=1)
    coeffs = np.linalg.lstsq(design, fld[::step, ::step].ravel(), rcond=None)[0]
    fld = sum(c * t for c, t in zip(coeffs, terms)).astype(np.float32)

    residual = ndimage.uniform_filter(img - fld, 5)
    seed = float(np.percentile(residual, 10))
    # Pixels two apart, so smoothing by the camera software does not hide the noise
    kernel = np.array([1.0, 0.0, -2.0, 0.0, 1.0], dtype=np.float32)
    curvature = np.stack([ndimage.correlate1d(img, kernel, axis=a) for a in (0, 1)]) / np.sqrt(6.0)

    def noise_of(mask: np.ndarray) -> float:
        return max(floor, 1.4826 * float(np.median(np.abs(curvature[:, mask]))))

    free = residual <= seed + noise_of(residual <= seed)
    return fld, free, noise_of(free)


def estimate_background(
    image: np.ndarray,
    cell_radius_px: float,
    cell_mask: Optional[np.ndarray] = None,
) -> BackgroundModel:
    """Estimate background by morphological opening (top-hat) on a block-averaged image.

    The structuring element spans about six cell diameters, so cells and small clumps are removed
    while illumination shading is kept. ``cell_mask`` marks pixels to leave out of the level and noise
    estimates; without it, or if it leaves too few pixels, background is found from the image itself.
    """
    img = image.astype(np.float32)
    h, w = img.shape
    block = int(np.clip(round(cell_radius_px * 0.6), 1, max(1, min(h, w) // 32)))
    bh, bw = h // block, w // block
    small = img[: bh * block, : bw * block].reshape(bh, block, bw, block).mean(axis=(1, 3))
    size = int(np.clip(round(12.0 * cell_radius_px / block), 3, max(3, min(bh, bw) // 2))) | 1
    opened = ndimage.grey_opening(ndimage.gaussian_filter(small, 1.0), size=(size, size))
    opened = ndimage.gaussian_filter(opened, size / 4.0)
    fld = np.asarray(Image.fromarray(opened.astype(np.float32)).resize((w, h), Image.Resampling.BILINEAR))

    # Pixel noise from a high-pass residual; the lower half only, so residual glow does not inflate it
    high_pass = img - ndimage.uniform_filter(img, 15)
    floor = _noise_floor(image)

    def noise_of(mask: np.ndarray) -> float:
        vals = high_pass[mask]
        dev = np.median(vals) - vals
        dev = dev[dev > 0]
        return max(floor, 1.4826 * float(np.median(dev))) if dev.size else floor

    if cell_mask is None:
        residual = ndimage.uniform_filter(img - fld, 5)
        free = residual <= np.median(residual)
        center = float(np.median(residual[free]))
        free = residual <= center + 3.0 * noise_of(free)
        sigma = noise_of(free)
    elif 1.0 - cell_mask.mean() < CROWDED_FREE_FRACTION:
        fld, free, sigma = _crowded_background(img, fld, floor)
    else:
        free = ~cell_mask
        sigma = noise_of(free)

    # An opening of noisy data is biased low, so re-center the field on the cell-free pixels
    residual = (img - fld)[free]
    center = float(np.median(residual))
    offset = _low_level(residual, sigma)
    level = float(np.median(img[free])) - (center - offset)
    return BackgroundModel(field=fld + offset, level=level, noise_sigma=sigma)


# ---- Per-cell measurement ----


def _threshold(spec: FluorescenceChannelSpec, bg: BackgroundModel) -> float:
    if spec.threshold is not None:
        return float(spec.threshold)
    return max(spec.auto_threshold_sigma, spec.min_snr) * bg.noise_sigma


def _measure_channel(
    image: np.ndarray,
    cells: Sequence[DetectedCell],
    cell_mask: np.ndarray,
    bg: BackgroundModel,
    threshold: float,
    local_weight: float,
) -> List[ChannelMeasurement]:
    sigma = bg.noise_sigma
    out: List[ChannelMeasurement] = []
    for c in cells:
        r = max(_effective_radius_px(c), 1.0)
        win = _disk_window(c.x, c.y, r * RING_OUTER, image.shape)
        core = np.empty(0)
        if win is not None:
            sl, d2 = win
            patch = image[sl].astype(np.float32)
            core = patch[d2 <= (INTERIOR_RADIUS * r) ** 2]
        if core.size == 0:  # center lies outside the image
            out.append(ChannelMeasurement(0.0, 0.0, 0.0, bg.level, bg.level, 0.0, 0.0, False))
            continue
        fld = float(np.median(bg.field[sl]))
        ring = (d2 >= (RING_INNER * r) ** 2) & (d2 <= (RING_OUTER * r) ** 2)
        ring_free = ring & ~cell_mask[sl]
        ring_vals = patch[ring_free] if ring_free.sum() >= 20 else patch[ring]
        ring_bg = float(np.median(ring_vals)) if ring_vals.size else fld

        ring_low = _low_level(ring_vals, sigma) if ring_vals.size else fld
        local = float(np.clip(ring_low, fld - 3.0 * sigma, fld + sigma))
        background = (1.0 - local_weight) * bg.level + local_weight * local
        raw = float(core.mean())
        signal = raw - background
        out.append(
            ChannelMeasurement(
                raw_mean=raw,
                signal=signal,
                peak_signal=float(np.percentile(core, 95)) - background,
                background=background,
                ring_background=ring_bg,
                snr=signal / sigma,
                local_snr=(raw - ring_bg) / sigma,
                is_positive=bool(signal > threshold),
            )
        )
    return out


def _phenotype(positive: Sequence[str]) -> str:
    if not positive:
        return "negative"
    if len(positive) == 1:
        return f"{positive[0]}+ only"
    suffix = {2: "double", 3: "triple"}.get(len(positive), "multi")
    return "".join(f"{n}+" for n in positive) + f" {suffix} positive"


def _histogram(values: np.ndarray, threshold: float) -> IntensityHistogram:
    lo = min(0.0, float(values.min())) if values.size else 0.0
    hi = max(threshold * 1.5, float(values.max()) if values.size else 0.0, lo + 1e-6)
    counts, edges = np.histogram(values, bins=HISTOGRAM_BINS, range=(lo, hi))
    return IntensityHistogram(bin_edges=[float(e) for e in edges], counts=[int(c) for c in counts])


def _percent(part: int, whole: int) -> float:
    return 100.0 * part / whole if whole else 0.0


def _summarize(
    results: Sequence[FluorescenceCellResult],
    fixed: Sequence[Mapping[str, Any]],
    cells_per_ml_per_count: Optional[float],
    mode: str,
    warnings: List[str],
) -> FluorescenceSummary:
    """Summarize the included cells. ``fixed`` holds, per channel, the fields that come from the image."""
    names = [f["name"] for f in fixed]
    counted = [r for r in results if r.is_included]
    total = len(counted)
    live = sum(r.is_live for r in counted)

    def conc(count: int) -> Optional[float]:
        return None if cells_per_ml_per_count is None else count * cells_per_ml_per_count

    channel_summaries: Dict[str, ChannelSummary] = {}
    for f in fixed:
        name = f["name"]
        meas = [r.channels[name] for r in counted]
        pos = [m for m in meas if m.is_positive]
        n_live_pos = sum(r.is_live and r.channels[name].is_positive for r in counted)
        ci_lo, ci_hi = _wilson_ci95(len(pos), total)
        live_ci_lo, live_ci_hi = _wilson_ci95(n_live_pos, live)
        channel_summaries[name] = ChannelSummary(
            **f,
            positive_count=len(pos),
            positive_percent=_percent(len(pos), total),
            positive_live_count=n_live_pos,
            live_positive_percent=_percent(n_live_pos, live),
            positive_concentration_per_ml=conc(len(pos)),
            mean_intensity=float(np.mean([m.signal for m in pos])) if pos else 0.0,
            median_intensity=float(np.median([m.signal for m in pos])) if pos else 0.0,
            mean_snr=float(np.mean([m.snr for m in pos])) if pos else 0.0,
            median_snr=float(np.median([m.snr for m in pos])) if pos else 0.0,
            histogram=_histogram(np.array([m.signal for m in meas]), f["threshold"]),
            percent_ci95_low=ci_lo,
            percent_ci95_high=ci_hi,
            live_percent_ci95_low=live_ci_lo,
            live_percent_ci95_high=live_ci_hi,
        )

    coexpression: List[CoexpressionClass] = []
    if len(names) >= 2:
        by_label = Counter(r.phenotype for r in counted)
        combos = [[n for b, n in enumerate(names) if bits >> b & 1] for bits in range(2 ** len(names))]
        # Single positives first, then doubles/triples, with the negative class last
        for combo in sorted(combos, key=lambda c: len(c) or MAX_CHANNELS + 1):
            n = by_label[_phenotype(combo)]
            c_lo, c_hi = _wilson_ci95(n, total)
            coexpression.append(
                CoexpressionClass(
                    _phenotype(combo),
                    combo,
                    n,
                    _percent(n, total),
                    conc(n),
                    percent_ci95_low=c_lo,
                    percent_ci95_high=c_hi,
                )
            )

    aopi_summary: Optional[AOPIViabilitySummary] = None
    ch_names = set(channel_summaries.keys())
    if "AO" in ch_names and "PI" in ch_names:
        aopi_summary = summarize_aopi_viability(results, cells_per_ml_per_count, "AO", "PI")

    return FluorescenceSummary(
        mode=mode,
        total_count=total,
        live_count=live,
        total_concentration_per_ml=conc(total),
        channels=channel_summaries,
        coexpression=coexpression,
        warnings=warnings,
        aopi=aopi_summary,
    )


def regate_and_summarize(
    results: Sequence[FluorescenceCellResult],
    summary: FluorescenceSummary,
    thresholds: Optional[Mapping[str, float]] = None,
) -> FluorescenceSummary:
    """Re-call every cell from its current ``signal`` and return a new summary.

    Updates ``is_positive``, ``snr`` and ``phenotype`` in place. Channels missing from ``thresholds``
    keep the threshold in ``summary``. ``raw_mean``, ``peak_signal`` and ``local_snr`` describe the
    pixels, so they stay as measured.
    """
    fixed = []
    for name, ch in summary.channels.items():
        info = {
            k: getattr(ch, k)
            for k in ("name", "color", "threshold", "threshold_is_auto", "background_level", "noise_sigma",
                      "saturated_pixel_fraction")
        }  # fmt: skip
        if thresholds is not None and name in thresholds:
            info.update(threshold=float(thresholds[name]), threshold_is_auto=False)
        fixed.append(info)
    for r in results:
        for info in fixed:
            m = r.channels[info["name"]]
            m.snr = m.signal / info["noise_sigma"]
            m.is_positive = bool(m.signal > info["threshold"])
        r.phenotype = _phenotype(r.positive_channels)

    per_count: Optional[float] = None
    if summary.total_concentration_per_ml is not None and summary.total_count:
        per_count = summary.total_concentration_per_ml / summary.total_count
    elif summary.total_concentration_per_ml is not None and not any(r.is_included for r in results):
        per_count = 0.0
    return _summarize(results, fixed, per_count, summary.mode, list(summary.warnings))


def _score_cells(
    channels: Sequence[Tuple[FluorescenceChannelSpec, np.ndarray]],
    cells: Sequence[DetectedCell],
    cells_per_ml_per_count: Optional[float],
    mode: str,
    warnings: List[str],
) -> Tuple[List[FluorescenceCellResult], FluorescenceSummary]:
    """Measure and classify every cell, then summarize the included ones."""
    shape = channels[0][1].shape
    mask = _cell_mask(cells, shape, CELL_MASK_RADIUS)
    radii = [_effective_radius_px(c) for c in cells]
    radius = float(np.median(radii)) if radii else max(4.0, min(shape) / 100.0)
    free_fraction = 1.0 - float(mask.mean())
    if free_fraction < WARN_FREE_FRACTION:
        warnings.append(
            f"Crowded field: only {free_fraction:.1%} of pixels are clear of cells, so background and "
            "thresholds are less certain; consider diluting the sample"
        )

    n_outside = sum(not (0 <= c.x < shape[1] and 0 <= c.y < shape[0]) for c in cells)
    if n_outside:
        warnings.append(f"{n_outside} cells lie outside the fluorescence image; check channel alignment")

    measured: Dict[str, List[ChannelMeasurement]] = {}
    fixed: List[Dict[str, Any]] = []
    for spec, img in channels:
        bg = estimate_background(img, radius, mask)
        thr = _threshold(spec, bg)
        if spec.threshold is None and thr <= 0.0:
            warnings.append(f"{spec.name}: auto threshold is {thr:g}, so background would count as positive")
        weight = LOCAL_BACKGROUND_WEIGHT
        shading = float(np.percentile(bg.field, 98)) - bg.level
        if shading > max(spec.auto_threshold_sigma, spec.min_snr) * bg.noise_sigma:
            weight = 1.0  # shading alone could pass the threshold, so rely on local background
            warnings.append(f"{spec.name}: strong uneven illumination; using local background only")
        measured[spec.name] = _measure_channel(img, cells, mask, bg, thr, weight)
        saturated = float(np.mean(img == np.iinfo(img.dtype).max)) if img.dtype.kind in "iu" else 0.0
        if saturated > 0.01:
            warnings.append(f"{spec.name}: {saturated:.1%} of pixels are saturated; intensities are clipped")
        fixed.append(
            dict(
                name=spec.name,
                color=spec.color,
                threshold=thr,
                threshold_is_auto=spec.threshold is None,
                background_level=bg.level,
                noise_sigma=bg.noise_sigma,
                saturated_pixel_fraction=saturated,
            )
        )

    names = [spec.name for spec, _ in channels]
    results = []
    for i, c in enumerate(cells):
        per_channel = {n: measured[n][i] for n in names}
        results.append(
            FluorescenceCellResult(
                cell_id=c.id,
                x=c.x,
                y=c.y,
                radius_px=c.radius_px,
                is_live=c.is_live,
                is_included=c.is_included,
                channels=per_channel,
                phenotype=_phenotype([n for n in names if per_channel[n].is_positive]),
            )
        )

    return results, _summarize(results, fixed, cells_per_ml_per_count, mode, warnings)


# ---- Mode A: brightfield + fluorescence ----


def analyze_brightfield_fluorescence(
    brightfield: Optional[Union[Image.Image, str, bytes, AnalysisResult]],
    channels: ChannelInput,
    cells: Optional[Sequence[DetectedCell]] = None,
    params: Optional[DetectionParams] = None,
    cells_per_ml_per_count: Optional[float] = None,
) -> FluorescenceAnalysisResult:
    """Score brightfield cells in 1-3 fluorescence channels aligned to the brightfield image.

    ``brightfield`` is an image, an existing ``AnalysisResult``, or None when ``cells`` is given.
    ``cells`` overrides detection. Counts and percentages cover cells with ``is_included`` set, i.e.
    the same cells the hemocytometer count uses.

    ``cells_per_ml_per_count`` converts one counted cell to cells/mL. By default it follows the
    brightfield count; with bare ``cells`` and no factor, concentrations are None.
    """
    t0 = time.perf_counter()
    loaded = _resolve_channels(channels)
    shape = loaded[0][1].shape
    warnings: List[str] = []

    bf_result: Optional[AnalysisResult] = None
    if isinstance(brightfield, AnalysisResult):
        bf_result = brightfield
    elif cells is None:
        if brightfield is None:
            raise ValueError("Provide a brightfield image, an AnalysisResult, or cells")
        bf_result = CellDetector.analyze_image(brightfield, params=params)
    if bf_result is not None and (bf_result.image_height, bf_result.image_width) != shape:
        raise ValueError(
            f"Brightfield is {bf_result.image_width}x{bf_result.image_height} px but fluorescence is "
            f"{shape[1]}x{shape[0]} px; channels must be aligned"
        )
    if cells is None:
        cells = bf_result.cells
        if cells_per_ml_per_count is None and bf_result.summary.included_total > 0:
            s = bf_result.summary
            cells_per_ml_per_count = s.concentration_per_ml / s.included_total
    t1 = time.perf_counter()

    if not cells:
        warnings.append("No cells were detected in brightfield")
    elif not any(c.is_included for c in cells):
        warnings.append("No detected cells fall inside the counted grid squares")
    results, summary = _score_cells(
        loaded, cells, cells_per_ml_per_count, "brightfield_fluorescence", warnings
    )
    t2 = time.perf_counter()
    return FluorescenceAnalysisResult(
        image_width=shape[1],
        image_height=shape[0],
        cells=list(cells),
        cell_results=results,
        summary=summary,
        brightfield=bf_result,
        timings_ms={
            "cell_detection": round((t1 - t0) * 1000.0, 2),
            "fluorescence": round((t2 - t1) * 1000.0, 2),
            "total": round((t2 - t0) * 1000.0, 2),
        },
    )


# ---- Mode B: fluorescence only ----


def _roundness(mask: np.ndarray) -> float:
    """Area relative to a disk as wide as the mask: 1 for a disk, 0.5-0.75 for a touching pair."""
    extent = max(np.ptp(np.flatnonzero(mask.any(axis=0))), np.ptp(np.flatnonzero(mask.any(axis=1)))) + 1
    return float(mask.sum()) / (np.pi / 4.0 * extent**2)


def _typical_radius(smooth: np.ndarray, components: np.ndarray, min_r: float, max_r: float) -> float:
    """Median half-maximum radius of isolated round blobs (geometric mid-range if there are too few)."""
    radii = []
    for idx, sl in enumerate(ndimage.find_objects(components), start=1):
        region = components[sl] == idx
        if region.sum() < np.pi * (0.8 * min_r) ** 2:
            continue
        values = smooth[sl]
        body = region & (values > 0.5 * np.percentile(values[region], 95))
        area = float(body.sum())
        radius = float(np.sqrt(area / np.pi))
        if _roundness(body) > 0.8 and min_r <= radius <= max_r:
            radii.append(radius)
    if len(radii) < 5:
        return float(np.sqrt(min_r * max_r))
    return float(np.median(radii))


def _detect_fluorescent_cells(
    snr: np.ndarray, sigma_threshold: float, params: DetectionParams, px_per_um: float
) -> List[DetectedCell]:
    """Segment blobs in a background-subtracted image given in noise units."""
    min_r = max(1.5, params.min_cell_diameter_um * 0.5 * px_per_um)
    max_r = max(min_r * 1.5, params.max_cell_diameter_um * 0.5 * px_per_um)
    smooth = ndimage.gaussian_filter(snr, max(0.7, min_r * 0.35))
    foreground = ndimage.binary_opening(smooth > sigma_threshold, iterations=1)
    if not foreground.any():
        return []

    components, _ = ndimage.label(foreground)
    if params.split_clumps:
        typical_r = _typical_radius(smooth, components, min_r, max_r)
        # Seeds are LoG peaks at the sample's own cell size: larger scales fuse touching cells and
        # smaller ones split textured cells. The log keeps a dim cell next to a bright one visible.
        compressed = np.log1p(np.clip(smooth, 0.0, None))
        response = np.max(
            [
                -(s * s) * ndimage.gaussian_laplace(compressed, s, truncate=3.0)
                for s in (SEED_SCALES[0] * typical_r, SEED_SCALES[1] * typical_r)
            ],
            axis=0,
        )
        footprint = 2 * max(2, int(round(typical_r * SEED_SPACING))) + 1
        peaks = (
            (response == ndimage.maximum_filter(response, size=footprint))
            & foreground
            & (response > SEED_MIN_RESPONSE)
        )
        markers, _ = ndimage.label(peaks, structure=np.ones((3, 3)))
        # A wide saturated cell has several peaks on its flat top. If the whole blob is round and
        # cell-sized it is one cell. The full foreground is tested, so a dim neighbor still counts.
        for idx, sl in enumerate(ndimage.find_objects(components), start=1):
            region = components[sl] == idx
            seeds = np.unique(markers[sl][region])
            if len(seeds) <= 2 or _roundness(region) <= 0.85:  # background label + one seed
                continue
            values = smooth[sl]
            half_max = region & (values > 0.5 * np.percentile(values[region], 95))
            if np.sqrt(half_max.sum() / np.pi) <= max_r:
                markers[sl][region & (markers[sl] > 0)] = seeds[-1]
        labels = watershed(-response, markers, mask=foreground)
    else:
        labels = components

    cells: List[DetectedCell] = []
    pieces_per_component: Counter = Counter()
    component_of: List[int] = []
    for idx, sl in enumerate(ndimage.find_objects(labels), start=1):
        if sl is None:
            continue
        region = labels[sl] == idx
        values = smooth[sl]
        # Trim optical glow: keep pixels above 35% of this cell's own peak
        body = region & (values > 0.35 * np.percentile(values[region], 95))
        parts, n_parts = ndimage.label(body)
        if n_parts == 0:
            continue
        if n_parts > 1:
            body = parts == 1 + int(np.argmax(np.bincount(parts.ravel())[1:]))
        body = ndimage.binary_fill_holes(body)
        area = float(body.sum())
        radius = float(np.sqrt(area / np.pi))
        if not min_r * 0.8 <= radius <= max_r * 1.2:
            continue
        prop = regionprops(body.astype(np.uint8))[0]
        perimeter = max(prop.perimeter, 1e-6)
        circularity = float(min(1.0, 4.0 * np.pi * area / perimeter**2))
        aspect = prop.axis_major_length / max(prop.axis_minor_length, 1e-6)
        if (
            circularity < params.min_circularity
            or prop.solidity < params.min_solidity
            or aspect > params.max_aspect_ratio
        ):
            continue
        cy, cx = prop.centroid
        mean_snr = float(values[body].mean())
        component = int(components[sl][region][0])
        pieces_per_component[component] += 1
        component_of.append(component)
        cells.append(
            DetectedCell(
                id=len(cells) + 1,
                x=float(sl[1].start + cx),
                y=float(sl[0].start + cy),
                radius_px=radius,
                diameter_um=2.0 * radius / px_per_um,
                area_px=area,
                circularity=circularity,
                solidity=float(prop.solidity),
                is_live=True,
                confidence=float(np.clip(mean_snr / (mean_snr + sigma_threshold), 0.0, 1.0)),
                core_contrast=mean_snr,
            )
        )
    for cell, component in zip(cells, component_of):
        cell.was_clump_split = pieces_per_component[component] > 1
    return cells


def analyze_fluorescence_only(
    channels: ChannelInput,
    params: Optional[DetectionParams] = None,
    px_per_micron: Optional[float] = None,
    detection_channel: Optional[str] = None,
    cells_per_ml_per_count: Optional[float] = None,
) -> FluorescenceAnalysisResult:
    """Count cells or nuclei directly from 1-3 fluorescence channels.

    Cells are segmented in ``detection_channel`` (e.g. a nuclear stain) or, by default, in the
    per-pixel maximum over all channels. Concentration needs ``px_per_micron`` (volume = field area x
    chamber depth, times ``params.dilution_factor``) or ``cells_per_ml_per_count``; else it is None.

    Unlabeled cells are invisible here, so percentages are relative to detected fluorescent objects.
    """
    t0 = time.perf_counter()
    p = params or DetectionParams()
    loaded = _resolve_channels(channels)
    h, w = loaded[0][1].shape
    warnings: List[str] = []

    scale = px_per_micron if px_per_micron is not None else p.manual_px_per_micron
    if scale is None:
        warnings.append("No px_per_micron given: sizes are in pixels and concentration needs calibration")
    elif scale <= 0:
        raise ValueError("px_per_micron must be positive")
    elif cells_per_ml_per_count is None:
        volume_ml = (w / scale / 1000.0) * (h / scale / 1000.0) * p.effective_depth_mm / 1000.0
        cells_per_ml_per_count = p.dilution_factor / volume_ml
    px_per_um = scale if scale is not None else 1.0

    names = [spec.name for spec, _ in loaded]
    if detection_channel is None:
        detect_in = loaded
        warnings.append(
            "Percentages are relative to detected fluorescent objects; unlabeled cells are not counted"
        )
    else:
        wanted = channel_preset(detection_channel).name
        detect_in = [(spec, img) for spec, img in loaded if spec.name in (wanted, detection_channel)]
        if not detect_in:
            raise ValueError(f"detection_channel {detection_channel!r} is not one of {names}")

    typical_r = 0.25 * (p.min_cell_diameter_um + p.max_cell_diameter_um) * px_per_um
    relative: List[np.ndarray] = []
    for spec, img in detect_in:
        bg = estimate_background(img, typical_r)
        # Express each channel relative to its own threshold so channels can be merged
        relative.append((img.astype(np.float32) - bg.field) / max(_threshold(spec, bg), 1e-9))
    reference = max(max(s.auto_threshold_sigma, s.min_snr) for s, _ in detect_in)
    cells = _detect_fluorescent_cells(np.max(relative, axis=0) * reference, reference, p, px_per_um)
    t1 = time.perf_counter()

    if not cells:
        warnings.append("No fluorescent cells were detected")
    results, summary = _score_cells(loaded, cells, cells_per_ml_per_count, "fluorescence_only", warnings)
    t2 = time.perf_counter()
    return FluorescenceAnalysisResult(
        image_width=w,
        image_height=h,
        cells=cells,
        cell_results=results,
        summary=summary,
        timings_ms={
            "cell_detection": round((t1 - t0) * 1000.0, 2),
            "fluorescence": round((t2 - t1) * 1000.0, 2),
            "total": round((t2 - t0) * 1000.0, 2),
        },
    )


# ---- Synthetic data ----


@dataclass
class SyntheticFluorescentCell:
    x: float
    y: float
    radius_px: float
    positive_channels: List[str]
    is_clumped: bool = False


@dataclass
class SyntheticFluorescence:
    """Aligned brightfield and fluorescence images with ground truth."""

    brightfield: Image.Image
    channels: Dict[str, np.ndarray]
    ground_truth: List[SyntheticFluorescentCell]
    px_per_micron: float

    def detected_cells(self) -> List[DetectedCell]:
        """Ground-truth cells as ``DetectedCell`` input for ``analyze_brightfield_fluorescence``."""
        return [
            DetectedCell(
                id=i,
                x=c.x,
                y=c.y,
                radius_px=c.radius_px,
                diameter_um=2.0 * c.radius_px / self.px_per_micron,
                area_px=float(np.pi * c.radius_px**2),
                circularity=1.0,
                solidity=1.0,
                is_live=True,
                confidence=1.0,
            )
            for i, c in enumerate(self.ground_truth, start=1)
        ]


def generate_synthetic_fluorescence(
    channels: Sequence[str] = ("GFP", "RFP"),
    phenotype_counts: Optional[Mapping[Tuple[str, ...], int]] = None,
    clump_pairs: int = 6,
    width: int = 900,
    height: int = 700,
    px_per_micron: float = 1.147,
    cell_diameter_um_range: Tuple[float, float] = (12.0, 18.0),
    background: float = 45.0,
    signal_range: Tuple[float, float] = (25.0, 140.0),
    autofluorescence: float = 2.5,
    shading: float = 0.12,
    noise_scale: float = 0.38,
    num_debris: int = 6,
    bit_depth: int = 8,
    seed: int = 7,
) -> SyntheticFluorescence:
    """Render aligned brightfield + fluorescence images with known phenotypes.

    ``phenotype_counts`` maps the positive channels of a cell to a count, e.g.
    ``{("GFP",): 20, ("GFP", "RFP"): 10, (): 30}``. ``clump_pairs`` of the cells touch a neighbor.
    Default levels follow Countess 3 FL images: 8-bit, noise = ``noise_scale * sqrt(level)``, dim
    autofluorescence in negative cells, ~10% shading. For 16-bit output, levels are scaled by 257.
    """
    if bit_depth not in (8, 16):
        raise ValueError("bit_depth must be 8 or 16")
    if phenotype_counts is None:
        singles = {(name,): 15 for name in channels}
        phenotype_counts = {(): 25, **singles}
        if len(channels) >= 2:
            phenotype_counts[tuple(channels[:2])] = 10
    unknown = {n for combo in phenotype_counts for n in combo} - set(channels)
    if unknown:
        raise ValueError(f"phenotype_counts uses unknown channels: {sorted(unknown)}")

    rng = np.random.default_rng(seed)
    phenotypes = [list(combo) for combo, n in phenotype_counts.items() for _ in range(n)]
    phenotypes = [phenotypes[i] for i in rng.permutation(len(phenotypes))]
    r_lo, r_hi = (0.5 * d * px_per_micron for d in cell_diameter_um_range)

    truth: List[SyntheticFluorescentCell] = []

    def is_free(x: float, y: float, r: float, ignore: Optional[SyntheticFluorescentCell] = None) -> bool:
        inside = 2 * r < x < width - 2 * r and 2 * r < y < height - 2 * r
        return inside and all(
            c is ignore or np.hypot(c.x - x, c.y - y) > 1.6 * (c.radius_px + r) for c in truth
        )

    for i, positive in enumerate(phenotypes):
        partner = truth[-1] if i % 2 == 1 and i // 2 < clump_pairs else None
        for _ in range(4000):
            r = rng.uniform(r_lo, r_hi)
            if partner is None:
                x, y = rng.uniform(0, width), rng.uniform(0, height)
            else:
                angle = rng.uniform(0, 2 * np.pi)
                gap = 0.95 * (r + partner.radius_px)
                x, y = partner.x + gap * np.cos(angle), partner.y + gap * np.sin(angle)
            if is_free(x, y, r, ignore=partner):
                break
        else:
            raise ValueError("Too many cells for the image size")
        if partner is not None:
            partner.is_clumped = True
        truth.append(SyntheticFluorescentCell(x, y, r, positive, is_clumped=partner is not None))

    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    radial = ((xx / width - 0.5) ** 2 + (yy / height - 0.5) ** 2) / 0.5
    illumination = 1.0 + shading * (0.5 - radial)

    def disk(x: float, y: float, r: float, softness: float) -> np.ndarray:
        distance = np.hypot(xx - x, yy - y)
        return 1.0 / (1.0 + np.exp(np.clip((distance - r) / softness, -40.0, 40.0)))

    masks = [disk(c.x, c.y, c.radius_px, 1.1) for c in truth]
    images: Dict[str, np.ndarray] = {}
    for name in channels:
        img = np.full((height, width), background, dtype=np.float32)
        for c, m in zip(truth, masks):
            is_positive = name in c.positive_channels
            # Log-uniform brightness, as expression levels span a wide range
            level = np.exp(rng.uniform(*np.log(signal_range))) if is_positive else autofluorescence
            img += level * m
        for _ in range(num_debris):  # small bright specks below cell size
            x, y = rng.uniform(0, width), rng.uniform(0, height)
            img += rng.uniform(20.0, 60.0) * disk(x, y, 1.2, 0.5)
        img *= illumination
        img += rng.normal(size=img.shape) * noise_scale * np.sqrt(np.maximum(img, 0.0))
        gain, top, dtype = (1.0, 255, np.uint8) if bit_depth == 8 else (257.0, 65535, np.uint16)
        images[name] = np.clip(np.round(img * gain), 0, top).astype(dtype)

    # Brightfield: refractile center with a dark rim, as CellDetector expects for live cells
    bf = np.full((height, width), 185.0, dtype=np.float32)
    for c in truth:
        distance = np.hypot(xx - c.x, yy - c.y)
        bf += 45.0 * np.exp(-((distance / (0.55 * c.radius_px)) ** 2))
        bf -= 70.0 * np.exp(-(((distance - 0.95 * c.radius_px) / (0.18 * c.radius_px)) ** 2))
    bf = bf * illumination + rng.normal(size=bf.shape) * 2.0
    gray = np.clip(np.round(bf), 0, 255).astype(np.uint8)
    return SyntheticFluorescence(
        brightfield=Image.fromarray(np.stack([gray] * 3, axis=-1)),
        channels=images,
        ground_truth=truth,
        px_per_micron=px_per_micron,
    )

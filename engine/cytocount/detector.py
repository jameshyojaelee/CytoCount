"""Multi-scale brightfield & Trypan Blue cell detector with watershed clump splitting."""

from __future__ import annotations

import math
import time
from dataclasses import replace
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.spatial import cKDTree
from skimage.segmentation import watershed

from .counting import LARGE_BLOB_SATURATED_FOV, UNEXPLAINED_SATURATED_PCT, CountingEngine
from .grid import GridAnalysis, GridDetector
from .models import (
    AnalysisResult,
    ChamberType,
    CountSummary,
    DetectionParams,
    DetectedCell,
    GridMode,
    INVERTED_CELL_WARNING,
    LARGE_AREA_WARNING,
    QualityMetrics,
    RULING_ARTIFACT_WARNING,
    SMALL_CELL_WARNING,
    WARNING_CODES,
)
from .preprocessing import (
    ImagePreprocessor,
    PreprocessedImage,
    load_image_rgb,
    perspective_warp_rgb,
    rgb_to_hsv_array,
    rgb_to_lab_array,
)


# Live-cell size and ghost rules. The two TRUE_* / OUTER_* ratios were measured on synthetic ground truth
# and real Countess 3 captures; the rest were tuned on the Countess development dates.
TRUE_TO_OUTER_RADIUS = 0.84      # cell radius / radius where the dark rim has half recovered
OUTER_TO_RING_MAX = 1.5          # typical value 1.3; larger means the profile ran into a neighbor
GHOST_CENTER_DIST = 0.7          # outer radii: a weaker hit this close is a second hit on the same cell
GHOST_FAINT_DIST = 2.0           # outer radii: a hit this close ...
GHOST_FAINT_RATIO = 0.3          # ... with less than this fraction of the contrast is a halo artifact
NEUTRAL_RING_LAB_B = -2.0        # the dark ring of a live cell is above this; a gap between dead cells has a blue ring
INSIDE_DIST = 0.8                # outer radii: a dark hit this close is centered inside the live cell itself
FRINGE_MIRROR = 0.35             # b* on the opposite side of the live cell, relative to the hit, that marks a fringe
DARK_GHOST_DIST = 1.5            # outer radii: unstained dark hits this close are pieces of the rim
FRINGE_LAB_B = -12.0             # stained hits within 1 outer radius of a live cell and paler than this are color fringes

# Finding cells always uses the default stain thresholds, so the user's thresholds only decide live or dead.
STAIN_DEFAULTS = DetectionParams()
STAINED_SECTORS = 6              # of 8: stain surrounds a dead cell, but fringes and neighbors are one-sided

# Whole-cell decision for photos of a ruled chamber. Through an eyepiece cells are textured and lit from one side, so
# one cell gives several hits: granules, a highlight on one side and a shaded, often blue rim on the other. Lines, dirt
# and shadows give hits as well. Every peak of the blurred deviation from the background stands for one object, judged
# on all of its area. Contrasts are relative to a background of 1; values measured on phone photos of HEK293 cells.
BODY_BLUR_UM = 4.0
BODY_CORE_UM = 5.5               # disc inside a cell ...
BODY_UM = 8.0                    # ... disc around one ...
BODY_RING_UM = (11.0, 15.5)      # ... and the background next to it
BODY_SCALE_RANGE = (0.65, 1.8)   # all of these grow with the expected cell diameter, within these limits
BODY_PEAK_MIN = 0.075            # blurred deviation of the faintest stained cells
LIVE_PEAK_MIN = 0.095
LIVE_RANGE = 0.16                # bright part minus dark rim of a live cell; dirt out of focus is smooth
LIVE_RIM = -0.045                # a live cell has a dark rim (10th percentile), glare on a ruling does not
LIVE_BRIGHT = 0.05               # ... and a bright part (95th percentile)
SOLID_BRIGHT = 0.15              # a large live cell fills the disc with light and hides its rim ...
SOLID_PEAK = 0.14                # ... if its deviation is this strong, on a ruling with SOLID_EXCESS to spare
SOLID_EXCESS = 0.10
STAIN_BLUE = 0.03                # mean blue excess of a stained disc over its surroundings, at the default thresholds
STAIN_DARK = -0.04               # stain absorbs light
STAIN_TEXTURE_MAX = 0.17
PALE_BLUE = 0.022                # faint stain: pale discs, often slightly out of focus, found on the blue channel alone
PALE_DARK = -0.03
PALE_BLUE_SHARE = 0.35           # ... and they are blue rather than just dim: excess relative to the loss of light
PALE_TEXTURE_MAX = 0.04          # ... and smooth, unless the stain is at least PALE_CLEAR
PALE_CLEAR = 0.045
FULL_CONTRAST_PX = 7.5           # cells smaller than this (working px) lose contrast to blur, down to half of it
SMALL_CELL_UM = 11.0             # hits beside the whole cells can be a second population of cells smaller than this ...
SMALL_CELL_CONTRAST = 0.6        # ... if they are this strong relative to the hits inside whole cells; halos are not ...
SMALL_CELL_CONTRAST_MIN = 0.15   # ... and in any case this strong
SMALL_CELLS_MIN = 20             # ... and there are at least this many
SMALL_CELLS_RATIO = 1.0          # ... and as many as whole cells, unless cells this small are expected ...
SMALL_CELLS_RATIO_FREE = 2.5     # ... or this many times more without a grid, where halos alone reach 1.4
FOOTPRINT_REACH = 1.25           # a whole cell accounts for everything within this many of its radii
FRAGMENT_MIN_CELLS = 8           # without a grid, hits are fragments of cells if there are at least this many whole cells ...
FRAGMENT_SHARE = 0.13            # ... and more than this share of them holds several hits, or as many weak hits lie beside
MAX_HIT_FILL = 0.4               # ... them as there are cells. On a carpet that covers this much, close hits are neighbors
SEPARATE_UM = 8.0                # hits at least this far apart, and ...
SEPARATE_FREE_UM = 11.0          # ... (further in a view without a grid, where the rim of one cell is resolved on all sides) ...
SEPARATE_RADII = 0.8             # ... at least this fraction of the sum of their radii, can be two cells
CLUMP_ASPECT = 1.35              # a single cell is rounder than this
CLEAN_HIT_RATIO = 1.3            # hits per whole cell up to which every hit is taken as a cell of its own
ON_RULING = 0.3                  # share of an object on ruling bands from which it has to outdo the ruling itself ...
DARK_REMNANT = 0.25              # dark without stain on a ruling: what is left of a crossing, not a cell
RULING_EXCESS = 0.06             # ... by this much, compared with the same line one to three squares away

# Objects that are not cells
FOREIGN_DARK = 0.11              # darker or bluer than the background by this much
FOREIGN_GAP_UM = 3.0             # hits with their center this close to one are pieces of it
FIBER_ASPECT = 2.35              # lint is longer than this many widths ...
FIBER_MIN_LENGTH_UM = 30.0
FIBER_MAX_WIDTH_UM = 24.0
LARGE_AREA_DARK = 0.8            # precipitate and dense clumps: brightness relative to that part of the view,
LARGE_AREA_CONTRAST = 0.7        # ... and to what is right around them,
LARGE_AREA_PROBE_UM = 9.0        # ... half the width of the narrowest part that counts,
LARGE_AREA_MARGIN_UM = 15.0      # ... how far around them nothing is counted,
LARGE_AREA_CELLS = 10.0          # ... and the size: larger than this many of the largest cells
ON_RULING_SHARE = 0.35           # share of the counted cells on rulings from which they may be ruling artifacts
ON_RULING_MIN_CELLS = 12
MIN_INVERTED_CELLS = 8           # dark cells with a bright halo from which the photo counts as inverted ...
INVERTED_SHARE = 0.15            # ... if they are more than this share of all cells
MIN_UNIFORMITY = 0.65            # illumination below this is reported as uneven
FOCUS_FAIL_SHARE = 0.4           # a focus score below this share of the soft limit fails: 10 of 25

# Crowding, measured without counting: how much of the view shows something, and how much of that no cell explains
TILE_UM = 5.0
TILE_CONTRAST = 0.07             # a tile shows something if its mean is this far off the background, or its texture ...
TILE_NOISE = 5.0                 # ... (standard deviation) is this strong, and at least this many times the noise
TILE_RIM_UM = 25.0               # an eyepiece view fades out toward its rim, which looks like contrast
TILE_BACKGROUND = 6.0            # tiles over which the background of smooth glass is averaged
TILE_REACH = 1.25                # a cell explains everything within this many of its outer radii
TILE_SHARE = 0.25                # ... that is, the tiles it covers by at least this share

# Small cells: below about 7 working px the bright core of a live cell blurs away, but stain stays visible
HIGH_RES_DIM = 2048
MIN_WORKING_DIAMETER_PX = 6.5    # if the smallest accepted cell is below this, work at up to HIGH_RES_DIM ...
TUNED_PX_PER_UM = 0.57           # ... but no finer than the Countess tuning scale: 1.6x finer added 15% ghosts there
SMALL_CELL_PX = 6.5              # expected cell diameter (working px) below which live cells may look dead ...
MIN_VIABILITY_PX = 5.5           # ... and below which viability is not reported at all
SMALL_NUCLEI_WARNING = "Nuclei are very small at this magnification (<6.5 px); some may be missed. Use a higher magnification."
TYPICAL_CELL_UM = 12.0           # expected size when nothing was detected

MAX_SPREAD_TO_NOISE = 1.5        # uneven light and a few cells spread a view of bare noise by up to about this much
MIN_NOISE = 0.012                # noise of the flat-fielded brightness is never taken as less than this

# Images without usable color
GRAY_SPREAD = 4.0 / 255.0        # 99th percentile of max - min over the raw channels
MONO_CHROMA = 0.02               # 95th percentile of max - min after white balance
SATURATED = 0.94                 # raw level (slightly blurred) above which a pixel's color is false
DARK_CHANNEL = 0.06              # a channel with a darker background holds no usable signal
CLEAR_TINT_RATIO = 0.87          # darkest / brightest channel of the background: above this it is lamp color, not a filter
LAMP_GREEN = (0.15, 0.65)        # green of a halogen lamp, on the log scale from red (0) to blue (1)
COPY_SPREAD = 2.0 / 255.0       # rounding error between the channels of a gray image with a tint
DEEP_TINT_RATIO = 0.5            # ... and below this the weak channels are too noisy to judge stain at all


class CellDetector:
    """Classical, deterministic, physics-grounded hemocytometer cell detector."""

    @staticmethod
    def analyze_image(
        source: Image.Image | str | bytes,
        params: Optional[DetectionParams] = None,
        corners: Optional[List[Tuple[float, float]]] = None,
        roi: Optional[Tuple[float, float, float, float]] = None,
        return_debug_layers: bool = False,
    ) -> AnalysisResult:
        t_start = time.perf_counter()
        p = params or DetectionParams()
        timings: Dict[str, float] = {}

        # 1) Load & normalize EXIF orientation
        t0 = time.perf_counter()
        img = load_image_rgb(source)
        if corners and len(corners) == 4:
            img = perspective_warp_rgb(img, corners)
        elif roi is not None:
            x, y, rw, rh = roi
            x0 = max(0, int(round(x)))
            y0 = max(0, int(round(y)))
            x1 = min(img.width, int(round(x + rw)))
            y1 = min(img.height, int(round(y + rh)))
            if x1 - x0 >= 32 and y1 - y0 >= 32:
                img = img.crop((x0, y0, x1, y1))
        timings["load_and_crop"] = round((time.perf_counter() - t0) * 1000.0, 2)

        # 2) Preprocess (FOV vignette, flat-fielding, focus/glare QC) and 3) grid detection & calibration
        prep, grid = CellDetector._prepare(img, p, timings)

        # 4) Cell detection + clump splitting + viability classification
        t0 = time.perf_counter()
        cells, debug_layers = CellDetector._detect_cells(
            prep=prep,
            grid=grid,
            params=p,
            return_debug_layers=return_debug_layers,
            img=img,
        )
        if p.enable_bokeh_filter and cells:
            from .refiner import filter_bokeh_cells

            cells, _ = filter_bokeh_cells(cells)
            for idx, cell in enumerate(cells):
                cell.id = idx + 1
        timings["cell_detection"] = round((time.perf_counter() - t0) * 1000.0, 2)

        # 5) Hemocytometer counting & QC
        t0 = time.perf_counter()
        has_color = CellDetector._shows_stain_color(img, prep, cells)
        if not has_color:
            for cell in cells:
                # Drop the camera tint, so a later recount from these cells also finds no color
                cell.is_live = True
                cell.hue = cell.saturation = cell.lab_a = cell.lab_b = 0.0
        nuclei = p.stain_semantics == "stained_is_target"
        if nuclei:
            for cell in cells:
                cell.is_live = True  # stained or not, every nucleus is a target; its color stays on record
        cell_px = p.expected_diameter_um * grid.calibration.px_per_micron * prep.scale_factor
        # Focus comes first: blur alone also leaves much of the view unexplained
        CountingEngine.summarize(cells, grid.calibration, p, prep.original_size, has_color)  # marks the counted cells
        prep.focus_score = CellDetector._focus(prep, grid, cells)
        in_focus = prep.focus_score >= p.min_focus_score * FOCUS_FAIL_SHARE
        occupied_pct, unexplained_pct = getattr(grid, "foreground_pct", (None, None)) if in_focus else (None, None)

        def summarize(viability_applicable: bool) -> CountSummary:
            return CountingEngine.summarize(
                cells=cells,
                calibration=grid.calibration,
                params=p if viability_applicable else replace(p, viability_applicable=False),
                image_size=prep.original_size,
                viability_available=has_color or nuclei,  # missing color says nothing about nuclei
                unexplained_pct=unexplained_pct,
                occupied_pct=occupied_pct,
            )

        summary = summarize(p.viability_applicable and not nuclei)
        if summary.viability_available:
            withheld = None
            if not in_focus:
                withheld = "the photo is too far out of focus to tell live from dead cells. Refocus and take it again."
            elif summary.range_status == "saturated":
                withheld = "the slide is too crowded to tell live from dead cells. Dilute the sample and recount."
            elif cell_px < MIN_VIABILITY_PX:
                withheld = f"cells are only {cell_px:.1f} px wide at this magnification. Use 10x or higher."
            if withheld:
                summary = summarize(False)
                summary.warnings.append(f"Viability withheld: {withheld}")
        CellDetector._add_detection_warnings(summary, prep, grid, cells, p, cell_px)
        quality = CellDetector._build_quality(prep, p, summary)
        timings["counting"] = round((time.perf_counter() - t0) * 1000.0, 2)
        timings["total"] = round((time.perf_counter() - t_start) * 1000.0, 2)

        return AnalysisResult(
            image_width=prep.original_size[0],
            image_height=prep.original_size[1],
            cells=cells,
            calibration=grid.calibration,
            quality=quality,
            summary=summary,
            params=p,
            timings_ms=timings,
            debug_layers=debug_layers if return_debug_layers else {},
        )

    @staticmethod
    def _add_detection_warnings(
        summary: CountSummary,
        prep: PreprocessedImage,
        grid: GridAnalysis,
        cells: List[DetectedCell],
        params: DetectionParams,
        cell_px: float,
    ) -> None:
        """Doubts about the detections themselves, as text for the user and as codes shared by all engines."""

        def warn(code: str, text: str) -> None:
            summary.warnings.append(text)
            if code not in summary.warning_codes:
                summary.warning_codes.append(code)

        if params.grid_mode != GridMode.FREE_FOV:
            on_rulings = CellDetector._share_on_rulings(cells, prep, grid)
            if on_rulings:
                warn(WARNING_CODES.RULING_ARTIFACTS, (
                    f"{RULING_ARTIFACT_WARNING} ({on_rulings * 100:.0f}%); they may be pieces of the ruling and not cells. "
                    "Check the marked photo."
                ))
            if grid.large_areas:
                warn(WARNING_CODES.LARGE_AREA_IGNORED, (
                    f"{LARGE_AREA_WARNING}: {grid.large_areas} found (dye precipitate, debris or a dense clump). "
                    "Cells there are not counted; check the photo."
                ))
        if grid.inverted_cells >= MIN_INVERTED_CELLS and grid.inverted_cells > INVERTED_SHARE * len(cells):
            warn(WARNING_CODES.INVERTED_PHASE, INVERTED_CELL_WARNING)
        if cell_px < SMALL_CELL_PX:
            is_nuclei = params.stain_semantics == "stained_is_target"
            warn(WARNING_CODES.SMALL_CELL_RES, SMALL_NUCLEI_WARNING if is_nuclei else SMALL_CELL_WARNING)

    @staticmethod
    def _prepare(
        img: Image.Image, p: DetectionParams, timings: Dict[str, float]
    ) -> Tuple[PreprocessedImage, GridAnalysis]:
        """Preprocess and calibrate, at a higher working resolution when cells would be only a few pixels wide."""
        def run(max_dim: int, trial: bool = False) -> Tuple[PreprocessedImage, GridAnalysis]:
            t0 = time.perf_counter()
            prep = ImagePreprocessor.preprocess(img, max_dim=max_dim)
            t1 = time.perf_counter()
            grid = GridDetector.analyze(
                flat_luma=prep.flat_luma,
                fov_mask=prep.fov_mask,
                grid_mode=p.grid_mode,
                manual_px_per_micron=p.manual_px_per_micron,
                enable_suppression=p.enable_grid_suppression,
                auto_deskew=p.auto_deskew,
                scale_factor=prep.scale_factor,
                chamber_type=p.chamber_type,
                min_px_per_um=MIN_WORKING_DIAMETER_PX / p.min_cell_diameter_um if trial else 0.0,
            )
            t2 = time.perf_counter()
            timings["preprocess"] = round(timings.get("preprocess", 0.0) + (t1 - t0) * 1000.0, 2)
            timings["grid_detection"] = round(timings.get("grid_detection", 0.0) + (t2 - t1) * 1000.0, 2)
            return prep, grid

        if p.grid_mode == GridMode.FULL_GRID_3MM:
            return run(max(p.max_processing_dim, HIGH_RES_DIM))  # 3 mm across 2048 px is the tuning scale
        can_be_finer = min(HIGH_RES_DIM, max(img.size)) > 1.1 * p.max_processing_dim
        prep, grid = run(p.max_processing_dim, trial=can_be_finer)
        px_per_um = grid.calibration.px_per_micron * prep.scale_factor
        if p.min_cell_diameter_um * px_per_um < MIN_WORKING_DIAMETER_PX and px_per_um > 0:
            finer_dim = min(HIGH_RES_DIM, max(img.size), int(max(prep.flat_luma.shape) * TUNED_PX_PER_UM / px_per_um))
            if finer_dim > 1.1 * p.max_processing_dim:
                return run(finer_dim)
            if can_be_finer:
                return run(p.max_processing_dim)
        return prep, grid

    @staticmethod
    def _detect_cells(
        prep: PreprocessedImage,
        grid: GridAnalysis,
        params: DetectionParams,
        return_debug_layers: bool = False,
        img: Optional[Image.Image] = None,
    ) -> Tuple[List[DetectedCell], Dict[str, np.ndarray]]:
        h, w = prep.flat_luma.shape
        px_per_um_work = grid.calibration.px_per_micron * prep.scale_factor

        # Expected cell radius range in working pixels (clamped for extreme manual scales)
        max_r_cap = max(3.7, min(h, w) * 0.12)
        min_r = max(1.5, (params.min_cell_diameter_um * 0.5) * px_per_um_work)
        max_r = max(min_r + 2.2, (params.max_cell_diameter_um * 0.5) * px_per_um_work)
        max_r = min(max_r, max_r_cap)
        min_r = min(min_r, max_r)

        # Color conversions on flat-fielded RGB (normalized around 0.80 so values fit [0, 1] without clipping bright halos)
        # Rulings are colored too: molded lines have blue edges that look like stain
        flat_rgb = prep.flat_rgb
        if params.enable_grid_suppression and grid.rulings is not None:
            flat_rgb = np.dstack([GridDetector.remove_rulings(flat_rgb[..., c], grid.rulings) for c in range(3)])
        norm_rgb = np.clip(flat_rgb * 0.80, 0.0, 1.0)
        hsv_h, hsv_s, hsv_v = rgb_to_hsv_array(norm_rgb)
        lab_l, lab_a, lab_b = rgb_to_lab_array(norm_rgb)
        signed_excess = flat_rgb[..., 2] - flat_rgb[..., 0]
        # Where the sensor saturates, the color is false: a bright live core under a warm lamp clips red and looks blue
        false_color = ndimage.maximum_filter(ndimage.gaussian_filter(prep.rgb.max(axis=2), sigma=1.0), size=3) >= SATURATED
        white = np.median(prep.rgb[prep.fov_mask], axis=0) if prep.fov_mask.any() else np.ones(3)
        if white.min() < CLEAR_TINT_RATIO * white.max():
            # JPEG keeps color at low resolution, so under a tinted lamp every bright spot shifts to blue.
            # Stain only darkens: anything brighter than the background says nothing about it.
            false_color |= prep.flat_luma > 1.02
            if grid.rulings is not None:
                false_color |= grid.rulings.core_mask  # ... and dark lines lend their hue to a cell lying on them
        lab_b[false_color] = np.nan  # left out of every color average
        signed_excess[false_color] = 0.0

        # Signal channels
        luma = grid.inpainted_luma  # without rulings, if suppression is on
        bright_core = np.clip(luma - 1.0, 0.0, 1.0)
        dark_body = np.clip(1.0 - luma, 0.0, 1.0)
        # Trypan blue excess from flat-fielded RGB (immune to gray grid lines!)
        blue_excess = np.clip(signed_excess, 0.0, 1.0)
        blue_lab_strength = np.nan_to_num(np.clip((-lab_b - 2.0) / 28.0, 0.0, 1.0))
        blue_signal = np.clip(blue_excess * 2.2 + 0.55 * blue_lab_strength, 0.0, 1.0)

        # The spread of all values also grows with the number of cells, and would raise the thresholds of a crowded slide
        # until hardly any cell is left. So it counts only as far as the noise of single pixels can explain it.
        fov_vals = luma[prep.fov_mask]
        if fov_vals.size < 64:
            return [], {}
        bg_med = float(np.median(fov_vals))
        spread = float(np.median(np.abs(fov_vals - bg_med)) * 1.4826)
        pixel_noise = ImagePreprocessor.noise_level(prep.flat_luma, prep.fov_mask & ~grid.grid_mask)
        noise_sigma = max(MIN_NOISE, min(spread, MAX_SPREAD_TO_NOISE * pixel_noise))

        # Pixel noise of the signed blue excess, for judging stain that is no darker than the background
        excess_vals = signed_excess[prep.fov_mask]
        excess_noise = float(np.median(np.abs(excess_vals - np.median(excess_vals))) * 1.4826)

        # Multi-scale LoG scales spanning [min_r, max_r]
        # For a circular blob of radius R, scale-normalized LoG peaks at sigma = R / sqrt(2)
        min_sigma = min(max(0.85, (min_r * 0.65) / np.sqrt(2.0)), 13.0)
        max_sigma = max(min_sigma + 0.6, (max_r * 0.80) / np.sqrt(2.0))
        max_sigma = min(max_sigma, 14.0)
        if min_sigma >= max_sigma:
            min_sigma = max(0.85, max_sigma * 0.6)
        num_scales = int(np.clip(round(np.log2(max_sigma / min_sigma) * 2.4) + 2, 4, 6))
        sigmas = np.geomspace(min_sigma, max_sigma, num_scales)

        # Compute scale-normalized LoG stacks for:
        #   (A) Bright-core live cells: -sigma^2 * LoG(luma)
        #   (B) Dark/blue dead (or dark-mode) cells: -sigma^2 * LoG(dark_plus_blue)
        dark_combined = np.maximum(dark_body, blue_signal * 0.9)

        live_max_resp = np.zeros((h, w), dtype=np.float32)
        live_best_sigma = np.full((h, w), sigmas[0], dtype=np.float32)
        dark_max_resp = np.zeros((h, w), dtype=np.float32)
        dark_best_sigma = np.full((h, w), sigmas[0], dtype=np.float32)

        for s in sigmas:
            sf = float(s)
            log_live = -(sf * sf) * ndimage.gaussian_laplace(luma, sigma=sf)
            log_dark = -(sf * sf) * ndimage.gaussian_laplace(dark_combined, sigma=sf)

            better_live = log_live > live_max_resp
            live_max_resp = np.where(better_live, log_live, live_max_resp)
            live_best_sigma = np.where(better_live, sf, live_best_sigma)

            better_dark = log_dark > dark_max_resp
            dark_max_resp = np.where(better_dark, log_dark, dark_max_resp)
            dark_best_sigma = np.where(better_dark, sf, dark_best_sigma)

        # Zero out outside valid FOV (erode slightly so rim artifacts never trigger)
        border_margin = min(max(2, int(round(min_r * 0.6))), max(2, min(h, w) // 8), 24)
        inner_fov = ndimage.binary_erosion(prep.fov_mask, iterations=border_margin)
        if not np.any(inner_fov):
            inner_fov = prep.fov_mask

        live_max_resp *= inner_fov
        dark_max_resp *= inner_fov

        # Sensitivity mapping: higher sensitivity lowers thresholds smoothly
        sens_scale = float(np.clip(1.65 - 1.18 * params.sensitivity, 0.45, 1.85))
        live_thresh = max(0.055 * sens_scale, noise_sigma * 2.6 * sens_scale)
        dark_thresh = max(0.072 * sens_scale, noise_sigma * 3.1 * sens_scale)

        # Foreground cell body mask (NO global fill_holes: avoids filling enclosed grid squares!)
        dark_fg_thresh = max(0.11 * sens_scale, noise_sigma * 3.6 * sens_scale)
        dark_fg = (dark_combined > dark_fg_thresh) & prep.fov_mask
        # Only morphologically open when cells are large enough not to be erased (skip at 4x!)
        if min_r >= 3.2:
            dark_fg = ndimage.binary_opening(dark_fg, iterations=1)
        dark_fg = ndimage.binary_closing(dark_fg, iterations=1)

        fg_mask = ((bright_core > max(0.050 * sens_scale, noise_sigma * 2.4)) | dark_fg) & prep.fov_mask

        raw_candidates: List[Dict[str, float]] = []

        # Local peak suppression window proportional to min_r
        peak_min_dist = min(max(2, int(round(min_r * 1.0))), max(2, min(h, w) // 12))
        peak_footprint = peak_min_dist * 2 + 1

        grid.inverted_cells = CellDetector._count_inverted_cells(
            dark_max_resp, dark_best_sigma, luma, inner_fov, bg_med, min_r, max_r, peak_footprint, 0.06 * sens_scale
        )

        # (A) Bright-core live peaks: must actually be brighter than background (rejects dark-fiber sidelobes!)
        live_core_min = bg_med + max(0.036 * sens_scale, noise_sigma * 1.7)
        live_is_max = (
            (live_max_resp == ndimage.maximum_filter(live_max_resp, size=peak_footprint))
            & (live_max_resp >= live_thresh)
            & (luma >= live_core_min)
        )
        # Keep a mask of validated live-cell halo zones so their dark Becke rings don't spawn ghost dark detections!
        live_halo_exclusion = np.zeros((h, w), dtype=bool)
        stained_body_exclusion = np.zeros((h, w), dtype=bool)
        ly, lx = np.where(live_is_max)
        for y, x in zip(ly, lx):
            score = float(live_max_resp[y, x])
            r_est = float(live_best_sigma[y, x] * np.sqrt(2.0))
            raw_candidates.append({
                "x": float(x),
                "y": float(y),
                "r": r_est,
                "score": score,
                "channel": 0.0,  # bright-core
                "split": 0.0,
            })

        # First validate bright-core live candidates so we know exact live halo rings before dark-channel pass
        inv_scale = 1.0 / max(prep.scale_factor, 1e-6)
        sector_angles = np.linspace(0.0, 2.0 * np.pi, 8, endpoint=False)
        # The user's live/dead call for each validated cell, held back until the set of cells is final.
        # Until then ``cell.id`` indexes this list and ``cell.is_live`` means "not stained by the default thresholds".
        dead_calls: List[bool] = []
        validated_live: List[DetectedCell] = []
        live_work_circles: List[Tuple[float, float, float]] = []

        for cand in raw_candidates:
            cx, cy, r_w = cand["x"], cand["y"], cand["r"]
            if r_w < min_r * 0.60 or r_w > max_r * 1.25:
                continue
            cell = CellDetector._validate_candidate(
                cand=cand,
                luma=luma,
                prep=prep,
                grid=grid,
                fg_mask=fg_mask,
                hsv=(hsv_h, hsv_s, hsv_v),
                lab=(lab_l, lab_a, lab_b),
                params=params,
                sens_scale=sens_scale,
                noise_sigma=noise_sigma,
                live_thresh=live_thresh,
                inv_scale=inv_scale,
                sector_angles=sector_angles,
                is_bright_channel=True,
                live_work_circles=[],
                signed_excess=signed_excess,
                excess_noise=excess_noise,
                min_r=min_r,
                max_r=max_r,
                bg_med=bg_med,
                dead_calls=dead_calls,
            )
            if cell is not None:
                validated_live.append(cell)
                live_work_circles.append((cx, cy, r_w))
                # Mark the live cell's Becke ring in exclusion mask for non-blue dark channel (aligned with JS cv-core.js)
                excl_r = max(r_w * 1.9, min_r * 1.6) if cell.is_live else r_w * 1.25
                rr = int(np.ceil(excl_r))
                x0, x1 = max(0, int(round(cx)) - rr), min(w, int(round(cx)) + rr + 1)
                y0, y1 = max(0, int(round(cy)) - rr), min(h, int(round(cy)) + rr + 1)
                yy_e, xx_e = np.mgrid[y0:y1, x0:x1]
                exclusion = live_halo_exclusion if cell.is_live else stained_body_exclusion
                exclusion[y0:y1, x0:x1] |= ((xx_e - cx) ** 2 + (yy_e - cy) ** 2) <= excl_r ** 2

        # (B) Dark / Trypan Blue peaks + Watershed clump splitting
        # Exclude non-blue pixels belonging to validated live cells' dark Becke rings!
        is_blue_pixel = blue_excess >= STAIN_DEFAULTS.blue_excess_threshold * 0.8
        dark_fg_clean = dark_fg & ((~live_halo_exclusion) | is_blue_pixel) & ~stained_body_exclusion
        edt = ndimage.distance_transform_edt(dark_fg_clean).astype(np.float32)

        dark_candidates: List[Dict[str, float]] = []
        if params.split_clumps and np.any(dark_fg_clean):
            edt_norm = edt / max(float(max_r), 1.0)
            dark_elevation = dark_max_resp + 0.14 * edt_norm
            dark_is_max = (
                (dark_elevation == ndimage.maximum_filter(dark_elevation, size=peak_footprint))
                & (dark_max_resp >= dark_thresh)
                & dark_fg_clean
            )
            markers, n_seeds = ndimage.label(dark_is_max)
            cc_labels, _ = ndimage.label(dark_fg_clean)
            if n_seeds > 0:
                ws_labels = watershed(-dark_elevation, markers, mask=dark_fg_clean)
                cc_seed_counts: Dict[int, int] = {}
                cc_shapes: Dict[int, Tuple[float, float]] = {}
                ws_slices = ndimage.find_objects(ws_labels)
                for idx, sl in enumerate(ws_slices, start=1):
                    if sl is None:
                        continue
                    sub = ws_labels[sl] == idx
                    cc_id = int(cc_labels[sl][sub][0])
                    cc_seed_counts[cc_id] = cc_seed_counts.get(cc_id, 0) + 1

                # Precompute aspect ratio of original connected components to reject dust fibers
                cc_slices = ndimage.find_objects(cc_labels)
                for cc_id, csl in enumerate(cc_slices, start=1):
                    if csl is None:
                        continue
                    cmask = cc_labels[csl] == cc_id
                    cc_shapes[cc_id] = CellDetector._region_shape(cmask)

                for idx, sl in enumerate(ws_slices, start=1):
                    if sl is None:
                        continue
                    sub_mask = ws_labels[sl] == idx
                    area = int(sub_mask.sum())
                    min_area = max(5, int(np.pi * (min_r * 0.55) ** 2))
                    if area < min_area:
                        continue
                    r_eq = float(np.sqrt(area / np.pi))
                    if r_eq < min_r * 0.60 or r_eq > max_r * 1.45:
                        continue

                    ys_sub, xs_sub = np.where(sub_mask)
                    cy = float(sl[0].start + np.mean(ys_sub))
                    cx = float(sl[1].start + np.mean(xs_sub))
                    sub_resp = dark_max_resp[sl][sub_mask]
                    score = float(np.max(sub_resp))
                    if score < dark_thresh:
                        continue

                    circ, aspect = CellDetector._region_shape(sub_mask)
                    if circ < params.min_circularity * 0.85 or aspect > params.max_aspect_ratio:
                        continue

                    cc_id = int(cc_labels[sl][sub_mask][0])
                    n_in_cc = cc_seed_counts.get(cc_id, 1)
                    was_split = 1.0 if n_in_cc > 1 else 0.0

                    # If unsplit parent component is a long thin dust fiber (and not blue), skip!
                    cc_circ, cc_aspect = cc_shapes.get(cc_id, (circ, aspect))
                    # Reject solid medium precipitates whose inscribed radius exceeds any single cell
                    sub_max_edt = float(np.max(edt[sl][sub_mask]))
                    if sub_max_edt > 1.25 * max_r and (n_in_cc == 1 or (cc_circ >= 0.72 and cc_aspect <= 1.35)):
                        continue
                    sub_blue = float(np.mean(blue_excess[sl][sub_mask]))
                    if sub_blue < STAIN_DEFAULTS.blue_excess_threshold * 0.7 and cc_aspect > 2.35 and cc_circ < 0.45:
                        continue

                    best_s = float(dark_best_sigma[int(round(cy)), int(round(cx))])
                    r_log = best_s * np.sqrt(2.0)
                    r_est = float(np.clip(0.55 * r_eq + 0.45 * r_log, min_r * 0.75, max_r * 1.15))

                    dark_candidates.append({
                        "x": cx,
                        "y": cy,
                        "r": r_est,
                        "score": score,
                        "channel": 1.0,  # dark/blue
                        "split": was_split,
                        "circularity": circ,
                    })
        else:
            dark_is_max = (
                (dark_max_resp == ndimage.maximum_filter(dark_max_resp, size=peak_footprint))
                & (dark_max_resp >= dark_thresh)
                & (edt <= 1.25 * max_r)
                & dark_fg_clean
            )
            dy, dx = np.where(dark_is_max)
            for y, x in zip(dy, dx):
                score = float(dark_max_resp[y, x])
                r_est = float(dark_best_sigma[y, x] * np.sqrt(2.0))
                dark_candidates.append({
                    "x": float(x),
                    "y": float(y),
                    "r": r_est,
                    "score": score,
                    "channel": 1.0,
                    "split": 0.0,
                })

        validated_dark: List[DetectedCell] = []
        for cand in dark_candidates:
            cx, cy, r_w = cand["x"], cand["y"], cand["r"]
            if r_w < min_r * 0.65 or r_w > max_r * 1.25:
                continue
            cell = CellDetector._validate_candidate(
                cand=cand,
                luma=luma,
                prep=prep,
                grid=grid,
                fg_mask=fg_mask,
                hsv=(hsv_h, hsv_s, hsv_v),
                lab=(lab_l, lab_a, lab_b),
                params=params,
                sens_scale=sens_scale,
                noise_sigma=noise_sigma,
                live_thresh=live_thresh,
                inv_scale=inv_scale,
                sector_angles=sector_angles,
                is_bright_channel=False,
                live_work_circles=live_work_circles,
                signed_excess=signed_excess,
                excess_noise=excess_noise,
                min_r=min_r,
                max_r=max_r,
                bg_med=bg_med,
                dead_calls=dead_calls,
            )
            if cell is not None:
                validated_dark.append(cell)

        # Remove ghosts between and beside live cells, using each cell's measured outer radius
        validated_live = CellDetector._refine_live_cells(validated_live, luma, bg_med, prep.scale_factor, px_per_um_work, params)
        validated_live = CellDetector._drop_gaps(validated_live, validated_dark, lab_b, prep.scale_factor)
        validated = validated_live + CellDetector._drop_rim_fragments(validated_dark, validated_live, lab_b, prep.scale_factor)

        if params.grid_mode != GridMode.FREE_FOV:
            judge_whole = grid.rulings is not None
        else:  # gray captures are sharp and even, and keep every hit
            judge_whole = params.chamber_type != ChamberType.COUNTESS_3 and (
                img is None or CellDetector._shows_stain_color(img, prep, validated)
            )
        if judge_whole:
            def find_whole(size_ratio: float) -> List[DetectedCell]:
                return CellDetector._whole_cells(
                    validated, luma, signed_excess, (hsv_h, hsv_s, hsv_v), (lab_l, lab_a, lab_b), prep, grid, params,
                    dead_calls, size_ratio,
                )

            size_ratio = CellDetector._body_scale(params)
            whole = find_whole(size_ratio)
            if size_ratio < 1.0:
                # Samples of small cells hold larger ones too (monocytes among lymphocytes), which the smaller discs miss
                large = [c for c in find_whole(1.0) if c.diameter_um >= SMALL_CELL_UM]
                beside = CellDetector._beside_cells(whole, large)[1]
                whole = large + [c for c, free in zip(whole, beside) if free]
            # On clean optics nearly every hit already is one whole cell, measured more finely than its blurred peak.
            # Many more hits than cells mean textured cells, lines or dirt, and then only whole cells count.
            clear = CellDetector._drop_ruling_beads(validated, luma, prep, grid, params)
            distinct = CellDetector._nms_circles(clear, iou_threshold=params.nms_iou_threshold)
            if params.grid_mode == GridMode.FREE_FOV:
                keep_hits = not CellDetector._hits_are_fragments(distinct, whole, prep, grid)
            else:
                straight = not any(trace.is_bent for trace in grid.rulings.traces)
                keep_hits = straight and not CellDetector._hits_crowd_cells(distinct, whole, prep, grid)
            if keep_hits and not CellDetector._mostly_on_rulings(clear, prep, grid):
                validated = clear
            else:
                validated = whole + CellDetector._small_cells_between(distinct, whole, prep, grid, params)
        foreign, large_areas = CellDetector._foreign_objects(luma, signed_excess, prep, grid, params)
        if params.grid_mode != GridMode.FREE_FOV:  # without a grid they only add to the crowding below
            grid.large_areas = large_areas
            if foreign.any():
                gap = ndimage.distance_transform_edt(~foreign)
                validated = [
                    c for c in validated
                    if gap[min(h - 1, int(c.y * prep.scale_factor)), min(w - 1, int(c.x * prep.scale_factor))] > FOREIGN_GAP_UM * px_per_um_work
                ]

        # Circle-overlap Non-Maximum Suppression (deduplicate bright/dark double-hits)
        kept = CellDetector._nms_circles(validated, iou_threshold=params.nms_iou_threshold)

        grid.foreground_pct = CellDetector._foreground_pct(luma, bg_med, noise_sigma, kept, foreign, prep, grid)

        # Cells are final: only now apply the user's stain thresholds, so changing them never adds or removes a cell
        for cell in kept:
            cell.is_live = not dead_calls[cell.id]

        # Assign stable IDs sorted top-to-bottom, left-to-right
        kept.sort(key=lambda c: (round(c.y / 20.0), c.x))
        for i, cell in enumerate(kept, start=1):
            cell.id = i

        debug_layers: Dict[str, np.ndarray] = {}
        if return_debug_layers:
            debug_layers = {
                "illumination": np.clip(prep.illumination * 255.0, 0, 255).astype(np.uint8),
                "flat_luma": np.clip(prep.flat_luma * 180.0, 0, 255).astype(np.uint8),
                "grid_mask": (grid.grid_mask.astype(np.uint8) * 255),
                "blue_map": np.clip(blue_signal * 255.0, 0, 255).astype(np.uint8),
                "fov_mask": (prep.fov_mask.astype(np.uint8) * 255),
                "log_response": np.clip(np.maximum(live_max_resp, dark_max_resp) * 600.0, 0, 255).astype(np.uint8),
            }

        return kept, debug_layers

    @staticmethod
    def _validate_candidate(
        cand: Dict[str, float],
        luma: np.ndarray,
        prep: PreprocessedImage,
        grid: GridAnalysis,
        fg_mask: np.ndarray,
        hsv: Tuple[np.ndarray, np.ndarray, np.ndarray],
        lab: Tuple[np.ndarray, np.ndarray, np.ndarray],
        params: DetectionParams,
        sens_scale: float,
        noise_sigma: float,
        live_thresh: float,
        inv_scale: float,
        sector_angles: np.ndarray,
        is_bright_channel: bool,
        live_work_circles: List[Tuple[float, float, float]],
        signed_excess: np.ndarray,
        excess_noise: float,
        min_r: float,
        dead_calls: List[bool],
        max_r: float = 1e6,
        bg_med: float = 1.0,
    ) -> Optional[DetectedCell]:
        h, w = luma.shape
        hsv_h, hsv_s, hsv_v = hsv
        lab_l, lab_a, lab_b = lab
        cx, cy, r_w = cand["x"], cand["y"], cand["r"]

        patch_r = max(5, int(np.ceil(r_w * 1.85)))
        x0, x1 = max(0, int(round(cx)) - patch_r), min(w, int(round(cx)) + patch_r + 1)
        y0, y1 = max(0, int(round(cy)) - patch_r), min(h, int(round(cy)) + patch_r + 1)
        if x1 - x0 < 5 or y1 - y0 < 5:
            return None

        yy, xx = np.mgrid[y0:y1, x0:x1]
        dist = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
        angles = np.arctan2(yy - cy, xx - cx)

        core_mask = dist <= max(1.1, r_w * 0.58)
        body_mask = dist <= max(1.8, r_w * 1.12)
        ring_mask = (dist >= max(1.2, r_w * 0.72)) & (dist <= max(2.6, r_w * 1.32))
        bg_ring_mask = (dist >= max(2.2, r_w * 1.32)) & (dist <= max(4.2, r_w * 1.82))

        if not np.any(core_mask) or not np.any(bg_ring_mask):
            return None

        patch_luma = luma[y0:y1, x0:x1]
        patch_raw_luma = prep.flat_luma[y0:y1, x0:x1]
        patch_excess = signed_excess[y0:y1, x0:x1]
        patch_fg = fg_mask[y0:y1, x0:x1]
        patch_grid = grid.grid_mask[y0:y1, x0:x1]

        core_luma = float(np.mean(patch_luma[core_mask]))
        bg_luma = float(np.median(patch_luma[bg_ring_mask]))
        core_contrast = core_luma - bg_luma

        # Angular surround check using continuous sector bins (works cleanly even at small 4x radii!)
        sector_idx = np.floor(((angles + np.pi) / (2.0 * np.pi)) * 8.0).astype(int) % 8

        # Color features, from the flat-fielded RGB
        mean_h = float(CellDetector._circular_hue_mean(hsv_h[y0:y1, x0:x1][core_mask]))
        mean_s = float(np.mean(hsv_s[y0:y1, x0:x1][core_mask]))
        mean_v = float(np.mean(hsv_v[y0:y1, x0:x1][core_mask]))
        mean_lab_l = float(np.mean(lab_l[y0:y1, x0:x1][core_mask]))
        mean_lab_a = float(np.mean(lab_a[y0:y1, x0:x1][core_mask]))
        patch_lab_b = lab_b[y0:y1, x0:x1]
        true_color = np.isfinite(patch_lab_b)
        core_color = core_mask & true_color
        core_lab_b = float(np.mean(patch_lab_b[core_color])) if np.any(core_color) else 0.0
        core_excess = float(np.mean(patch_excess[core_color])) if np.any(core_color) else 0.0

        # Stain anywhere in the body counts, so a dead cell with a bright center is still dead. For a bright hit
        # the radius is that of the bright center, and the body reaches further out.
        whole_body = true_color & (dist <= r_w * (1.5 if is_bright_channel else 1.12))
        body_lab_b = CellDetector._surrounding_mean(patch_lab_b, whole_body, sector_idx)
        body_excess = -CellDetector._surrounding_mean(-patch_excess, whole_body, sector_idx)
        stain_lab_b, stain_excess = core_lab_b, core_excess
        if is_bright_channel or core_lab_b > STAIN_DEFAULTS.blue_lab_b_threshold:
            stain_lab_b, stain_excess = min(core_lab_b, body_lab_b), max(core_excess, body_excess)

        def has_stain(t: DetectionParams) -> bool:
            """Blue b* is required, plus either a blue excess or a blue hue."""
            lo, hi = t.blue_hue_min, t.blue_hue_max
            in_hue = (lo <= mean_h <= hi) if lo <= hi else (mean_h >= lo or mean_h <= hi)
            return stain_lab_b <= t.blue_lab_b_threshold and (
                stain_excess >= t.blue_excess_threshold or (in_hue and mean_s >= t.min_blue_saturation)
            )

        is_stained = has_stain(STAIN_DEFAULTS)
        # A stained cell with a bright center can match the background in brightness, but not in blue excess
        excess_contrast = stain_excess - float(np.median(patch_excess[bg_ring_mask]))
        # (not on a ruling: what is left of a line after its removal can be tinted)
        on_ruling = float(np.mean(patch_grid[core_mask])) > 0.5
        stands_out_by_color = is_stained and r_w >= min_r and not on_ruling and excess_contrast >= max(
            0.07 * sens_scale, 6.0 * excess_noise / np.sqrt(np.count_nonzero(core_mask))
        )

        ring_luma = float(np.mean(patch_luma[ring_mask])) if np.any(ring_mask) else bg_luma
        halo_contrast = core_luma - ring_luma

        if is_bright_channel and not (is_stained and core_contrast < -0.04):
            if core_contrast < max(0.032 * sens_scale, noise_sigma * 1.6):
                return None
            dark_sectors = 0
            sector_thresh = core_luma - max(0.065 * sens_scale, noise_sigma * 2.3)
            for s in range(8):
                sm = ring_mask & (sector_idx == s)
                if np.any(sm) and float(np.min(patch_luma[sm])) < sector_thresh:
                    dark_sectors += 1
            if dark_sectors < 6:
                # A wide live cell (e.g. a 15 um monocyte under a mixed profile) can peak on its bright
                # interior while its closed dark Becke ring sits at 1.32-1.85 * r_w, clearly darker than glass.
                if r_w < min_r * 0.85 or core_luma < bg_med + max(0.06, noise_sigma * 2.5):
                    return None
                wide_ring = (dist >= max(1.2, r_w * 0.72)) & (dist <= min(max_r * 1.15, max(2.6, r_w * 1.85)))
                wide_thresh = min(sector_thresh, bg_med - max(0.04, noise_sigma * 1.8))
                wide_dark = 0
                for s in range(8):
                    sm = wide_ring & (sector_idx == s)
                    if np.any(sm) and float(np.min(patch_luma[sm])) < wide_thresh:
                        wide_dark += 1
                if wide_dark < 7:
                    return None
        else:
            # Dark / dead channel
            stands_out_by_luma = -core_contrast >= max(0.09 * sens_scale, noise_sigma * 3.2)
            if not (stands_out_by_luma or stands_out_by_color):
                return None
            # Non-blue dark candidates right next to a validated live cell are almost always dark Becke-ring fragments!
            if not is_stained:
                for lx, ly, lr in live_work_circles:
                    if np.hypot(cx - lx, cy - ly) < (lr + r_w) * 0.95:
                        return None
                # Also reject non-blue dark candidates whose local neighborhood is elongated (dust fibers!)
                wide_mask = dist <= max(3.5, r_w * 1.85)
                dark_weights = np.clip(bg_luma - patch_luma, 0.0, 1.0) * wide_mask
                wide_aspect, _, _ = CellDetector._patch_morphology(dark_weights, patch_fg, body_mask, None)
                if wide_aspect > 1.75:
                    return None
                # Non-blue dark candidates (defocused live cells) must be strictly dark & round, never bright-cored
                if float(np.max(patch_luma[core_mask])) > bg_luma + 0.04:
                    return None
                # Require higher contrast & all-around surround for non-blue dark hits to prevent fiber end-caps
                if -core_contrast < max(0.16 * sens_scale, noise_sigma * 4.8):
                    return None

            bright_sectors = 0
            outer_thresh = core_luma + max(0.075 * sens_scale, noise_sigma * 2.5)
            for s in range(8):
                sm = bg_ring_mask & (sector_idx == s)
                if not np.any(sm):
                    continue
                if stands_out_by_luma:
                    bright_sectors += float(np.max(patch_luma[sm])) > outer_thresh
                else:
                    bright_sectors += float(np.mean(patch_excess[sm])) < stain_excess - 0.5 * excess_contrast
            min_bright_sec = 5 if is_stained else 7
            if bright_sectors < min_bright_sec:
                return None

        # Morphology checks on candidate body
        patch_dev = np.abs(patch_luma - bg_luma) * body_mask
        aspect, solidity, circ = CellDetector._patch_morphology(patch_dev, patch_fg, body_mask, cand.get("circularity"))
        if aspect > params.max_aspect_ratio:
            return None
        if circ < params.min_circularity or solidity < params.min_solidity:
            return None

        # Guard against residual grid line / intersection false positives
        grid_overlap = float(np.mean(patch_grid[core_mask]))
        if grid_overlap > 0.45 and core_contrast < 0.04 and not is_stained:
            non_grid_body = body_mask & (~patch_grid)
            if not np.any(non_grid_body):
                return None
            off_line_dev = float(np.mean(np.abs(patch_raw_luma[non_grid_body] - bg_luma)))
            if off_line_dev < max(0.06, noise_sigma * 2.8):
                return None

        # Confidence score in [0.5, 0.99]
        base_conf = float(np.clip(cand["score"] / max(live_thresh * 2.2, 0.12), 0.35, 0.96))
        if is_stained:
            stain_boost = float(np.clip((-stain_lab_b) / 25.0, 0.0, 0.18))
            conf = float(np.clip(0.55 + 0.35 * base_conf + stain_boost, 0.50, 0.99))
        else:
            halo_boost = float(np.clip(halo_contrast * 0.8, 0.0, 0.18))
            conf = float(np.clip(0.52 + 0.35 * base_conf + halo_boost, 0.50, 0.99))

        orig_x = cx * inv_scale
        orig_y = cy * inv_scale
        orig_r = r_w * inv_scale
        diam_um = (2.0 * orig_r) / max(grid.calibration.px_per_micron, 1e-6)

        dead_calls.append(has_stain(params))
        return DetectedCell(
            id=len(dead_calls) - 1,
            x=round(float(orig_x), 2),
            y=round(float(orig_y), 2),
            radius_px=round(float(orig_r), 2),
            diameter_um=round(float(diam_um), 2),
            area_px=round(float(np.pi * orig_r * orig_r), 1),
            circularity=round(float(circ), 3),
            solidity=round(float(solidity), 3),
            is_live=not is_stained,
            confidence=round(conf, 3),
            hue=round(mean_h, 1),
            saturation=round(mean_s, 3),
            value=round(mean_v, 3),
            lab_l=round(mean_lab_l, 2),
            lab_a=round(mean_lab_a, 2),
            lab_b=round(stain_lab_b, 2),
            core_contrast=round(core_contrast, 3),
            was_clump_split=bool(cand["split"] > 0.5),
        )

    @staticmethod
    def _surrounding_mean(values: np.ndarray, mask: np.ndarray, sector_idx: np.ndarray) -> float:
        """Lowest level that ``STAINED_SECTORS`` of the 8 sector means reach.

        Averaging each sector from center to edge also cancels fringes caused by blue blur, which only move
        blue light outward within the sector.
        """
        idx = sector_idx[mask]
        counts = np.bincount(idx, minlength=8)
        means = np.bincount(idx, weights=values[mask], minlength=8) / np.maximum(counts, 1)
        means = np.sort(np.where(counts > 0, means, 0.0))
        return float(means[STAINED_SECTORS - 1])

    @staticmethod
    def _shows_stain_color(img: Image.Image, prep: PreprocessedImage, cells: List[DetectedCell]) -> bool:
        """False if Trypan Blue cannot be seen: gray images, and gray images with one overall tint.

        Isolated colored pixels do not count, but clearly stained cells do. A slightly tinted image counts as
        color: after JPEG compression, a slide with only live cells has no more color than a tinted gray one.
        """
        step = max(1, min(prep.fov_mask.shape) // 600)
        fov_mask = prep.fov_mask[::step, ::step]
        h, w = fov_mask.shape
        ys, xs = np.linspace(0, img.height - 1, h).round().astype(int), np.linspace(0, img.width - 1, w).round().astype(int)
        rgb = np.asarray(img)[np.ix_(ys, xs)].astype(np.float32) / 255.0
        usable = fov_mask & (rgb.max(axis=2) < 0.98)  # clipped pixels have a false color
        if usable.sum() < 64:
            usable = fov_mask
        if not usable.any():
            return True
        bluest = min((c.lab_b for c in cells), default=0.0)
        pixels = rgb[usable]
        if float(np.percentile(pixels.max(axis=1) - pixels.min(axis=1), 99)) < GRAY_SPREAD:
            return bluest <= STAIN_DEFAULTS.blue_lab_b_threshold

        white = np.median(pixels, axis=0)
        if white.min() < DARK_CHANNEL <= white.max():
            return False
        tint = float(white.min() / max(float(white.max()), 1e-3))
        if tint >= CLEAR_TINT_RATIO:
            return True
        if bluest <= FRINGE_LAB_B:
            return True
        # Halogen lamps are amber: red over green over blue in even steps. On a slide with only live cells nothing
        # else has a color, which looks like a tinted gray image, but there the channels are exact copies.
        # Checked before DEEP_TINT_RATIO so deep warm halogen illumination (B/R < 0.5) keeps Trypan Blue viability.
        red, green, blue = (float(v) for v in np.log(np.maximum(white, 1e-3)))
        if red > green > blue and LAMP_GREEN[0] <= (red - green) / (red - blue) <= LAMP_GREEN[1]:
            copies = white * (pixels[:, 1] / max(float(white[1]), 1e-3))[:, None]
            if float(np.percentile(np.abs(pixels - copies).max(axis=1), 95)) > COPY_SPREAD:
                return True
        if tint < DEEP_TINT_RATIO:
            return False
        # Same hue everywhere = gray image with a tint. Smoothing removes sensor and JPEG color noise.
        balanced = ndimage.gaussian_filter(rgb / np.maximum(white, 1e-3), sigma=(4.0, 4.0, 0.0))[usable]
        spread = float(np.percentile(balanced.max(axis=1) - balanced.min(axis=1), 95))
        return spread >= MONO_CHROMA

    @staticmethod
    def _count_inverted_cells(
        dark_max: np.ndarray,
        dark_best_sigma: np.ndarray,
        luma: np.ndarray,
        inner_fov: np.ndarray,
        bg_med: float,
        min_r: float,
        max_r: float,
        peak_footprint: int,
        floor: float,
    ) -> int:
        """Count round dark bodies surrounded by bright halos (phase contrast or defocused brightfield)."""
        h, w = luma.shape
        is_max = (
            (dark_max == ndimage.maximum_filter(dark_max, size=peak_footprint))
            & inner_fov
            & (dark_max >= 0.6 * floor)
            & (luma <= bg_med - floor)
        )
        ys, xs = np.nonzero(is_max)
        if ys.size == 0:
            return 0
        theta = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        ux, uy = np.cos(theta), np.sin(theta)
        count = 0
        for y, x in zip(ys, xs):
            r = float(dark_best_sigma[y, x] * np.sqrt(2.0))
            if r < min_r or r > max_r:
                continue
            v0 = float(luma[y, x])
            y1 = np.clip(np.rint(y + 0.35 * r * uy).astype(int), 0, h - 1)
            x1 = np.clip(np.rint(x + 0.35 * r * ux).astype(int), 0, w - 1)
            y2 = np.clip(np.rint(y + 0.60 * r * uy).astype(int), 0, h - 1)
            x2 = np.clip(np.rint(x + 0.60 * r * ux).astype(int), 0, w - 1)
            v_rays = (v0 + luma[y1, x1] + luma[y2, x2]) / 3.0
            body = float(np.mean(v_rays))
            if bg_med - body < floor or float(np.max(v_rays)) > bg_med - 0.4 * (bg_med - body):
                continue
            ds = np.arange(0.9 * r, 1.8 * r + 1.01, 0.5)
            hy = np.clip(np.rint(y + ds[:, None] * uy[None, :]).astype(int), 0, h - 1)
            hx = np.clip(np.rint(x + ds[:, None] * ux[None, :]).astype(int), 0, w - 1)
            halo_max = np.max(luma[hy, hx], axis=0)
            halos = int(np.sum((halo_max > bg_med + 0.25 * (bg_med - v0)) & (halo_max > bg_med + 0.03)))
            if halos >= 12:
                count += 1
        return count

    @staticmethod
    def _outer_radii(
        cells: List[DetectedCell], luma: np.ndarray, bg: float, scale: float, px_per_um: float, params: DetectionParams
    ) -> np.ndarray:
        """Outer radius (working px) of bright-core cells: where the first deep dark ring half recovers.

        Uses the median over 16 directions, so a neighbor on one side does not distort the profile.
        """
        max_rad = min(0.75 * params.max_cell_diameter_um * px_per_um, min(luma.shape) * 0.25)
        step = max(0.4 * px_per_um, max_rad / 128.0, 0.25)
        radii = step * np.arange(max(4, int(np.ceil(max_rad / step)) + 1))
        theta = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        cx = np.array([c.x for c in cells])[:, None, None] * scale
        cy = np.array([c.y for c in cells])[:, None, None] * scale
        rows = cy + radii[None, :, None] * np.sin(theta)
        cols = cx + radii[None, :, None] * np.cos(theta)
        profile = np.median(ndimage.map_coordinates(luma, [rows, cols], order=1, mode="nearest"), axis=2) - bg

        # Keep at least two samples in the window and one on each side, whatever the diameter limits are
        lo = int(np.clip(np.searchsorted(radii, 0.25 * params.min_cell_diameter_um * px_per_um), 1, len(radii) - 3))
        hi = int(np.clip(np.searchsorted(radii, 0.55 * params.max_cell_diameter_um * px_per_um), lo + 2, len(radii) - 1))
        window = profile[:, lo:hi]
        is_ring = (
            (window <= 0.6 * window.min(axis=1, keepdims=True))
            & (window <= profile[:, lo - 1:hi - 1])
            & (window <= profile[:, lo + 1:hi + 1])
        )
        ring = lo + np.where(is_ring.any(axis=1), is_ring.argmax(axis=1), window.argmin(axis=1))
        depth = profile[np.arange(len(cells)), ring]
        recovered = (np.arange(len(radii))[None, :] >= ring[:, None]) & (profile >= 0.5 * depth[:, None])
        outer = np.where(recovered.any(axis=1), recovered.argmax(axis=1), len(radii) - 1)
        return np.minimum(radii[outer], OUTER_TO_RING_MAX * radii[ring])

    @staticmethod
    def _refine_live_cells(
        cells: List[DetectedCell], luma: np.ndarray, bg: float, scale: float, px_per_um: float, params: DetectionParams
    ) -> List[DetectedCell]:
        """Measure true cell size, then drop undersized hits and ghosts next to a stronger live cell.

        ``radius_px`` stays the bright-core radius, because NMS and fluorescence measurement rely on it.
        """
        if not cells:
            return cells
        outer = CellDetector._outer_radii(cells, luma, bg, scale, px_per_um, params)
        for cell, r_out in zip(cells, outer):
            cell.outer_radius_px = round(float(r_out / scale), 2)
            cell.diameter_um = round(float(2.0 * TRUE_TO_OUTER_RADIUS * r_out / px_per_um), 2)

        # Strongest first; stained cells are never touched
        cells = sorted(
            (c for c in cells if c.diameter_um >= params.min_cell_diameter_um),
            key=lambda c: c.core_contrast,
            reverse=True,
        )
        if len(cells) < 2:
            return cells
        coords = np.array([(c.x, c.y) for c in cells])
        tree = cKDTree(coords)
        ghost = np.zeros(len(cells), dtype=bool)
        for i, strong in enumerate(cells):
            if ghost[i]:
                continue
            for j in tree.query_ball_point(coords[i], GHOST_FAINT_DIST * strong.outer_radius_px):
                if j <= i or ghost[j]:
                    continue
                dist = float(np.hypot(*(coords[j] - coords[i])))
                ghost[j] = (
                    dist < GHOST_CENTER_DIST * strong.outer_radius_px
                    or cells[j].core_contrast < GHOST_FAINT_RATIO * strong.core_contrast
                )
        return [c for c, is_ghost in zip(cells, ghost) if not is_ghost]

    @staticmethod
    def _drop_ruling_beads(
        hits: List[DetectedCell], luma: np.ndarray, prep: PreprocessedImage, grid: GridAnalysis, params: DetectionParams
    ) -> List[DetectedCell]:
        """Remove hits on a ruling that stand out no more than the same place of the ruling one square further."""
        if not hits or grid.rulings is None:
            return hits
        scale = prep.scale_factor
        um = grid.calibration.px_per_micron * scale
        blur_um = BODY_BLUR_UM * CellDetector._body_scale(params)
        if blur_um * um > min(luma.shape) * 0.25:
            return hits
        body = ndimage.gaussian_filter(np.minimum(np.abs(luma - 1.0), 0.4) * prep.fov_mask, blur_um * um)
        h, w = luma.shape
        rows = np.clip(np.rint([c.y * scale for c in hits]), 0, h - 1).astype(int)
        cols = np.clip(np.rint([c.x * scale for c in hits]), 0, w - 1).astype(int)
        usual = GridDetector.repeated_level(body, grid.rulings, rows, cols)
        on_band = ndimage.uniform_filter(grid.grid_mask.astype(np.float32), size=max(3, int(8.0 * um) | 1))[rows, cols] > ON_RULING
        weak = on_band & (body[rows, cols] - usual < 0.5 * RULING_EXCESS)
        return [c for c, drop in zip(hits, weak) if not drop]

    @staticmethod
    def _body_scale(params: DetectionParams) -> float:
        """Size of the discs in which whole cells are judged, relative to those tuned for cells of the default size."""
        return float(np.clip(params.expected_diameter_um / STAIN_DEFAULTS.expected_diameter_um, *BODY_SCALE_RANGE))

    @staticmethod
    def _split_peaks(
        rows: np.ndarray, cols: np.ndarray, hits: List[DetectedCell], deviation: np.ndarray, scale: float, um: float,
        separate_um: float = SEPARATE_UM,
    ) -> Tuple[np.ndarray, np.ndarray]:
        """Centers of all objects (x, y): the peaks, but where an elongated object holds several hits, those hits.
        The second array has the strongest hit on each object, or its center again if there is none.

        Two touching cells can blur into one peak, often right on the rim between them. Granules and rims of a
        single cell do not count: that object is round, however many hits it gave.
        """
        peaks = np.column_stack([cols, rows]).astype(np.float64)
        if not hits or not rows.size:
            return peaks, peaks
        size = np.array([0.5 * c.diameter_um * um for c in hits])
        at = np.array([(c.x * scale, c.y * scale) for c in hits])
        tree = cKDTree(peaks)
        n = int(np.ceil(14.0 * um))
        yy, xx = np.mgrid[-n:n + 1, -n:n + 1]
        padded = np.pad(deviation, n)
        members: Dict[int, List[int]] = {}
        for i, k in enumerate(tree.query(at)[1]):
            members.setdefault(int(k), []).append(i)
        centers: List[np.ndarray] = []
        strongest: List[np.ndarray] = []
        for k, peak in enumerate(peaks):
            apart: List[int] = []
            for i in sorted(members.get(k, []), key=lambda i: -abs(hits[i].core_contrast)):
                if np.hypot(*(at[i] - peak)) > 14.0 * um:
                    continue
                if all(np.hypot(*(at[i] - at[j])) >= max(separate_um * um, SEPARATE_RADII * (size[i] + size[j])) for j in apart):
                    apart.append(i)
            if len(apart) >= 2:
                patch = padded[rows[k]:rows[k] + 2 * n + 1, cols[k]:cols[k] + 2 * n + 1]
                mine = xx * xx + yy * yy <= n * n
                for i in tree.query_ball_point(peak, 2.0 * n):
                    if i != k:
                        dx, dy = peaks[i] - peak
                        mine = mine & (xx * dx + yy * dy <= 0.5 * (dx * dx + dy * dy))
                weight = np.where(mine & (patch > 0.05), patch, 0.0)
                aspect = CellDetector._patch_morphology(weight, mine, mine)[0]
                if aspect >= CLUMP_ASPECT:
                    centers.extend(at[apart])
                    strongest.extend(at[apart])
                    continue
            centers.append(peak)
            strongest.append(at[apart[0]] if apart else peak)
        return np.rint(centers), np.rint(strongest)

    @staticmethod
    def _whole_cells(
        hits: List[DetectedCell],
        luma: np.ndarray,
        excess: np.ndarray,
        hsv: Tuple[np.ndarray, np.ndarray, np.ndarray],
        lab: Tuple[np.ndarray, np.ndarray, np.ndarray],
        prep: PreprocessedImage,
        grid: GridAnalysis,
        params: DetectionParams,
        dead_calls: List[bool],
        size_ratio: float = 1.0,
    ) -> List[DetectedCell]:
        """One detection per cell, live or dead by the look of the whole cell."""
        scale = prep.scale_factor
        um = grid.calibration.px_per_micron * scale
        separation = SEPARATE_FREE_UM if params.grid_mode == GridMode.FREE_FOV else SEPARATE_UM
        blur_um, core_um, body_um, separate_um = (
            v * size_ratio for v in (BODY_BLUR_UM, BODY_CORE_UM, BODY_UM, separation)
        )
        ring_um = tuple(v * size_ratio for v in BODY_RING_UM)
        if ring_um[1] * um > min(luma.shape) * 0.35:
            return []
        hsv_h, hsv_s, hsv_v = hsv
        lab_l, lab_a, lab_b = lab
        deviation = np.minimum(np.abs(luma - 1.0), 0.4) * prep.fov_mask
        body = ndimage.gaussian_filter(deviation, blur_um * um)
        size = max(3, int(body_um * um) | 1)
        inside = ndimage.distance_transform_edt(np.pad(prep.fov_mask, 1))[1:-1, 1:-1] > 0.5 * params.min_cell_diameter_um * um
        # Blur takes contrast from cells of only a few pixels
        gain = float(np.clip(TYPICAL_CELL_UM * um / FULL_CONTRAST_PX, 0.5, 1.0))
        rows, cols = np.nonzero((body == ndimage.maximum_filter(body, size=size)) & (body >= gain * BODY_PEAK_MIN) & inside)
        centers, strongest = CellDetector._split_peaks(rows, cols, hits, deviation, scale, um, separate_um)
        # Faint stain barely changes the brightness, so it gets candidates of its own
        tint_map = ndimage.gaussian_filter(excess, 4.5 * um)
        tint_map -= ndimage.gaussian_filter(excess, 12.0 * um)
        rim = ndimage.distance_transform_edt(np.pad(prep.fov_mask, 1))[1:-1, 1:-1]
        faint = (tint_map == ndimage.maximum_filter(tint_map, size=max(3, int(10.0 * um) | 1))) & (tint_map > 0.25 * PALE_BLUE)
        pale = np.argwhere(faint & (rim > 12.0 * um))[:, ::-1]
        off_line = prep.fov_mask & ~grid.grid_mask
        grain = np.abs(excess - ndimage.gaussian_filter(excess, 1.5 * um))[off_line]
        tint_noise = 1.5 * float(np.median(grain)) if grain.size else 0.0
        if not len(centers) and not len(pale):
            return []
        centers, strongest = (np.asarray(v, dtype=np.float64).reshape(-1, 2) for v in (centers, strongest))
        n_body = len(centers)
        centers, strongest = np.vstack([centers, pale]), np.vstack([strongest, pale])
        h, w = luma.shape
        near = np.clip(np.stack([centers, strongest]), 0, (w - 1, h - 1)).astype(int)
        nulls = [
            np.zeros(len(xy)) if grid.rulings is None else GridDetector.repeated_level(body, grid.rulings, xy[:, 1], xy[:, 0])
            for xy in near
        ]
        neighbors = cKDTree(centers)

        n = int(np.ceil(ring_um[1] * um)) + 1
        yy, xx = np.mgrid[-n:n + 1, -n:n + 1]
        dist = np.hypot(yy, xx) / um
        core, disc = dist <= max(core_um, 1.6 / um), dist <= max(body_um, 2.3 / um)
        ring = (dist >= ring_um[0]) & (dist <= ring_um[1])
        sector = np.floor(((np.arctan2(yy, xx) + np.pi) / (2.0 * np.pi)) * 8.0).astype(int) % 8
        core_sectors = [core & (sector == k) for k in range(8)]
        core_sectors = [m for m in core_sectors if m.any()]
        light, blue, band, seen = (
            np.pad(a, n, mode=mode) for a, mode in ((luma, "edge"), (excess, "edge"), (grid.grid_mask, "constant"), (prep.fov_mask, "constant"))
        )
        tree = cKDTree([(c.x * scale, c.y * scale) for c in hits]) if hits else None

        found: List[DetectedCell] = []
        def look(col: int, row: int, usual: float, only_pale: bool) -> Optional[Tuple[bool, bool, float, np.ndarray, float]]:
            """Judge the object around a point: (stained by default, by the user's thresholds, contrast, patch, level)."""
            at = np.s_[row:row + 2 * n + 1, col:col + 2 * n + 1]
            visible = seen[at]
            around = ring & visible
            peak, spare = body[row, col], body[row, col] - usual
            on_ruling = band[at][core].mean() > ON_RULING
            if around.sum() < 0.3 * ring.sum() or (on_ruling and (only_pale or spare < RULING_EXCESS / gain)):
                return None
            ease = gain if spare >= gain * RULING_EXCESS and not band[at][disc].any() else 1.0
            patch, tint = light[at], blue[at]
            level = float(np.median(patch[around]))
            inner, whole = patch[core] - level, patch[disc & visible] - level
            tone = float(np.median(tint[around]))
            stain = float(tint[core].mean()) - tone
            all_around = float(np.sort([tint[m].mean() for m in core_sectors])[1]) - tone

            loss, texture = -float(inner.mean()), float(inner.std())

            def is_stained(p: DetectionParams) -> bool:
                strictness = p.blue_excess_threshold / STAIN_DEFAULTS.blue_excess_threshold
                if only_pale:
                    return (
                        stain >= max(PALE_BLUE * strictness, 5.0 * tint_noise / np.sqrt(core.sum()))
                        and all_around >= 0.65 * PALE_BLUE * strictness
                        and loss >= -PALE_DARK and stain >= PALE_BLUE_SHARE * loss
                    )
                return stain >= STAIN_BLUE * strictness and all_around >= 0.4 * STAIN_BLUE * strictness and loss >= -STAIN_DARK

            stained = is_stained(STAIN_DEFAULTS)
            if only_pale:
                sides = [tint[around & (sector == k)] for k in range(8)]
                uneven = max(float(np.mean(v)) for v in sides if v.size) - tone > 0.6 * stain + 0.004
                if not stained or uneven or texture > (PALE_TEXTURE_MAX if stain < PALE_CLEAR else 0.12):
                    return None
            elif stained:
                if texture > STAIN_TEXTURE_MAX:
                    return None
            else:
                rim_level, bright = np.percentile(whole, (10, 95))
                ringed = rim_level <= ease * LIVE_RIM and bright >= ease * LIVE_BRIGHT and bright - rim_level >= ease * LIVE_RANGE
                if on_ruling and loss >= DARK_REMNANT:
                    return None
                solid = -loss >= SOLID_BRIGHT and peak >= SOLID_PEAK and (not on_ruling or spare >= SOLID_EXCESS)
                if peak < ease * LIVE_PEAK_MIN or not (ringed or solid):
                    return None
            return stained, is_stained(params), float(inner.mean()), np.where(visible, patch - level, 0.0), float(peak)

        for index in range(len(centers)):
            only_pale = index >= n_body
            if index == n_body:
                taken = np.array([(c.x * scale, c.y * scale, (18.0 if c.is_live else 10.0) * um) for c in found]).reshape(-1, 3)
            if only_pale and np.any(np.hypot(taken[:, 0] - centers[index][0], taken[:, 1] - centers[index][1]) < taken[:, 2]):
                continue  # the shaded side of a live cell, or a dead cell found already
            # A wide cell can have its peak on the rim; the strongest hit is then nearer to its center
            for (col, row), null in ((xy[index], usual[index]) for xy, usual in zip(near, nulls)):
                seen_as = look(col, row, null, only_pale)
                if seen_as is not None:
                    break
            else:
                continue
            stained, dead_call, contrast, patch, peak = seen_as
            # Extent of the object: everything that deviates by a good part of its maximum and hangs together
            strength = np.abs(patch) * (dist <= 1.2 * 0.5 * params.max_cell_diameter_um)
            for i in neighbors.query_ball_point((col, row), 2.0 * n):
                if i != index and i < n_body:  # pixels closer to another object belong to that one
                    dx, dy = centers[i] - centers[index]
                    strength = strength * (xx * dx + yy * dy <= 0.5 * (dx * dx + dy * dy))
            region = strength > 0.3 * np.percentile(strength[disc], 90)
            labels, _ = ndimage.label(region)
            touching = labels[core & region]
            region = labels == np.bincount(touching).argmax() if touching.size else core
            circularity, aspect = CellDetector._region_shape(region)
            if aspect > params.max_aspect_ratio:
                continue
            radius = float(np.sqrt(region.sum() / np.pi))
            radius = min(max(radius, 0.5 * params.min_cell_diameter_um * um), 0.5 * params.max_cell_diameter_um * um)

            # Diagnostic values come from the strongest hit on this cell, or directly from core pixels if none
            own = [hits[i] for i in tree.query_ball_point((col, row), max(radius, body_um * um))] if tree else []
            own = [c for c in own if c.is_live != stained] or own
            best = max(own, key=lambda c: abs(c.core_contrast), default=None)
            if best is not None:
                c_hue, c_sat, c_val = best.hue, best.saturation, best.value
                c_lab_l, c_lab_a, c_lab_b = best.lab_l, best.lab_a, best.lab_b
            else:
                core_r = max(core_um * um, 1.6)
                ir = max(1, int(np.ceil(core_r)))
                y0, y1 = max(0, row - ir), min(h, row + ir + 1)
                x0, x1 = max(0, col - ir), min(w, col + ir + 1)
                py, px = np.mgrid[y0:y1, x0:x1]
                cm = ((px - col) ** 2 + (py - row) ** 2) <= core_r * core_r
                if not np.any(cm):
                    cm = np.ones((y1 - y0, x1 - x0), dtype=bool)
                c_hue = round(float(CellDetector._circular_hue_mean(hsv_h[y0:y1, x0:x1][cm])), 1)
                c_sat = round(float(np.mean(hsv_s[y0:y1, x0:x1][cm])), 3)
                c_val = round(float(np.mean(hsv_v[y0:y1, x0:x1][cm])), 3)
                c_lab_l = round(float(np.mean(lab_l[y0:y1, x0:x1][cm])), 2)
                c_lab_a = round(float(np.mean(lab_a[y0:y1, x0:x1][cm])), 2)
                pb = lab_b[y0:y1, x0:x1][cm]
                fin = np.isfinite(pb)
                if not np.any(fin):
                    disc_r = max(body_um * um, 2.3)
                    dr = max(1, int(np.ceil(disc_r)))
                    dy0, dy1 = max(0, row - dr), min(h, row + dr + 1)
                    dx0, dx1 = max(0, col - dr), min(w, col + dr + 1)
                    dpy, dpx = np.mgrid[dy0:dy1, dx0:dx1]
                    dm = ((dpx - col) ** 2 + (dpy - row) ** 2) <= disc_r * disc_r
                    pb = lab_b[dy0:dy1, dx0:dx1][dm]
                    fin = np.isfinite(pb)
                c_lab_b = round(float(np.mean(pb[fin])) if np.any(fin) else 0.0, 2)
            found.append(DetectedCell(
                id=len(dead_calls),
                x=round(float(col) / scale, 2),
                y=round(float(row) / scale, 2),
                radius_px=round(radius / scale, 2),
                diameter_um=round(2.0 * radius / um, 2),
                area_px=round(float(np.pi * (radius / scale) ** 2), 1),
                circularity=round(circularity, 3),
                solidity=best.solidity if best else 1.0,
                is_live=not stained,
                confidence=round(float(np.clip(0.5 + 2.0 * peak, 0.5, 0.99)), 3),
                hue=c_hue,
                saturation=c_sat,
                value=c_val,
                lab_l=c_lab_l,
                lab_a=c_lab_a,
                lab_b=c_lab_b,
                core_contrast=round(contrast, 3),
                was_clump_split=any(c.was_clump_split for c in own),
                outer_radius_px=0.0 if stained else round(radius / scale, 2),
            ))
            dead_calls.append(dead_call)
        return found

    @staticmethod
    def _ring_lab_b(cells: List[DetectedCell], lab_b: np.ndarray, scale: float) -> np.ndarray:
        """Median b* over 16 directions in the dark ring around each bright core."""
        theta = np.linspace(0.0, 2.0 * np.pi, 16, endpoint=False)
        x, y, r = (np.array([getattr(c, k) for c in cells])[:, None, None] * scale for k in ("x", "y", "radius_px"))
        radii = r * np.array([0.8, 1.0, 1.2])[None, :, None]
        coords = [y + radii * np.sin(theta), x + radii * np.cos(theta)]
        ring = ndimage.map_coordinates(np.nan_to_num(lab_b), coords, order=1, mode="nearest")
        return np.median(ring.mean(axis=1), axis=1)

    @staticmethod
    def _drop_gaps(live: List[DetectedCell], dark: List[DetectedCell], lab_b: np.ndarray, scale: float) -> List[DetectedCell]:
        """Remove "live" hits that are the bright gap between touching dead cells: blue ring, dead cells around it."""
        stained = [c for c in dark if not c.is_live]
        if not live or len(stained) < 2:
            return live
        x, y, r = (np.array([getattr(c, k) for c in stained]) for k in ("x", "y", "radius_px"))
        ring = CellDetector._ring_lab_b(live, lab_b, scale)
        return [
            c for c, b in zip(live, ring)
            if not c.is_live or b > NEUTRAL_RING_LAB_B or np.sum(np.hypot(x - c.x, y - c.y) < c.outer_radius_px + r) < 2
        ]

    @staticmethod
    def _drop_rim_fragments(
        dark: List[DetectedCell], live: List[DetectedCell], lab_b: Optional[np.ndarray] = None, scale: float = 1.0
    ) -> List[DetectedCell]:
        """Remove dark hits that are pieces of a bright-core cell: unstained rim, or a pale blue color fringe.

        Stronger blue is a fringe too if the opposite side of the cell is yellow, as when red and blue are
        shifted against each other. That needs ``lab_b`` at working resolution.
        """
        if not dark or not live:
            return dark
        coords = np.array([(c.x, c.y) for c in live])
        outer = np.array([c.outer_radius_px for c in live])
        # Only a live cell has a color fringe. Bright spots with a blue ring must not remove the dead cells around them.
        neutral = np.ones(len(live), dtype=bool) if lab_b is None else CellDetector._ring_lab_b(live, lab_b, scale) > NEUTRAL_RING_LAB_B

        def is_fragment(c: DetectedCell) -> bool:
            dist = np.hypot(coords[:, 0] - c.x, coords[:, 1] - c.y)
            if c.is_live:
                return bool(np.any(dist < DARK_GHOST_DIST * outer))
            near = np.flatnonzero((dist < outer) & neutral)
            if near.size and (c.lab_b > FRINGE_LAB_B or np.any(dist[near] < INSIDE_DIST * outer[near])):
                return True
            if lab_b is None:
                return False
            half = max(1, int(round(0.58 * c.radius_px * scale)))
            for col, row in np.round((2.0 * coords[near] - (c.x, c.y)) * scale).astype(int):
                patch = lab_b[max(0, row - half):max(0, row + half + 1), max(0, col - half):max(0, col + half + 1)]
                if np.any(np.isfinite(patch)) and float(np.nanmean(patch)) > -FRINGE_MIRROR * c.lab_b:
                    return True
            return False

        return [c for c in dark if not is_fragment(c)]

    @staticmethod
    def _hits_crowd_cells(hits: List[DetectedCell], whole: List[DetectedCell], prep: PreprocessedImage, grid: GridAnalysis) -> bool:
        """True if whole cells have clearly more than one hit each, as textured or phase-contrast cells do."""
        if not hits or not whole:
            return False
        tree = cKDTree([(c.x, c.y) for c in whole])
        gap, _ = tree.query([(c.x, c.y) for c in hits])
        return float(np.count_nonzero(gap <= TYPICAL_CELL_UM * grid.calibration.px_per_micron)) > CLEAN_HIT_RATIO * len(whole)

    @staticmethod
    def _beside_cells(hits: List[DetectedCell], whole: List[DetectedCell]) -> Tuple[np.ndarray, np.ndarray, float]:
        """Which hits lie inside which whole cell (hits x cells), which lie beside all of them, and the usual contrast inside."""
        if not hits or not whole:
            return np.zeros((len(hits), len(whole)), dtype=bool), np.ones(len(hits), dtype=bool), 0.0
        at, centers = (np.array([(c.x, c.y) for c in group]) for group in (hits, whole))
        size, radius = (np.array([max(c.radius_px, c.outer_radius_px) for c in group]) for group in (hits, whole))
        gap = np.hypot(*(at[:, None, :] - centers[None, :, :]).transpose(2, 0, 1))
        inside = gap < radius
        beside = np.all(gap > FOOTPRINT_REACH * radius + 0.5 * np.minimum(size[:, None], radius), axis=1)
        strength = np.abs([c.core_contrast for c in hits])[inside.any(axis=1)]
        return inside, beside, float(np.median(strength)) if strength.size else 0.0

    @staticmethod
    def _hits_are_fragments(
        hits: List[DetectedCell], whole: List[DetectedCell], prep: PreprocessedImage, grid: GridAnalysis
    ) -> bool:
        """True in a view without a grid if textured cells gave several hits each, or a halo of weak hits around them."""
        if len(whole) < FRAGMENT_MIN_CELLS:
            return False
        view_um2 = max(np.count_nonzero(prep.fov_mask) / (grid.calibration.px_per_micron * prep.scale_factor) ** 2, 1.0)
        if sum(np.pi * (0.5 * c.diameter_um) ** 2 for c in hits) > MAX_HIT_FILL * view_um2:
            return False
        inside, beside, usual = CellDetector._beside_cells(hits, whole)
        weak = beside & (np.abs([c.core_contrast for c in hits]) < SMALL_CELL_CONTRAST * usual)
        several = np.mean(np.count_nonzero(inside, axis=0) >= 2) >= FRAGMENT_SHARE
        return bool(
            (several and CellDetector._hits_crowd_cells(hits, whole, prep, grid)) or np.count_nonzero(weak) >= len(whole)
        )

    @staticmethod
    def _small_cells_between(
        hits: List[DetectedCell],
        whole: List[DetectedCell],
        prep: PreprocessedImage,
        grid: GridAnalysis,
        params: DetectionParams,
    ) -> List[DetectedCell]:
        """Lymphocytes and other small cells beside the whole cells, among which they mostly blur away.

        Only hits clear of every whole cell and as distinct as those inside them are taken, one per cell. A few of
        them are dirt, so they have to form a population of their own.
        """
        _, beside, usual = CellDetector._beside_cells(hits, whole)
        floor = max(SMALL_CELL_CONTRAST_MIN, SMALL_CELL_CONTRAST * usual)
        strongest = sorted((c for c, free in zip(hits, beside) if free), key=lambda c: -abs(c.core_contrast))
        ppm = grid.calibration.px_per_micron
        separate = SEPARATE_UM * CellDetector._body_scale(params)
        small: List[DetectedCell] = []
        for c in strongest:
            if abs(c.core_contrast) < floor:
                break
            if c.diameter_um >= SMALL_CELL_UM or CellDetector._mostly_on_rulings([c], prep, grid):
                continue
            if all(
                math.hypot(c.x - o.x, c.y - o.y) >= ppm * max(separate, 0.5 * SEPARATE_RADII * (c.diameter_um + o.diameter_um))
                for o in small
            ):
                small.append(c)
        # Only the counting box decides: the letters engraved beside a grid give many small hits too
        n_small, n_whole = (
            sum(CountingEngine.map_to_square(c.x, c.y, grid.calibration) is not None for c in group) for group in (small, whole)
        )
        expected = params.expected_diameter_um < SMALL_CELL_UM
        ratio = SMALL_CELLS_RATIO_FREE if params.grid_mode == GridMode.FREE_FOV else SMALL_CELLS_RATIO
        return small if n_small >= SMALL_CELLS_MIN and (expected or n_small >= ratio * n_whole) else []

    @staticmethod
    def _mostly_on_rulings(cells: List[DetectedCell], prep: PreprocessedImage, grid: GridAnalysis) -> bool:
        h, w = grid.grid_mask.shape
        s = prep.scale_factor
        return bool(cells) and np.mean([grid.grid_mask[min(h - 1, int(c.y * s)), min(w - 1, int(c.x * s))] for c in cells]) > 0.5

    @staticmethod
    def _share_on_rulings(cells: List[DetectedCell], prep: PreprocessedImage, grid: GridAnalysis) -> float:
        """Share of the counted cells whose center is on a ruling, or 0 if it is too small to matter."""
        h, w = grid.grid_mask.shape
        counted = [c for c in cells if c.is_included]
        if len(counted) < ON_RULING_MIN_CELLS or not grid.grid_mask.any():
            return 0.0
        rows = [min(h - 1, int(c.y * prep.scale_factor)) for c in counted]
        cols = [min(w - 1, int(c.x * prep.scale_factor)) for c in counted]
        share = float(np.mean(grid.grid_mask[rows, cols]))
        return share if share >= ON_RULING_SHARE else 0.0

    @staticmethod
    def _foreign_objects(
        luma: np.ndarray, excess: np.ndarray, prep: PreprocessedImage, grid: GridAnalysis, params: DetectionParams
    ) -> Tuple[np.ndarray, int]:
        """Mask of lint fibers and of dark areas far larger than a cell, and the number of the latter.

        Their share of the view is left on ``grid`` as ``large_blob_fov_fraction``.
        """
        grid.large_blob_fov_fraction = 0.0
        um = grid.calibration.px_per_micron * prep.scale_factor
        foreign = np.zeros(luma.shape, dtype=bool)
        if grid.grid_mask.any() and not params.enable_grid_suppression:
            return foreign, 0  # the rulings themselves are still in the image
        dark = ((luma < 1.0 - FOREIGN_DARK) | (excess > FOREIGN_DARK)) & prep.fov_mask
        labels, _ = ndimage.label(dark)
        for index, box in enumerate(ndimage.find_objects(labels), start=1):
            if max(box[0].stop - box[0].start, box[1].stop - box[1].start) < FIBER_MIN_LENGTH_UM * um:
                continue
            region = np.pad(labels[box] == index, 1)
            if CellDetector._is_fiber(region, um):
                foreign[box] |= region[1:-1, 1:-1]

        # Flat-fielding evens out the middle of a wide dark area, so these are judged by the photo itself, relative
        # to what is usual in that part of the view. Rulings and single cells are narrower than the probe.
        raw = prep.rgb @ np.array([0.299, 0.587, 0.114], dtype=np.float32)
        dark = (raw < LARGE_AREA_DARK * CellDetector._local_brightness(raw, prep.fov_mask)) & prep.fov_mask & ~foreign
        reach = max(4.0, LARGE_AREA_PROBE_UM * um)
        if reach > min(luma.shape) * 0.4:
            return foreign, 0
        dark = ndimage.distance_transform_edt(np.pad(dark, 1))[1:-1, 1:-1] > reach
        count = 0
        blobs = np.zeros(luma.shape, dtype=bool)
        if dark.any():
            distance = ndimage.distance_transform_edt(~dark)
            # Neighbors belong together: a shaded part of the view is cut into dark squares by the rulings
            labels, _ = ndimage.label(distance <= reach + LARGE_AREA_MARGIN_UM * um)
            labels[distance > reach] = 0
            sizes = np.bincount(labels.ravel())
            sizes[0] = 0
            rim = ndimage.distance_transform_edt(np.pad(prep.fov_mask, 1))[1:-1, 1:-1] < LARGE_AREA_MARGIN_UM * um
            for index in np.flatnonzero(sizes > LARGE_AREA_CELLS * np.pi * (0.5 * params.max_cell_diameter_um * um) ** 2):
                region = labels == index
                # Uneven light also darkens wide areas, but these touch the rim of the view or are drawn out into bands
                compact = ndimage.distance_transform_edt(region).max() >= 0.4 * np.sqrt(sizes[index] / np.pi)
                if not compact or rim[region].mean() >= 0.02:
                    continue
                gap = ndimage.distance_transform_edt(~region) / um
                around = (gap > LARGE_AREA_MARGIN_UM) & (gap < 3.0 * LARGE_AREA_MARGIN_UM) & prep.fov_mask
                if around.any() and np.median(raw[region]) < LARGE_AREA_CONTRAST * np.median(raw[around]):
                    foreign |= gap <= LARGE_AREA_MARGIN_UM
                    blobs |= gap <= reach / um  # undoes the erosion by ``reach``
                    count += 1
            grid.large_blob_fov_fraction = float(np.count_nonzero(blobs & prep.fov_mask) / np.count_nonzero(prep.fov_mask))
        return foreign, count

    @staticmethod
    def _foreground_pct(
        luma: np.ndarray,
        bg: float,
        noise: float,
        cells: List[DetectedCell],
        foreign: np.ndarray,
        prep: PreprocessedImage,
        grid: GridAnalysis,
    ) -> Tuple[float, float]:
        """Share of the visible glass that shows anything at all, and the share that no detected cell explains (%).

        Neither depends on the count being right: where cells merge into a carpet and the detector gives up, the
        texture is still there. Rulings, lint and the rim of the view are left out of both.
        """
        h, w = luma.shape
        scale = prep.scale_factor
        side = max(2, int(round(TILE_UM * grid.calibration.px_per_micron * scale)))
        rows, cols = h // side, w // side
        if min(rows, cols) < 4:
            return 0.0, 0.0

        def tiles(a: np.ndarray) -> np.ndarray:
            blocks = a[:rows * side, :cols * side].reshape(rows, side, cols, side)
            return blocks.mean(axis=(1, 3), dtype=np.float64)

        glass = ndimage.binary_erosion(prep.fov_mask, iterations=side)
        if prep.vignette_detected:
            rim = ndimage.distance_transform_edt(np.pad(prep.fov_mask, 1))[1:-1, 1:-1]
            glass &= rim > TILE_RIM_UM * grid.calibration.px_per_micron * scale
        if grid.grid_mask.any():
            glass &= ~ndimage.binary_dilation(grid.grid_mask, iterations=2)
        blob_share = getattr(grid, "large_blob_fov_fraction", 0.0)
        usable = tiles(glass & ~foreign) > 0.999
        if usable.sum() < 16:
            return (100.0 * blob_share,) * 2
        level = tiles(luma)
        texture = np.sqrt(np.maximum(tiles(np.square(luma, dtype=np.float64)) - level ** 2, 0.0))
        rough = texture > max(TILE_CONTRAST, TILE_NOISE * noise)
        # Brightness drifts toward the rim of an eyepiece view, so each tile is compared with the smooth glass near it
        smooth = (usable & ~rough).astype(np.float64)
        nearby = [ndimage.gaussian_filter(a, TILE_BACKGROUND, mode="constant") for a in (smooth * level, smooth)]
        background = (nearby[0] + 0.05 * bg) / (nearby[1] + 0.05)
        shown = usable & (rough | (np.abs(level - background) > TILE_CONTRAST))

        explained = np.zeros((h, w), dtype=bool)
        for cell in cells:
            cx, cy = cell.x * scale, cell.y * scale
            reach = TILE_REACH * max(cell.outer_radius_px, cell.radius_px) * scale
            y0, y1 = max(0, int(cy - reach)), min(h, int(cy + reach) + 2)
            x0, x1 = max(0, int(cx - reach)), min(w, int(cx + reach) + 2)
            yy, xx = np.ogrid[y0:y1, x0:x1]
            explained[y0:y1, x0:x1] |= (xx - cx) ** 2 + (yy - cy) ** 2 <= reach * reach
        unknown = shown & (tiles(explained) < TILE_SHARE)
        open_share = 100.0 * (1.0 - blob_share) / usable.sum()
        occupied = open_share * shown.sum() + 100.0 * blob_share
        unexplained = open_share * unknown.sum() + 100.0 * blob_share
        if blob_share >= LARGE_BLOB_SATURATED_FOV:
            unexplained = max(unexplained, UNEXPLAINED_SATURATED_PCT)
        return float(min(occupied, 100.0)), float(min(unexplained, 100.0))

    @staticmethod
    def _is_fiber(region: np.ndarray, um: float) -> bool:
        """Long, solid and evenly wide. A row of touching cells is as long, but narrows between them."""
        width = ndimage.distance_transform_edt(region)
        ridge = width[(width == ndimage.maximum_filter(width, size=3)) & (width > 0.5 * width.max())]
        half = float(np.median(ridge))
        length = float(region.sum()) / (2.0 * half)
        circularity, aspect = CellDetector._region_shape(region)
        if length < max(FIBER_MIN_LENGTH_UM * um, FIBER_ASPECT * 2.0 * half) or circularity >= 0.45:
            return False
        if ndimage.binary_fill_holes(region).sum() > 1.15 * region.sum():
            return False
        return aspect > FIBER_ASPECT and half <= 0.5 * FIBER_MAX_WIDTH_UM * um and float(np.std(ridge)) <= 0.15 * half + 0.35

    @staticmethod
    def _local_brightness(raw: np.ndarray, fov_mask: np.ndarray, tiles: int = 7) -> np.ndarray:
        """Usual background level around each pixel, from the brighter part of a coarse set of tiles."""
        h, w = raw.shape
        overall = float(np.percentile(raw[fov_mask], 70)) if fov_mask.any() else 1.0
        levels = np.full((tiles, tiles), overall, dtype=np.float32)
        for i, rows in enumerate(np.array_split(np.arange(0, h, 4), tiles)):
            for j, cols in enumerate(np.array_split(np.arange(0, w, 4), tiles)):
                values = raw[np.ix_(rows, cols)][fov_mask[np.ix_(rows, cols)]]
                if values.size >= 12:
                    levels[i, j] = np.percentile(values, 70)
        levels = np.maximum(levels, 0.85 * ndimage.median_filter(levels, size=3, mode="nearest"))  # tiles inside a dark area
        at = np.meshgrid((np.arange(h) + 0.5) * tiles / h - 0.5, (np.arange(w) + 0.5) * tiles / w - 0.5, indexing="ij")
        return np.maximum(ndimage.map_coordinates(levels, at, order=1, mode="nearest"), 0.02)

    @staticmethod
    def _region_shape(mask: np.ndarray) -> Tuple[float, float]:
        """Compute circularity and principal-axis aspect ratio for a binary region mask."""
        area = float(mask.sum())
        if area <= 3:
            return 0.0, 99.0
        # Perimeter via morphological erosion boundary
        eroded = ndimage.binary_erosion(mask)
        perim = float(np.sum(mask & (~eroded)))
        # Discrete boundary perimeter adjustment for small regions
        perim_adj = max(perim * 1.08, 1.0)
        circ = float(np.clip((4.0 * np.pi * area) / (perim_adj * perim_adj), 0.0, 1.0))

        ys, xs = np.where(mask)
        dy = ys - ys.mean()
        dx = xs - xs.mean()
        cov_xx = float(np.mean(dx * dx)) + 0.15
        cov_yy = float(np.mean(dy * dy)) + 0.15
        cov_xy = float(np.mean(dx * dy))
        trace = cov_xx + cov_yy
        det = cov_xx * cov_yy - cov_xy * cov_xy
        disc = max(0.0, trace * trace * 0.25 - det)
        lam1 = trace * 0.5 + np.sqrt(disc)
        lam2 = max(trace * 0.5 - np.sqrt(disc), 1e-4)
        aspect = float(np.sqrt(lam1 / lam2))
        return circ, aspect

    @staticmethod
    def _patch_morphology(
        weights: np.ndarray,
        fg_patch: np.ndarray,
        body_mask: np.ndarray,
        precomputed_circ: Optional[float] = None,
    ) -> Tuple[float, float, float]:
        """Compute intensity-weighted aspect ratio, local fill solidity, and circularity."""
        w_sum = float(weights.sum())
        if w_sum <= 1e-6:
            return 99.0, 0.0, 0.0
        h, w = weights.shape
        yy, xx = np.mgrid[0:h, 0:w]
        my = float(np.sum(yy * weights) / w_sum)
        mx = float(np.sum(xx * weights) / w_sum)
        dy = yy - my
        dx = xx - mx
        cov_xx = float(np.sum(weights * dx * dx) / w_sum) + 0.25
        cov_yy = float(np.sum(weights * dy * dy) / w_sum) + 0.25
        cov_xy = float(np.sum(weights * dx * dy) / w_sum)
        trace = cov_xx + cov_yy
        det = cov_xx * cov_yy - cov_xy * cov_xy
        disc = max(0.0, trace * trace * 0.25 - det)
        lam1 = trace * 0.5 + np.sqrt(disc)
        lam2 = max(trace * 0.5 - np.sqrt(disc), 1e-4)
        aspect = float(np.sqrt(lam1 / lam2))

        # Solidity proxy: fraction of candidate body disk with meaningful foreground or signal
        thresh = float(np.max(weights)) * 0.22
        active = (weights >= thresh) | (fg_patch & body_mask)
        body_area = float(np.sum(body_mask))
        solidity = float(np.clip(np.sum(active & body_mask) / max(body_area, 1.0), 0.0, 1.0))
        # Blend with compactness (1 / aspect) for circularity when watershed circ not provided
        circ = precomputed_circ if precomputed_circ is not None else float(np.clip((1.0 / max(aspect, 1.0)) * 0.75 + 0.25 * solidity, 0.0, 1.0))
        return aspect, max(solidity, 0.72 if precomputed_circ is not None else solidity), circ

    @staticmethod
    def _circular_hue_mean(hues_deg: np.ndarray) -> float:
        if hues_deg.size == 0:
            return 0.0
        rad = np.deg2rad(hues_deg)
        sin_m = float(np.mean(np.sin(rad)))
        cos_m = float(np.mean(np.cos(rad)))
        ang = float(np.rad2deg(np.arctan2(sin_m, cos_m)))
        return ang + 360.0 if ang < 0 else ang

    @staticmethod
    def _circle_iou(a: DetectedCell, b: DetectedCell) -> float:
        d = float(np.hypot(a.x - b.x, a.y - b.y))
        r1, r2 = a.radius_px, b.radius_px
        if d >= r1 + r2:
            return 0.0
        if d <= abs(r1 - r2):
            inter = np.pi * min(r1, r2) ** 2
        else:
            r1s, r2s = r1 * r1, r2 * r2
            alpha = np.arccos(np.clip((d * d + r1s - r2s) / (2.0 * d * r1), -1.0, 1.0))
            beta = np.arccos(np.clip((d * d + r2s - r1s) / (2.0 * d * r2), -1.0, 1.0))
            inter = r1s * alpha + r2s * beta - 0.5 * np.sqrt(
                max(0.0, (-d + r1 + r2) * (d + r1 - r2) * (d - r1 + r2) * (d + r1 + r2))
            )
        union = np.pi * (r1 * r1 + r2 * r2) - inter
        return float(inter / max(union, 1e-6))

    @staticmethod
    def _nms_circles(cells: List[DetectedCell], iou_threshold: float) -> List[DetectedCell]:
        if len(cells) <= 1:
            return cells
        # Prioritize higher confidence, with slight preference for watershed-refined / higher contrast detections
        ordered = sorted(cells, key=lambda c: (c.confidence, abs(c.core_contrast)), reverse=True)
        coords = np.array([(c.x, c.y) for c in ordered], dtype=np.float64)
        radii = np.array([c.radius_px for c in ordered], dtype=np.float64)
        max_r = float(np.max(radii))
        tree = cKDTree(coords)
        suppressed = np.zeros(len(ordered), dtype=bool)
        kept: List[DetectedCell] = []
        for idx, cand in enumerate(ordered):
            if suppressed[idx]:
                continue
            kept.append(cand)
            search_r = cand.radius_px + max_r
            for nbr in tree.query_ball_point(coords[idx], search_r):
                if nbr <= idx or suppressed[nbr]:
                    continue
                other = ordered[nbr]
                d = float(np.hypot(cand.x - other.x, cand.y - other.y))
                min_r = min(cand.radius_px, other.radius_px)
                if d < min_r * 0.72 or CellDetector._circle_iou(cand, other) >= iou_threshold:
                    suppressed[nbr] = True
        return kept

    @staticmethod
    def _focus(prep: PreprocessedImage, grid: GridAnalysis, cells: List[DetectedCell]) -> float:
        """Sharpness of the counted cells, or of the rulings on a nearly empty slide."""
        scale = prep.scale_factor
        return ImagePreprocessor.focus_score(
            prep, grid.grid_mask, grid.inpainted_luma, grid.calibration.px_per_micron * scale,
            [(c.x * scale, c.y * scale) for c in cells if c.is_included],
        )

    @staticmethod
    def _build_quality(prep: PreprocessedImage, params: DetectionParams, summary: CountSummary) -> QualityMetrics:
        """Judge the photo. Its codes are added to those of the summary, which are the full list for this image."""
        warnings = list(summary.warnings)
        status = "warn" if SMALL_NUCLEI_WARNING in warnings else "pass"  # the other texts are judged by QualityMetrics

        def warn(code: str, text: str, level: str = "warn") -> None:
            nonlocal status
            warnings.append(text)
            if code not in summary.warning_codes:
                summary.warning_codes.append(code)
            status = "fail" if "fail" in (status, level) else level

        if summary.range_status == "saturated":
            warn(WARNING_CODES.CROWDING_SATURATED, summary.range_reason)
        score, soft = prep.focus_score, params.min_focus_score
        if score < soft:
            failed = score < soft * FOCUS_FAIL_SHARE
            warn(
                WARNING_CODES.FOCUS_FAIL if failed else WARNING_CODES.FOCUS_SOFT,
                f"Low focus sharpness ({score:.0f} < {soft:.0f}); refocus microscope if counts look blurred.",
                "fail" if failed else "warn",
            )
        if prep.glare_ratio > params.max_glare_ratio:
            warn(
                WARNING_CODES.GLARE_HIGH,
                f"High glare/saturation ({prep.glare_ratio * 100:.1f}%); reduce condenser brightness.",
            )
        if prep.illumination_uniformity < MIN_UNIFORMITY:
            warn(
                WARNING_CODES.UNEVEN_LIGHTING,
                f"Uneven illumination ({prep.illumination_uniformity * 100:.0f}% uniformity); flat-field correction applied.",
            )
        return QualityMetrics(
            focus_score=prep.focus_score,
            glare_ratio=prep.glare_ratio,
            illumination_uniformity=round(prep.illumination_uniformity, 3),
            eyepiece_vignette_detected=prep.vignette_detected,
            fov_coverage_ratio=round(prep.fov_coverage, 3),
            warnings=warnings,
            qc_status=status,
        )

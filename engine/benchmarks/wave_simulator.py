"""Independent angular-spectrum wave-optics brightfield micrograph forward simulator.

Anti-inverse-crime synthetic generator for CytoCount Phase 5 validation and
differential fuzzing. Rather than painting hand-crafted Gaussian bright centers
and dark rings, live-cell Becke-line halos, polarity inversion through focus,
chromatic ruling fringes, and overlapping clump interference emerge directly
from partially coherent scalar wave propagation (Hopkins / Abbe source sum):

  - Thin dielectric sphere optical phase (n_cell > n_media) + Beer-Lambert
    Trypan Blue absorption across 3 wavelengths (R=625 nm, G=535 nm, B=460 nm)
  - Multi-slice angular-spectrum propagation with per-cell z offsets and
    positive/negative objective defocus (-25 um to +25 um)
  - Objective NA 0.25 with 10 discrete Kohler condenser source points +
    optional oblique condenser tilt
  - Phase-groove Neubauer rulings, 2-slice stacked 3-to-10-cell mixed live/dead
    clumps, optional air bubbles and elongated debris
  - Camera ISP pipeline: Poisson shot + Gaussian read noise, mild ISP denoise,
    phone-style unsharp masking, sRGB tone curve, and real JPEG 4:2:0 compression

Usage:
    PYTHONPATH=engine .venv/bin/python engine/benchmarks/wave_simulator.py --acceptance-check
"""

from __future__ import annotations

import argparse
import io
import json
import math
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image
from scipy import fft as sp_fft
from scipy import ndimage

# Three representative brightfield wavelengths in vacuum (microns)
WAVELENGTHS_UM: Tuple[float, float, float] = (0.625, 0.535, 0.460)  # R, G, B
N_MEDIUM: float = 1.335  # Aqueous saline / PBS refractive index
# Relative Trypan Blue absorption spectrum across (R, G, B): peaks near 590-610 nm
TRYPAN_ABSORPTION_RGB: Tuple[float, float, float] = (1.00, 0.70, 0.20)


@dataclass
class WaveCell:
    """Ground-truth physical cell in a wave-optics simulated slide."""

    x: float
    y: float
    z_um: float
    radius_px: float
    diameter_um: float
    is_live: bool
    slice_index: int
    clump_id: int = -1
    size_group: Optional[str] = None


@dataclass
class WaveSimConfig:
    """Physical and camera parameters for one wave-optics brightfield slide."""

    width: int = 512
    height: int = 512
    px_per_micron: float = 0.85
    grid_mode: str = "free_fov"  # "free_fov" or "single_square_1mm"
    defocus_um: float = 6.0  # >0: focused above cell (bright core); <0: below (inverted dark core)
    z_jitter_um: float = 2.0  # Per-cell axial settling spread
    objective_na: float = 0.25
    condenser_na: float = 0.14
    n_source_points: int = 10
    oblique_tilt_na: float = 0.0  # Off-axis condenser shift (0..0.10)
    oblique_tilt_angle_deg: float = 35.0
    density_per_mm2: float = 280.0
    viability_fraction: float = 0.80
    cell_diameter_um_range: Tuple[float, float] = (11.5, 16.5)
    bimodal_pbmc: bool = False  # True -> ~70% 7.5 um + ~30% 15 um
    clump_size: int = 1  # Max cells per clump (1..10; >=3 builds 2-slice stacked clusters)
    clump_fraction: float = 0.25  # Fraction of cells placed in multi-cell clumps when clump_size >= 2
    slice_gap_um: float = 10.5  # Axial separation between bottom and top stacked clump slices
    num_bubbles: int = 0
    num_debris: int = 2
    phase_rulings: bool = False  # Automatically enabled if grid_mode != "free_fov"
    lamp_temp_k: float = 5200.0  # 3200 K warm halogen .. 6800 K cool LED
    illumination_gradient: float = 0.10
    eyepiece_vignette: bool = False
    full_well_e: float = 4200.0  # Shot noise full-well capacity
    read_noise_e: float = 8.0
    denoise_sigma: float = 0.35
    sharpen_amount: float = 0.35
    sharpen_sigma: float = 1.0
    jpeg_quality: int = 86  # 0 disables JPEG; 70..95 applies real Pillow 4:2:0 JPEG
    dead_stain_mu: float = 0.17  # Peak red Beer-Lambert absorption coeff (1/um)
    live_delta_n: float = 0.036  # Refractive index contrast of live cytoplasm
    dead_delta_n: float = 0.020  # Lower contrast for permeabilized dead cell
    seed: int = 2800

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


@dataclass
class WaveSimResult:
    """Output of a single wave-optics simulation run."""

    image: Image.Image
    jpeg_bytes: bytes
    cells: List[WaveCell]
    config: WaveSimConfig
    px_per_micron: float
    grid_origin_xy: Tuple[float, float]
    grid_span_px: float
    elapsed_sec: float
    metadata: Dict[str, Any] = field(default_factory=dict)


class _SpatialHash2D:
    """Fast deterministic spatial hash for 2D cell placement within a z-slice."""

    def __init__(self, cell_size: float = 20.0) -> None:
        self.cell_size = max(4.0, float(cell_size))
        self.buckets: Dict[Tuple[int, int], List[Tuple[float, float, float]]] = {}

    def _key(self, x: float, y: float) -> Tuple[int, int]:
        return int(math.floor(x / self.cell_size)), int(math.floor(y / self.cell_size))

    def can_place(self, cx: float, cy: float, r: float, min_gap: float) -> bool:
        kx, ky = self._key(cx, cy)
        span = max(1, int(math.ceil((r * 2.5 * min_gap) / self.cell_size)))
        for ix in range(kx - span, kx + span + 1):
            for iy in range(ky - span, ky + span + 1):
                for gx, gy, gr in self.buckets.get((ix, iy), ()):
                    dmin = (r + gr) * min_gap
                    dx = cx - gx
                    dy = cy - gy
                    if dx * dx + dy * dy < dmin * dmin:
                        return False
        return True

    def add(self, cx: float, cy: float, r: float) -> None:
        self.buckets.setdefault(self._key(cx, cy), []).append((cx, cy, r))


def kelvin_to_rgb_gains(temp_k: float) -> Tuple[float, float, float]:
    """Approximate smooth brightfield microscope lamp RGB spectrum from color temperature (K)."""
    t = float(np.clip(temp_k, 2800.0, 7500.0))
    # Normalized relative to ~5400 K neutral daylight
    norm = (t - 5400.0) / 2200.0  # roughly -1.1 (warm halogen) .. +0.95 (cool LED)
    r = float(np.clip(1.0 - 0.14 * norm, 0.80, 1.18))
    g = float(np.clip(1.0 - 0.02 * norm, 0.92, 1.06))
    b = float(np.clip(1.0 + 0.16 * norm, 0.72, 1.18))
    peak = max(r, g, b)
    return (r / peak, g / peak, b / peak)


def _linear_to_srgb(linear: np.ndarray) -> np.ndarray:
    """Exact IEC 61966-2-1 linear light -> sRGB transfer function."""
    x = np.clip(linear, 0.0, 1.0).astype(np.float32)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(np.maximum(x, 1e-7), 1.0 / 2.4) - 0.055)


def _build_condenser_sources(
    n_points: int,
    condenser_na: float,
    tilt_na: float,
    tilt_angle_deg: float,
    objective_na: float,
) -> List[Tuple[float, float, float]]:
    """Build weighted condenser illumination NA coordinates (na_x, na_y, weight)."""
    n_pts = max(1, int(n_points))
    ang_rad = math.radians(tilt_angle_deg)
    tx = tilt_na * math.cos(ang_rad)
    ty = tilt_na * math.sin(ang_rad)
    na_cap = objective_na * 0.94

    raw: List[Tuple[float, float, float]] = [(tx, ty, 1.4)]
    if n_pts >= 4:
        n_inner = max(3, (n_pts - 1) // 3)
        n_outer = max(0, n_pts - 1 - n_inner)
        for i in range(n_inner):
            th = 2.0 * math.pi * i / n_inner
            raw.append((tx + 0.48 * condenser_na * math.cos(th), ty + 0.48 * condenser_na * math.sin(th), 1.0))
        for i in range(n_outer):
            th = 2.0 * math.pi * (i + 0.5) / max(1, n_outer)
            raw.append((tx + 0.88 * condenser_na * math.cos(th), ty + 0.88 * condenser_na * math.sin(th), 0.85))
    elif n_pts > 1:
        for i in range(n_pts - 1):
            th = 2.0 * math.pi * i / (n_pts - 1)
            raw.append((tx + 0.72 * condenser_na * math.cos(th), ty + 0.72 * condenser_na * math.sin(th), 1.0))

    clipped: List[Tuple[float, float, float]] = []
    for sx, sy, w in raw:
        r = math.hypot(sx, sy)
        if r > na_cap and r > 1e-6:
            scale = na_cap / r
            sx *= scale
            sy *= scale
        clipped.append((sx, sy, w))

    total_w = sum(w for _, _, w in clipped)
    return [(sx, sy, w / total_w) for sx, sy, w in clipped]


def _place_cells(
    cfg: WaveSimConfig,
    rng: np.random.Generator,
    px_per_um: float,
    origin_x: float,
    origin_y: float,
    span_x: float,
    span_y: float,
) -> List[WaveCell]:
    """Place isolated cells and 2-slice stacked 3-to-10-cell mixed live/dead clumps."""
    area_mm2 = (span_x / (px_per_um * 1000.0)) * (span_y / (px_per_um * 1000.0))
    target_total = max(0, int(round(cfg.density_per_mm2 * area_mm2)))
    if target_total == 0:
        return []

    max_d_um = 16.5 if cfg.bimodal_pbmc else cfg.cell_diameter_um_range[1]
    max_r_px = 0.5 * max_d_um * px_per_um
    margin = max(10.0, max_r_px * 1.15)
    lo_x = origin_x + margin
    hi_x = origin_x + span_x - margin
    lo_y = origin_y + margin
    hi_y = origin_y + span_y - margin
    if hi_x <= lo_x + 4.0 or hi_y <= lo_y + 4.0:
        return []

    def sample_diam() -> Tuple[float, Optional[str]]:
        if cfg.bimodal_pbmc:
            if rng.random() < 0.70:
                return float(rng.uniform(7.0, 8.2)), "small"
            return float(rng.uniform(14.0, 16.0)), "large"
        return float(rng.uniform(*cfg.cell_diameter_um_range)), None

    slice_hashes = [_SpatialHash2D(max(16.0, max_r_px * 1.6)) for _ in range(2)]
    cells: List[WaveCell] = []

    n_live_target = int(round(target_total * float(np.clip(cfg.viability_fraction, 0.0, 1.0))))
    live_flags = [True] * n_live_target + [False] * (target_total - n_live_target)
    rng.shuffle(live_flags)
    cursor = 0

    # 1) Place multi-cell clumps (including 2-slice stacked 3..10-cell mixed live/dead clumps)
    clump_budget = int(round(target_total * cfg.clump_fraction)) if cfg.clump_size >= 2 else 0
    clump_id = 0
    clump_placed = 0
    max_clump = int(np.clip(cfg.clump_size, 1, 10))
    while clump_placed + 2 <= clump_budget and cursor + 2 <= target_total:
        c_size = int(rng.integers(min(2, max_clump), max_clump + 1))
        c_size = min(c_size, target_total - cursor)
        # Seed clump anchor on slice 0
        d0, grp0 = sample_diam()
        r0 = 0.5 * d0 * px_per_um
        anchor: Optional[Tuple[float, float]] = None
        for _ in range(50):
            ax = float(rng.uniform(lo_x + r0, hi_x - r0))
            ay = float(rng.uniform(lo_y + r0, hi_y - r0))
            if slice_hashes[0].can_place(ax, ay, r0, 1.15):
                anchor = (ax, ay)
                break
        if anchor is None:
            break

        local_cells: List[WaveCell] = []
        ax, ay = anchor
        z0 = float(rng.normal(0.0, cfg.z_jitter_um * 0.5))
        slice_hashes[0].add(ax, ay, r0)
        local_cells.append(
            WaveCell(ax, ay, z0, r0, d0, is_live=live_flags[cursor], slice_index=0, clump_id=clump_id, size_group=grp0)
        )
        cursor += 1
        clump_placed += 1

        # Add remaining members around existing members across slice 0 (lower) and slice 1 (upper)
        for member_idx in range(1, c_size):
            if cursor >= target_total:
                break
            d_m, grp_m = sample_diam()
            r_m = 0.5 * d_m * px_per_um
            # For clumps of 3+, stack ~35% of members onto slice 1 (upper axial layer)
            use_upper = (c_size >= 3) and (member_idx >= 2) and (rng.random() < 0.38)
            s_idx = 1 if use_upper else 0
            placed_member = False
            for _ in range(40):
                parent = local_cells[int(rng.integers(0, len(local_cells)))]
                ang = float(rng.uniform(0.0, 2.0 * math.pi))
                if use_upper:
                    dist = (parent.radius_px + r_m) * float(rng.uniform(0.35, 0.88))
                else:
                    dist = (parent.radius_px + r_m) * float(rng.uniform(0.88, 1.06))
                mx = parent.x + dist * math.cos(ang)
                my = parent.y + dist * math.sin(ang)
                if not (lo_x <= mx <= hi_x and lo_y <= my <= hi_y):
                    continue
                if slice_hashes[s_idx].can_place(mx, my, r_m, 0.86 if use_upper else 0.90):
                    slice_hashes[s_idx].add(mx, my, r_m)
                    zm = (cfg.slice_gap_um if s_idx == 1 else 0.0) + float(rng.normal(0.0, cfg.z_jitter_um * 0.4))
                    local_cells.append(
                        WaveCell(
                            mx,
                            my,
                            zm,
                            r_m,
                            d_m,
                            is_live=live_flags[cursor],
                            slice_index=s_idx,
                            clump_id=clump_id,
                            size_group=grp_m,
                        )
                    )
                    cursor += 1
                    clump_placed += 1
                    placed_member = True
                    break
            if not placed_member:
                break
        cells.extend(local_cells)
        clump_id += 1

    # 2) Place remaining isolated cells with per-cell axial z offsets distributed across slices
    dense_gap = 1.12 if cfg.density_per_mm2 < 1200.0 else (0.96 if cfg.density_per_mm2 < 2000.0 else 0.72)
    z_split = max(1.2, cfg.z_jitter_um * 0.65)
    while cursor < target_total:
        d_um, grp = sample_diam()
        r_px = 0.5 * d_um * px_per_um
        z_off = float(rng.normal(0.0, cfg.z_jitter_um))
        # Slice 0: lower plane, Slice 1: upper plane (also hosts stacked clump tops), Slice 2: mid-jitter plane
        if cfg.z_jitter_um >= 1.5 and z_off > z_split:
            s_idx = 1
        else:
            s_idx = 0
        for attempt in range(90):
            cx = float(rng.uniform(lo_x, hi_x))
            cy = float(rng.uniform(lo_y, hi_y))
            gap = dense_gap if attempt < 60 else max(0.58, dense_gap * 0.78)
            if slice_hashes[s_idx].can_place(cx, cy, r_px, gap):
                slice_hashes[s_idx].add(cx, cy, r_px)
                cells.append(
                    WaveCell(
                        cx,
                        cy,
                        z_off,
                        r_px,
                        d_um,
                        is_live=live_flags[cursor],
                        slice_index=s_idx,
                        clump_id=-1,
                        size_group=grp,
                    )
                )
                break
        cursor += 1

    return cells


def _build_slice_optical_maps(
    cfg: WaveSimConfig,
    cells: List[WaveCell],
    rng: np.random.Generator,
    px_per_um: float,
    origin_x: float,
    origin_y: float,
    span_px: float,
) -> Tuple[List[np.ndarray], List[np.ndarray], List[np.ndarray]]:
    """Build per-slice optical path difference (um), Trypan optical depth (um), and neutral attenuation."""
    h, w = cfg.height, cfg.width
    has_slice1 = any(c.slice_index == 1 for c in cells)
    n_slices = 2 if has_slice1 else 1

    opl_maps = [np.zeros((h, w), dtype=np.float32) for _ in range(n_slices)]
    stain_maps = [np.zeros((h, w), dtype=np.float32) for _ in range(n_slices)]
    neutral_abs_maps = [np.zeros((h, w), dtype=np.float32) for _ in range(n_slices)]

    # 1) Etched glass phase-groove Neubauer rulings on slice 0
    if cfg.phase_rulings or cfg.grid_mode != "free_fov":
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        sub_px = span_px / 4.0
        for i in range(5):
            is_major = i in (0, 4)
            pos_x = origin_x + i * sub_px
            pos_y = origin_y + i * sub_px
            offsets = (-2.6, 0.0, 2.6) if is_major else (0.0,)
            groove_opl = -0.14 if is_major else -0.10  # Etched groove (lower index PBS replacing glass)
            groove_abs = 0.42 if is_major else 0.30
            for off in offsets:
                dist_h = np.abs(yy - (pos_y + off))
                in_h = (dist_h <= 1.35) & (xx >= origin_x - 8.0) & (xx <= origin_x + span_px + 8.0)
                prof_h = np.clip(1.0 - dist_h / 1.35, 0.0, 1.0) * in_h
                opl_maps[0] += groove_opl * prof_h
                neutral_abs_maps[0] += groove_abs * prof_h

                dist_v = np.abs(xx - (pos_x + off))
                in_v = (dist_v <= 1.35) & (yy >= origin_y - 8.0) & (yy <= origin_y + span_px + 8.0)
                prof_v = np.clip(1.0 - dist_v / 1.35, 0.0, 1.0) * in_v
                opl_maps[0] += groove_opl * prof_v
                neutral_abs_maps[0] += groove_abs * prof_v

    # 2) Thin dielectric sphere cells (+ subtle organelle granularity)
    um_per_px = 1.0 / px_per_um
    for cell in cells:
        s_idx = min(cell.slice_index, n_slices - 1)
        pad = int(math.ceil(cell.radius_px + 2.0))
        x0, x1 = max(0, int(cell.x) - pad), min(w, int(cell.x) + pad + 1)
        y0, y1 = max(0, int(cell.y) - pad), min(h, int(cell.y) + pad + 1)
        if x1 <= x0 or y1 <= y0:
            continue
        sub_y, sub_x = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        r_sq = (sub_x - cell.x) ** 2 + (sub_y - cell.y) ** 2
        rad_sq = max(cell.radius_px * cell.radius_px, 1.0)
        inside = r_sq < rad_sq
        if not np.any(inside):
            continue
        # Chord thickness through sphere in microns: h = 2 * sqrt(R^2 - r^2) * um_per_px
        thickness_um = np.zeros_like(r_sq, dtype=np.float32)
        thickness_um[inside] = 2.0 * np.sqrt(rad_sq - r_sq[inside]) * um_per_px

        # Mild per-cell refractive heterogeneity (nucleus / cytoplasmic granules)
        ang = float(rng.uniform(0.0, 2.0 * math.pi))
        nuc_dx = cell.radius_px * 0.16 * math.cos(ang)
        nuc_dy = cell.radius_px * 0.16 * math.sin(ang)
        nuc_r2 = (sub_x - (cell.x + nuc_dx)) ** 2 + (sub_y - (cell.y + nuc_dy)) ** 2
        nuc_bump = np.exp(-nuc_r2 / max(0.28 * rad_sq, 1.0)) * inside

        if cell.is_live:
            dn = cfg.live_delta_n * float(rng.uniform(0.88, 1.14))
            opl_maps[s_idx][y0:y1, x0:x1] += thickness_um * dn * (1.0 + 0.14 * nuc_bump)
            # Live cells are weakly absorbing phase objects
            neutral_abs_maps[s_idx][y0:y1, x0:x1] += thickness_um * 0.008
        else:
            dn = cfg.dead_delta_n * float(rng.uniform(0.82, 1.15))
            opl_maps[s_idx][y0:y1, x0:x1] += thickness_um * dn * (1.0 + 0.08 * nuc_bump)
            mu_cell = cfg.dead_stain_mu * float(rng.uniform(0.82, 1.20))
            stain_maps[s_idx][y0:y1, x0:x1] += thickness_um * mu_cell * (1.0 + 0.18 * nuc_bump)
            neutral_abs_maps[s_idx][y0:y1, x0:x1] += thickness_um * 0.015

    # 3) Optional air bubbles (strong negative delta_n + dark total-internal-reflection rim)
    for _ in range(cfg.num_bubbles):
        br_um = float(rng.uniform(10.0, 22.0))
        br_px = br_um * px_per_um
        bx = float(rng.uniform(origin_x + br_px + 6.0, origin_x + span_px - br_px - 6.0))
        by = float(rng.uniform(origin_y + br_px + 6.0, origin_y + span_px - br_px - 6.0))
        pad = int(math.ceil(br_px + 2.0))
        x0, x1 = max(0, int(bx) - pad), min(w, int(bx) + pad + 1)
        y0, y1 = max(0, int(by) - pad), min(h, int(by) + pad + 1)
        sub_y, sub_x = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        rr = np.sqrt((sub_x - bx) ** 2 + (sub_y - by) ** 2) / max(br_px, 1.0)
        inside = rr < 1.0
        thick = np.zeros_like(rr)
        thick[inside] = 2.0 * np.sqrt(1.0 - rr[inside] ** 2) * br_um
        opl_maps[0][y0:y1, x0:x1] += thick * (-0.18)
        tir_ring = np.exp(-(((rr - 0.86) / 0.12) ** 2)) * 2.4
        neutral_abs_maps[0][y0:y1, x0:x1] += tir_ring

    # 4) Optional non-cell elongated debris fibers on slice 0
    for _ in range(cfg.num_debris):
        fx = float(rng.uniform(origin_x + 20.0, origin_x + span_px - 20.0))
        fy = float(rng.uniform(origin_y + 20.0, origin_y + span_px - 20.0))
        length = float(rng.uniform(22.0, 52.0))
        ang = float(rng.uniform(0.0, math.pi))
        t_vals = np.linspace(-length * 0.5, length * 0.5, int(length * 2))
        pxs = np.clip(np.round(fx + t_vals * math.cos(ang)).astype(int), 2, w - 3)
        pys = np.clip(np.round(fy + t_vals * math.sin(ang)).astype(int), 2, h - 3)
        for py, px in zip(pys, pxs):
            neutral_abs_maps[0][py - 1 : py + 2, px - 1 : px + 2] += 0.35
            opl_maps[0][py - 1 : py + 2, px - 1 : px + 2] += 0.06

    return opl_maps, stain_maps, neutral_abs_maps


def _angular_spectrum_propagate_multi_slice(
    cfg: WaveSimConfig,
    opl_maps: List[np.ndarray],
    stain_maps: List[np.ndarray],
    neutral_abs_maps: List[np.ndarray],
    px_per_um: float,
) -> np.ndarray:
    """Propagate partially coherent RGB light through 1 or 2 optical slices + objective pupil."""
    h, w = cfg.height, cfg.width
    dx = 1.0 / px_per_um  # microns per pixel
    n_slices = len(opl_maps)

    fx = sp_fft.fftfreq(w, d=dx).astype(np.float32)  # cycles / um
    fy = sp_fft.fftfreq(h, d=dx).astype(np.float32)
    fxx, fyy = np.meshgrid(fx, fy)
    f_sq = fxx * fxx + fyy * fyy

    df_x = 1.0 / (w * dx)
    df_y = 1.0 / (h * dx)
    yy_um = (np.arange(h, dtype=np.float32) * dx)[:, None]
    xx_um = (np.arange(w, dtype=np.float32) * dx)[None, :]

    sources = _build_condenser_sources(
        cfg.n_source_points,
        cfg.condenser_na,
        cfg.oblique_tilt_na,
        cfg.oblique_tilt_angle_deg,
        cfg.objective_na,
    )

    irradiance = np.zeros((h, w, 3), dtype=np.float32)

    for ch_idx, lam_0 in enumerate(WAVELENGTHS_UM):
        lam_m = lam_0 / N_MEDIUM
        inv_lam_m_sq = 1.0 / (lam_m * lam_m)
        f_cut_sq = (cfg.objective_na / lam_0) ** 2

        # Softened circular objective aperture pupil (prevents aliasing step ringing)
        f_rad = np.sqrt(f_sq)
        f_cut = cfg.objective_na / lam_0
        pupil = (1.0 / (1.0 + np.exp((f_rad - f_cut) / max(0.015 * f_cut, 1e-4)))).astype(np.float32)

        # Axial spatial frequency kz / (2*pi) = sqrt(max(0, 1/lam_m^2 - f^2))
        kz_over_2pi = np.sqrt(np.maximum(0.0, inv_lam_m_sq - f_sq)).astype(np.float32)
        evanescent_mask = (f_sq < inv_lam_m_sq).astype(np.float32)

        # Angular spectrum transfer functions:
        #   - inter-slice propagation from slice 0 -> slice 1 by +slice_gap_um
        #   - objective defocus transfer from final slice to focal plane
        # Convention: exp(+i * 2*pi * kz_over_2pi * z) focuses a converging sphere (OPL > 0) at z > 0.
        if n_slices == 2:
            phase_gap = (2.0 * math.pi * cfg.slice_gap_um) * kz_over_2pi
            H_gap = (np.cos(phase_gap) + 1j * np.sin(phase_gap)).astype(np.complex64) * evanescent_mask
            z_final = cfg.defocus_um - cfg.slice_gap_um
        else:
            H_gap = None
            z_final = cfg.defocus_um

        phase_defocus = (2.0 * math.pi * z_final) * kz_over_2pi
        H_obj = (
            (np.cos(phase_defocus) + 1j * np.sin(phase_defocus)).astype(np.complex64)
            * pupil
            * evanescent_mask
        )

        # Build complex slice transmission functions t_s(x, y; lambda)
        trypan_k = TRYPAN_ABSORPTION_RGB[ch_idx]
        t_slices: List[np.ndarray] = []
        k0 = 2.0 * math.pi / lam_0
        for s_idx in range(n_slices):
            # Factor 0.5 converts intensity optical depth to field amplitude transmittance
            amp = np.exp(-0.5 * (neutral_abs_maps[s_idx] + trypan_k * stain_maps[s_idx])).astype(np.float32)
            phi = (k0 * opl_maps[s_idx]).astype(np.float32)
            t_slices.append((amp * (np.cos(phi) + 1j * np.sin(phi))).astype(np.complex64))

        # Incoherent sum over discrete Kohler condenser source points
        ch_acc = np.zeros((h, w), dtype=np.float32)
        if n_slices == 1:
            # Fast Fourier-shift path for single-slice propagation:
            # Illuminating t(x, y) with periodic plane wave at bin (mx, my) shifts T(fx, fy) by (mx, my)
            T0 = sp_fft.fft2(t_slices[0], workers=1)
            for sx_na, sy_na, weight in sources:
                mx = int(round((sx_na / lam_0) / df_x))
                my = int(round((sy_na / lam_0) / df_y))
                # Shift spectrum by (my, mx), apply objective pupil + defocus, then inverse FFT
                T_shifted = np.roll(T0, shift=(my, mx), axis=(0, 1))
                E_img = sp_fft.ifft2(T_shifted * H_obj, workers=1)
                ch_acc += weight * (E_img.real * E_img.real + E_img.imag * E_img.imag)
        else:
            # Exact 2-slice multi-slice propagation for stacked 3D clumps
            t0, t1 = t_slices[0], t_slices[1]
            for sx_na, sy_na, weight in sources:
                mx = int(round((sx_na / lam_0) / df_x))
                my = int(round((sy_na / lam_0) / df_y))
                # Exact periodic plane wave on the FFT grid -> zero boundary wrap ringing
                arg = (2.0 * math.pi * mx * df_x) * xx_um + (2.0 * math.pi * my * df_y) * yy_um
                E_inc = (np.cos(arg) + 1j * np.sin(arg)).astype(np.complex64)
                E_after_0 = t0 * E_inc
                E_at_1 = sp_fft.ifft2(sp_fft.fft2(E_after_0, workers=1) * H_gap, workers=1)
                E_after_1 = E_at_1 * t1
                E_img = sp_fft.ifft2(sp_fft.fft2(E_after_1, workers=1) * H_obj, workers=1)
                ch_acc += weight * (E_img.real * E_img.real + E_img.imag * E_img.imag)

        irradiance[..., ch_idx] = ch_acc

    return irradiance


def _camera_isp_pipeline(
    irradiance: np.ndarray,
    cfg: WaveSimConfig,
    rng: np.random.Generator,
) -> Tuple[Image.Image, bytes]:
    """Apply lamp spectrum, gradient, shot+read noise, ISP denoise/sharpen, sRGB, and JPEG 4:2:0."""
    h, w, _ = irradiance.shape
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    nx = (xx / float(w)) - 0.5
    ny = (yy / float(h)) - 0.5
    rad = np.sqrt(nx * nx + ny * ny)

    # 1) Lamp color temperature + smooth condenser illumination falloff
    gains = kelvin_to_rgb_gains(cfg.lamp_temp_k)
    grad_ang = float(rng.uniform(0.0, 2.0 * math.pi))
    illum = np.clip(
        1.0
        + cfg.illumination_gradient * (math.cos(grad_ang) * nx + math.sin(grad_ang) * ny)
        - 0.14 * (rad ** 2),
        0.55,
        1.15,
    )
    # Place unattenuated brightfield background around ~0.64 linear (~0.82 sRGB) so bright cores don't clip
    linear = np.empty_like(irradiance, dtype=np.float32)
    for c in range(3):
        linear[..., c] = irradiance[..., c] * (0.64 * gains[c]) * illum

    if cfg.eyepiece_vignette:
        vr = np.sqrt(nx * nx + ny * ny)
        vig = 1.0 / (1.0 + np.exp((vr - 0.478) * 52.0))
        linear = linear * vig[..., None] + 0.002 * (1.0 - vig[..., None])

    # 2) Shot noise (Poisson) + sensor read noise (Gaussian) in electrons
    fw = max(200.0, float(cfg.full_well_e))
    electrons = np.clip(linear, 0.0, 1.5) * fw
    noisy_e = rng.poisson(np.maximum(electrons, 0.0)).astype(np.float32)
    if cfg.read_noise_e > 0.0:
        noisy_e += rng.normal(0.0, cfg.read_noise_e, size=noisy_e.shape).astype(np.float32)
    sensor = np.clip(noisy_e / fw, 0.0, 1.0)

    # 3) Mild ISP denoise
    if cfg.denoise_sigma > 0.1:
        for c in range(3):
            sensor[..., c] = ndimage.gaussian_filter(sensor[..., c], sigma=cfg.denoise_sigma)

    # 4) sRGB tone curve
    srgb = _linear_to_srgb(sensor)

    # 5) Phone-style unsharp masking (edge sharpening)
    if cfg.sharpen_amount > 0.0 and cfg.sharpen_sigma > 0.1:
        for c in range(3):
            blurred = ndimage.gaussian_filter(srgb[..., c], sigma=cfg.sharpen_sigma)
            srgb[..., c] = np.clip(srgb[..., c] + cfg.sharpen_amount * (srgb[..., c] - blurred), 0.0, 1.0)

    rgb_u8 = np.clip(np.round(srgb * 255.0), 0, 255).astype(np.uint8)
    pil_clean = Image.fromarray(rgb_u8, mode="RGB")

    # 6) Real JPEG 4:2:0 compression via Pillow BytesIO
    if cfg.jpeg_quality > 0:
        buf = io.BytesIO()
        pil_clean.save(buf, format="JPEG", quality=int(np.clip(cfg.jpeg_quality, 30, 98)), subsampling=2)
        jpeg_bytes = buf.getvalue()
        pil_decoded = Image.open(io.BytesIO(jpeg_bytes)).convert("RGB")
        return pil_decoded, jpeg_bytes

    buf = io.BytesIO()
    pil_clean.save(buf, format="PNG", compress_level=6)
    return pil_clean, buf.getvalue()


def simulate_wave_slide(cfg: WaveSimConfig) -> WaveSimResult:
    """Run one complete wave-optics brightfield slide simulation."""
    t0 = time.perf_counter()
    rng = np.random.default_rng(cfg.seed)

    if cfg.grid_mode == "single_square_1mm":
        span_px = min(cfg.width, cfg.height) * 0.72
        px_per_um = span_px / 1000.0
        origin_x = (cfg.width - span_px) * 0.5
        origin_y = (cfg.height - span_px) * 0.5
        span_x = span_y = span_px
    else:
        px_per_um = float(cfg.px_per_micron)
        origin_x = origin_y = 0.0
        span_x, span_y = float(cfg.width), float(cfg.height)
        span_px = float(min(cfg.width, cfg.height))

    cells = _place_cells(cfg, rng, px_per_um, origin_x, origin_y, span_x, span_y)
    opl_maps, stain_maps, neutral_abs_maps = _build_slice_optical_maps(
        cfg, cells, rng, px_per_um, origin_x, origin_y, span_px
    )
    irradiance = _angular_spectrum_propagate_multi_slice(
        cfg, opl_maps, stain_maps, neutral_abs_maps, px_per_um
    )
    pil_img, jpeg_bytes = _camera_isp_pipeline(irradiance, cfg, rng)
    elapsed = time.perf_counter() - t0

    meta = {
        "n_slices": len(opl_maps),
        "total_cells": len(cells),
        "live_cells": sum(1 for c in cells if c.is_live),
        "dead_cells": sum(1 for c in cells if not c.is_live),
        "stacked_slice1_cells": sum(1 for c in cells if c.slice_index == 1),
        "jpeg_bytes": len(jpeg_bytes),
    }
    return WaveSimResult(
        image=pil_img,
        jpeg_bytes=jpeg_bytes,
        cells=cells,
        config=cfg,
        px_per_micron=px_per_um,
        grid_origin_xy=(origin_x, origin_y),
        grid_span_px=span_px,
        elapsed_sec=elapsed,
        metadata=meta,
    )


def _measure_radial_profile(
    rgb: np.ndarray,
    centers: Sequence[Tuple[float, float, float]],
    r_bins: np.ndarray,
) -> Dict[str, Any]:
    """Extract mean normalized radial luminance and (B-R) excess profiles around cells."""
    h, w, _ = rgb.shape
    luma = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]
    blue_excess = rgb[..., 2] - rgb[..., 0]

    luma_sums = np.zeros(len(r_bins) - 1, dtype=np.float64)
    excess_sums = np.zeros(len(r_bins) - 1, dtype=np.float64)
    counts = np.zeros(len(r_bins) - 1, dtype=np.float64)

    for cx, cy, rad in centers:
        if rad < 2.0:
            continue
        pad = int(math.ceil(rad * r_bins[-1])) + 2
        x0, x1 = max(0, int(cx) - pad), min(w, int(cx) + pad + 1)
        y0, y1 = max(0, int(cy) - pad), min(h, int(cy) + pad + 1)
        if x1 - x0 < 5 or y1 - y0 < 5:
            continue
        yy, xx = np.mgrid[y0:y1, x0:x1]
        rr = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2) / rad
        bg_mask = (rr >= 1.45) & (rr <= 2.1)
        if not np.any(bg_mask):
            continue
        bg_luma = float(np.median(luma[y0:y1, x0:x1][bg_mask]))
        bg_ex = float(np.median(blue_excess[y0:y1, x0:x1][bg_mask]))
        if bg_luma < 0.08:
            continue
        rel_luma = luma[y0:y1, x0:x1] / bg_luma
        rel_ex = blue_excess[y0:y1, x0:x1] - bg_ex
        for b_idx in range(len(r_bins) - 1):
            m = (rr >= r_bins[b_idx]) & (rr < r_bins[b_idx + 1])
            if np.any(m):
                luma_sums[b_idx] += float(np.mean(rel_luma[m]))
                excess_sums[b_idx] += float(np.mean(rel_ex[m]))
                counts[b_idx] += 1.0

    valid = counts > 0
    luma_prof = np.where(valid, luma_sums / np.maximum(counts, 1.0), 1.0)
    ex_prof = np.where(valid, excess_sums / np.maximum(counts, 1.0), 0.0)
    core_luma = float(np.mean(luma_prof[:2]))
    rim_luma = float(np.min(luma_prof[2:6]))
    rim_max = float(np.max(luma_prof[2:6]))
    core_blue_ex = float(np.mean(ex_prof[:3]))
    return {
        "n_cells": int(np.max(counts)) if counts.size else 0,
        "core_luma_ratio": round(core_luma, 4),
        "rim_min_luma_ratio": round(rim_luma, 4),
        "rim_max_luma_ratio": round(rim_max, 4),
        "core_blue_excess": round(core_blue_ex, 4),
        "luma_profile": [round(float(v), 4) for v in luma_prof],
        "blue_excess_profile": [round(float(v), 4) for v in ex_prof],
    }


def _background_noise_mad(rgb: np.ndarray) -> float:
    """Robust high-frequency background noise estimate (MAD of luminance minus local blur)."""
    luma = 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]
    residual = luma - ndimage.gaussian_filter(luma, sigma=2.0)
    return round(float(np.median(np.abs(residual - np.median(residual))) * 1.4826), 5)


def run_acceptance_check(real_photos_dir: Optional[Path] = None) -> Dict[str, Any]:
    """Verify physical realism, halo polarity inversion, Trypan color, noise, and runtime <= 3 s.

    If ``real_photos_dir`` is supplied (read-only), extracts empirical radial profiles,
    Trypan Blue color excess, and noise MAD from real photos for side-by-side comparison
    without copying any images into the repository.
    """
    r_bins = np.linspace(0.0, 2.0, 11)

    # 1) Positive defocus (+8 um): live cells must show bright core (>1.0) + dark Becke ring (<1.0)
    cfg_pos = WaveSimConfig(
        width=512,
        height=512,
        px_per_micron=1.0,
        defocus_um=8.0,
        density_per_mm2=260.0,
        viability_fraction=0.70,
        clump_size=4,
        clump_fraction=0.25,
        phase_rulings=False,
        seed=9001,
    )
    res_pos = simulate_wave_slide(cfg_pos)
    rgb_pos = np.asarray(res_pos.image, dtype=np.float32) / 255.0
    live_pos = [(c.x, c.y, c.radius_px) for c in res_pos.cells if c.is_live and c.clump_id < 0]
    dead_pos = [(c.x, c.y, c.radius_px) for c in res_pos.cells if not c.is_live and c.clump_id < 0]
    prof_live_pos = _measure_radial_profile(rgb_pos, live_pos, r_bins)
    prof_dead_pos = _measure_radial_profile(rgb_pos, dead_pos, r_bins)
    noise_pos = _background_noise_mad(rgb_pos)

    # 2) Negative defocus (-10 um): live cells must invert polarity (dark core < 1.0, bright outer halo)
    cfg_neg = WaveSimConfig(**{**cfg_pos.to_dict(), "defocus_um": -10.0, "seed": 9001})
    res_neg = simulate_wave_slide(cfg_neg)
    rgb_neg = np.asarray(res_neg.image, dtype=np.float32) / 255.0
    live_neg = [(c.x, c.y, c.radius_px) for c in res_neg.cells if c.is_live and c.clump_id < 0]
    prof_live_neg = _measure_radial_profile(rgb_neg, live_neg, r_bins)

    checks = {
        "runtime_under_3s": (res_pos.elapsed_sec <= 3.0) and (res_neg.elapsed_sec <= 3.0),
        "positive_defocus_bright_core": prof_live_pos["core_luma_ratio"] > 1.02,
        "positive_defocus_dark_ring": prof_live_pos["rim_min_luma_ratio"] < 0.96,
        "negative_defocus_inverted_dark_core": prof_live_neg["core_luma_ratio"] < 0.97,
        "negative_defocus_bright_halo": prof_live_neg["rim_max_luma_ratio"] > 1.01,
        "dead_cell_dark_interior": prof_dead_pos["core_luma_ratio"] < 0.85,
        "dead_cell_blue_excess": prof_dead_pos["core_blue_excess"] > 0.04,
        "live_cell_neutral_color": abs(prof_live_pos["core_blue_excess"]) < 0.03,
        "realistic_noise_floor": 0.002 <= noise_pos <= 0.035,
        "jpeg_420_roundtrip": len(res_pos.jpeg_bytes) > 4000,
    }

    report: Dict[str, Any] = {
        "passed": all(checks.values()),
        "checks": checks,
        "timings_sec": {
            "positive_defocus_slide": round(res_pos.elapsed_sec, 3),
            "negative_defocus_slide": round(res_neg.elapsed_sec, 3),
        },
        "simulated_profiles": {
            "live_positive_defocus": prof_live_pos,
            "live_negative_defocus": prof_live_neg,
            "dead_positive_defocus": prof_dead_pos,
            "background_noise_mad": noise_pos,
        },
    }

    # Optional read-only comparison against real dev photos (never copies files into repo)
    if real_photos_dir is not None and real_photos_dir.exists():
        from cytocount import CellDetector, DetectionParams

        exts = {".jpg", ".jpeg", ".png", ".tif", ".tiff"}
        photo_paths = sorted(p for p in real_photos_dir.rglob("*") if p.suffix.lower() in exts)[:6]
        real_live_cores: List[float] = []
        real_dead_ex: List[float] = []
        real_noises: List[float] = []
        for p in photo_paths:
            img = Image.open(p).convert("RGB")
            arr = np.asarray(img, dtype=np.float32) / 255.0
            real_noises.append(_background_noise_mad(arr))
            det = CellDetector.analyze_image(img, params=DetectionParams())
            l_pts = [(c.x, c.y, max(c.radius_px, 4.0)) for c in det.cells if c.is_live][:40]
            d_pts = [(c.x, c.y, max(c.radius_px, 4.0)) for c in det.cells if not c.is_live][:40]
            if l_pts:
                real_live_cores.append(_measure_radial_profile(arr, l_pts, r_bins)["core_luma_ratio"])
            if d_pts:
                real_dead_ex.append(_measure_radial_profile(arr, d_pts, r_bins)["core_blue_excess"])
        report["real_photo_comparison"] = {
            "photos_inspected": len(photo_paths),
            "real_mean_live_core_luma": round(float(np.mean(real_live_cores)), 4) if real_live_cores else None,
            "sim_live_core_luma": prof_live_pos["core_luma_ratio"],
            "real_mean_dead_blue_excess": round(float(np.mean(real_dead_ex)), 4) if real_dead_ex else None,
            "sim_dead_blue_excess": prof_dead_pos["core_blue_excess"],
            "real_mean_noise_mad": round(float(np.mean(real_noises)), 5) if real_noises else None,
            "sim_noise_mad": noise_pos,
        }

    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="Angular-spectrum wave-optics micrograph simulator")
    parser.add_argument("--acceptance-check", action="store_true", help="Run physical optics acceptance check")
    parser.add_argument(
        "--real-photos-dir",
        type=Path,
        default=None,
        help="Optional read-only directory of real brightfield photos for profile comparison",
    )
    parser.add_argument("--save", type=Path, default=None, help="Optional output path to save a sample simulated JPEG")
    parser.add_argument("--defocus", type=float, default=8.0, help="Defocus offset in microns (-25 to +25)")
    parser.add_argument("--seed", type=int, default=2800, help="Random seed")
    args = parser.parse_args()

    if args.acceptance_check:
        rep = run_acceptance_check(args.real_photos_dir)
        print(json.dumps(rep, indent=2))
        if not rep["passed"]:
            raise SystemExit(1)
        return

    cfg = WaveSimConfig(defocus_um=args.defocus, clump_size=5, phase_rulings=True, grid_mode="single_square_1mm", seed=args.seed)
    res = simulate_wave_slide(cfg)
    if args.save:
        args.save.parent.mkdir(parents=True, exist_ok=True)
        args.save.write_bytes(res.jpeg_bytes)
    print(
        f"Simulated {cfg.width}x{cfg.height} wave slide in {res.elapsed_sec:.2f}s "
        f"(cells={len(res.cells)}, slices={res.metadata['n_slices']}, jpeg={len(res.jpeg_bytes)/1024:.1f} KB)"
    )


if __name__ == "__main__":
    main()

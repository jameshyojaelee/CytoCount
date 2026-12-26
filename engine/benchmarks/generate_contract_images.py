"""Deterministic generator for CytoCount v2.8 cross-engine parity contract fixtures.

Produces 12 compact lossless PNG fixtures in ``contract/images/`` plus
``contract/images/manifest.json`` for tri-engine parity testing across JS,
Python, and Swift.

Usage:
    PYTHONPATH=engine .venv/bin/python engine/benchmarks/generate_contract_images.py
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage

REPO_ROOT = Path(__file__).resolve().parents[2]
CONTRACT_IMAGES_DIR = REPO_ROOT / "contract" / "images"
MANIFEST_PATH = CONTRACT_IMAGES_DIR / "manifest.json"
MANIFEST_VERSION = "2.8.0"


@dataclass
class PlacedCell:
    x: float
    y: float
    radius_px: float
    diameter_um: float
    is_live: bool
    is_clumped: bool = False
    size_group: Optional[str] = None  # "small" or "large" for bimodal fixture


@dataclass
class FixtureSpec:
    id: str
    filename: str
    description: str
    width: int
    height: int
    chamber_type: str
    grid_mode: str
    dilution_factor: float
    min_cell_diameter_um: float
    max_cell_diameter_um: float
    sensitivity: float
    seed: int
    px_per_micron: Optional[float] = None  # Computed from grid geometry if ruled
    manual_px_per_micron: Optional[float] = None
    num_live: int = 0
    num_dead: int = 0
    clump_pairs: int = 0
    cell_diameter_um_range: Tuple[float, float] = (13.0, 18.0)
    bimodal_small_fraction: Optional[float] = None
    bimodal_small_um_range: Tuple[float, float] = (7.0, 8.2)
    bimodal_large_um_range: Tuple[float, float] = (14.0, 16.0)
    min_gap_factor: float = 1.22
    eyepiece_vignette: bool = False
    illumination_gradient: float = 0.12
    rotation_deg: float = 0.0
    blur_sigma: float = 0.65
    noise_std: float = 0.0
    noise_smooth_sigma: float = 1.0
    num_debris: int = 0
    bg_tint: Tuple[float, float, float] = (0.84, 0.85, 0.83)
    dead_stain_strength_range: Tuple[float, float] = (0.50, 0.72)
    grayscale: bool = False
    qc_status_allowed: Tuple[str, ...] = ("pass",)
    range_status_expected: str = "optimal"
    viability_available: bool = True


class SpatialHash:
    """Fast 2D grid hash for deterministic O(1) cell overlap checks."""

    def __init__(self, cell_size: float = 24.0) -> None:
        self.cell_size = max(4.0, float(cell_size))
        self.buckets: Dict[Tuple[int, int], List[Tuple[float, float, float]]] = {}

    def _key(self, x: float, y: float) -> Tuple[int, int]:
        return int(math.floor(x / self.cell_size)), int(math.floor(y / self.cell_size))

    def can_place(self, cx: float, cy: float, r: float, min_gap_factor: float) -> bool:
        kx, ky = self._key(cx, cy)
        span = max(1, int(math.ceil((r * 2.5 * min_gap_factor) / self.cell_size)))
        for ix in range(kx - span, kx + span + 1):
            for iy in range(ky - span, ky + span + 1):
                for gx, gy, gr in self.buckets.get((ix, iy), ()):
                    min_dist = (r + gr) * min_gap_factor
                    dx = cx - gx
                    dy = cy - gy
                    if dx * dx + dy * dy < min_dist * min_dist:
                        return False
        return True

    def add(self, cx: float, cy: float, r: float) -> None:
        key = self._key(cx, cy)
        self.buckets.setdefault(key, []).append((cx, cy, r))


def _render_grid_lines(
    img: np.ndarray,
    yy: np.ndarray,
    xx: np.ndarray,
    grid_mode: str,
    width: int,
    height: int,
) -> Tuple[float, float, float, float]:
    """Draw Neubauer Improved etched ruling lines and return (px_per_um, origin_x, origin_y, grid_span_px)."""
    if grid_mode == "full_grid_3mm":
        grid_span_px = 720.0 if min(width, height) == 840 else min(width, height) * 0.84
        large_sq_px = grid_span_px / 3.0
        px_per_um = large_sq_px / 1000.0
        n_major = 3
        sub_per_major = 4
        triple_major = False
        line_darkness = 0.26
    elif grid_mode == "center_5x5_1mm":
        grid_span_px = 640.0 if min(width, height) == 800 else min(width, height) * 0.78
        large_sq_px = grid_span_px
        px_per_um = large_sq_px / 1000.0
        n_major = 1
        sub_per_major = 5
        triple_major = True
        line_darkness = 0.25
    else:
        # single_square_1mm
        grid_span_px = 520.0 if min(width, height) == 720 else min(width, height) * 0.72
        large_sq_px = grid_span_px
        px_per_um = large_sq_px / 1000.0
        n_major = 1
        sub_per_major = 4
        triple_major = True
        line_darkness = 0.25

    origin_x = (width - grid_span_px) * 0.5
    origin_y = (height - grid_span_px) * 0.5
    sub_px = large_sq_px / sub_per_major
    total_sub = n_major * sub_per_major

    for i in range(total_sub + 1):
        is_major = (i % sub_per_major) == 0
        pos_x = origin_x + i * sub_px
        pos_y = origin_y + i * sub_px
        offsets = (-3.0, 0.0, 3.0) if (is_major and triple_major) else (0.0,)
        strength = line_darkness if is_major else line_darkness * 0.70
        for off in offsets:
            ly = pos_y + off
            mask_h = (
                (np.abs(yy - ly) <= 1.1)
                & (xx >= origin_x - 10.0)
                & (xx <= origin_x + grid_span_px + 10.0)
            )
            img[mask_h] *= 1.0 - strength
            lx = pos_x + off
            mask_v = (
                (np.abs(xx - lx) <= 1.1)
                & (yy >= origin_y - 10.0)
                & (yy <= origin_y + grid_span_px + 10.0)
            )
            img[mask_v] *= 1.0 - strength

    return px_per_um, origin_x, origin_y, grid_span_px


def _generate_fixture(spec: FixtureSpec) -> Tuple[Image.Image, List[PlacedCell], float]:
    """Render one synthetic micrograph deterministically and return (PIL image, cells, px_per_um)."""
    rng = np.random.default_rng(spec.seed)
    w, h = spec.width, spec.height

    # 1) Smooth brightfield illumination background
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    nx = (xx / float(w)) - 0.5
    ny = (yy / float(h)) - 0.5
    rad_dist = np.sqrt(nx * nx + ny * ny)

    grad_angle = float(rng.uniform(0.0, 2.0 * np.pi))
    linear_grad = spec.illumination_gradient * (
        math.cos(grad_angle) * nx + math.sin(grad_angle) * ny
    )
    radial_falloff = -0.14 * (rad_dist ** 2)
    illum = np.clip(1.0 + linear_grad + radial_falloff, 0.55, 1.15)

    img = np.zeros((h, w, 3), dtype=np.float32)
    bg_tint = (0.83, 0.83, 0.83) if spec.grayscale else spec.bg_tint
    for c in range(3):
        img[..., c] = bg_tint[c] * illum

    # 2) Chamber grid geometry
    if spec.grid_mode == "free_fov":
        px_per_um = float(spec.manual_px_per_micron or spec.px_per_micron or 1.0)
        origin_x, origin_y = 0.0, 0.0
        grid_span_x, grid_span_y = float(w), float(h)
    else:
        px_per_um, origin_x, origin_y, grid_span_px = _render_grid_lines(
            img, yy, xx, spec.grid_mode, w, h
        )
        grid_span_x = grid_span_px
        grid_span_y = grid_span_px

    # 3) Cell placement
    cells: List[PlacedCell] = []
    if spec.bimodal_small_fraction is not None:
        max_d_px = spec.bimodal_large_um_range[1] * px_per_um
    else:
        max_d_px = spec.cell_diameter_um_range[1] * px_per_um

    margin = max(10.0, max_d_px * 0.72) if spec.grid_mode != "free_fov" else max(9.0, max_d_px * 0.65)
    lo_x = origin_x + margin
    hi_x = origin_x + grid_span_x - margin
    lo_y = origin_y + margin
    hi_y = origin_y + grid_span_y - margin

    spatial = SpatialHash(cell_size=max(16.0, max_d_px * 1.25))

    def sample_diameter_um(group: Optional[str] = None) -> Tuple[float, Optional[str]]:
        if group == "small":
            return float(rng.uniform(*spec.bimodal_small_um_range)), "small"
        if group == "large":
            return float(rng.uniform(*spec.bimodal_large_um_range)), "large"
        return float(rng.uniform(*spec.cell_diameter_um_range)), None

    # Build exact target cell list before placement
    total_target = spec.num_live + spec.num_dead
    if spec.bimodal_small_fraction is not None:
        n_small = int(round(total_target * spec.bimodal_small_fraction))
        n_large = total_target - n_small
        n_small_live = int(round(spec.num_live * spec.bimodal_small_fraction))
        n_small_dead = n_small - n_small_live
        n_large_live = spec.num_live - n_small_live
        n_large_dead = n_large - n_large_live
        queue: List[Tuple[bool, Optional[str]]] = (
            [(True, "small")] * n_small_live
            + [(False, "small")] * n_small_dead
            + [(True, "large")] * n_large_live
            + [(False, "large")] * n_large_dead
        )
        rng.shuffle(queue)
    else:
        queue = [(True, None)] * spec.num_live + [(False, None)] * spec.num_dead
        rng.shuffle(queue)

    # Place touching clump pairs first
    pair_items = min(spec.clump_pairs, len(queue) // 2)
    pair_queue = queue[: pair_items * 2]
    rem_queue = queue[pair_items * 2 :]

    for idx in range(0, len(pair_queue), 2):
        live1, grp1 = pair_queue[idx]
        live2, grp2 = pair_queue[idx + 1]
        d1_um, grp1 = sample_diameter_um(grp1)
        d2_um, grp2 = sample_diameter_um(grp2)
        r1 = d1_um * px_per_um * 0.5
        r2 = d2_um * px_per_um * 0.5
        placed = False
        for _ in range(100):
            cx1 = float(rng.uniform(lo_x + r1, hi_x - r1))
            cy1 = float(rng.uniform(lo_y + r1, hi_y - r1))
            ang = float(rng.uniform(0.0, 2.0 * np.pi))
            dist = (r1 + r2) * float(rng.uniform(0.92, 1.06))
            cx2 = cx1 + dist * math.cos(ang)
            cy2 = cy1 + dist * math.sin(ang)
            if not (lo_x <= cx2 <= hi_x and lo_y <= cy2 <= hi_y):
                continue
            if spatial.can_place(cx1, cy1, r1, spec.min_gap_factor) and spatial.can_place(
                cx2, cy2, r2, spec.min_gap_factor
            ):
                spatial.add(cx1, cy1, r1)
                spatial.add(cx2, cy2, r2)
                cells.append(PlacedCell(cx1, cy1, r1, d1_um, is_live=live1, is_clumped=True, size_group=grp1))
                cells.append(PlacedCell(cx2, cy2, r2, d2_um, is_live=live2, is_clumped=True, size_group=grp2))
                placed = True
                break
        if not placed:
            rem_queue.append((live1, grp1))
            rem_queue.append((live2, grp2))

    # Place remaining isolated / densely packed cells
    for is_live, grp in rem_queue:
        d_um, grp = sample_diameter_um(grp)
        r = d_um * px_per_um * 0.5
        for attempt in range(160):
            cx = float(rng.uniform(lo_x, hi_x))
            cy = float(rng.uniform(lo_y, hi_y))
            gap = spec.min_gap_factor if attempt < 110 else max(0.65, spec.min_gap_factor * 0.85)
            if spatial.can_place(cx, cy, r, gap):
                spatial.add(cx, cy, r)
                cells.append(PlacedCell(cx, cy, r, d_um, is_live=is_live, is_clumped=False, size_group=grp))
                break

    # 4) Render brightfield live cells and Trypan Blue dead cells
    for cell in cells:
        pad = int(math.ceil(cell.radius_px * 1.85))
        x0, x1 = max(0, int(cell.x) - pad), min(w, int(cell.x) + pad + 1)
        y0, y1 = max(0, int(cell.y) - pad), min(h, int(cell.y) + pad + 1)
        sub_y, sub_x = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        d = np.sqrt((sub_x - cell.x) ** 2 + (sub_y - cell.y) ** 2) / max(cell.radius_px, 1.0)
        patch = img[y0:y1, x0:x1]

        if cell.is_live:
            bright_core = np.exp(-((d / 0.56) ** 2)) * float(rng.uniform(0.20, 0.29))
            dark_ring = np.exp(-(((d - 0.88) / 0.20) ** 2)) * float(rng.uniform(0.32, 0.44))
            factor = np.clip(1.0 + bright_core - dark_ring, 0.35, 1.28)
            img[y0:y1, x0:x1] = np.clip(patch * factor[..., None], 0.0, 1.0)
        else:
            interior = np.clip(1.0 - np.power(np.clip(d / 1.02, 0.0, 1.5), 3.0), 0.0, 1.0)
            rim = np.exp(-(((d - 0.90) / 0.18) ** 2)) * 0.24
            stain = float(rng.uniform(*spec.dead_stain_strength_range))
            if spec.grayscale:
                # Monochrome dark dead cell without chromatic Trypan Blue tint
                att = 1.0 - stain * (0.62 * interior + 0.28 * rim)
                img[y0:y1, x0:x1] = np.clip(patch * att[..., None], 0.05, 1.0)
            else:
                att_r = 1.0 - stain * (0.88 * interior + 0.34 * rim)
                att_g = 1.0 - stain * (0.68 * interior + 0.28 * rim)
                att_b = 1.0 - stain * (0.24 * interior + 0.18 * rim)
                img[y0:y1, x0:x1, 0] = np.clip(patch[..., 0] * att_r, 0.04, 1.0)
                img[y0:y1, x0:x1, 1] = np.clip(patch[..., 1] * att_g, 0.05, 1.0)
                img[y0:y1, x0:x1, 2] = np.clip(patch[..., 2] * att_b, 0.08, 1.0)

    # 5) Add elongated dust fibers / non-cell debris
    for _ in range(spec.num_debris):
        fx = float(rng.uniform(lo_x, hi_x))
        fy = float(rng.uniform(lo_y, hi_y))
        length = float(rng.uniform(22.0, 54.0))
        ang = float(rng.uniform(0.0, np.pi))
        t_vals = np.linspace(-length * 0.5, length * 0.5, int(length * 2))
        pxs = np.clip(np.round(fx + t_vals * math.cos(ang)).astype(int), 1, w - 2)
        pys = np.clip(np.round(fy + t_vals * math.sin(ang)).astype(int), 1, h - 2)
        for py, px in zip(pys, pxs):
            img[py - 1 : py + 2, px - 1 : px + 2] *= 0.62

    # 6) Optical PSF / defocus blur
    if spec.blur_sigma > 0.1:
        for c in range(3):
            img[..., c] = ndimage.gaussian_filter(img[..., c], sigma=spec.blur_sigma)

    # 7) Camera rotation (rotate both pixels and ground-truth coordinates)
    if abs(spec.rotation_deg) > 0.05:
        rad = math.radians(spec.rotation_deg)
        cos_a, sin_a = math.cos(rad), math.sin(rad)
        cx0, cy0 = w * 0.5, h * 0.5
        for c in range(3):
            img[..., c] = ndimage.rotate(
                img[..., c], spec.rotation_deg, reshape=False, order=1, mode="nearest"
            )
        rotated: List[PlacedCell] = []
        for g in cells:
            dx = g.x - cx0
            dy = g.y - cy0
            rx = cx0 + dx * cos_a + dy * sin_a
            ry = cy0 - dx * sin_a + dy * cos_a
            rotated.append(
                PlacedCell(
                    rx,
                    ry,
                    g.radius_px,
                    g.diameter_um,
                    is_live=g.is_live,
                    is_clumped=g.is_clumped,
                    size_group=g.size_group,
                )
            )
        cells = rotated

    # 8) Circular microscope eyepiece vignette
    if spec.eyepiece_vignette:
        shift_x = float(rng.uniform(-0.015, 0.015))
        shift_y = float(rng.uniform(-0.015, 0.015))
        vr = np.sqrt((nx - shift_x) ** 2 + (ny - shift_y) ** 2)
        aperture_r = 0.478
        vignette = 1.0 / (1.0 + np.exp((vr - aperture_r) * 55.0))
        img = img * vignette[..., None] + 0.02 * (1.0 - vignette[..., None])
        cells = [
            g
            for g in cells
            if math.hypot((g.x / w) - 0.5 - shift_x, (g.y / h) - 0.5 - shift_y) < (aperture_r - 0.03)
        ]

    # 9) Realistic spatially band-limited luminance sensor noise (keeps PNG lossless size compact)
    if spec.noise_std > 0.0:
        raw_noise = rng.normal(0.0, 1.0, size=(h, w)).astype(np.float32)
        if spec.noise_smooth_sigma > 0.1:
            smooth_noise = ndimage.gaussian_filter(raw_noise, sigma=spec.noise_smooth_sigma)
            std_est = float(np.std(smooth_noise))
            if std_est > 1e-6:
                smooth_noise = smooth_noise * (spec.noise_std / std_est)
        else:
            smooth_noise = raw_noise * spec.noise_std
        img = np.clip(img + smooth_noise[..., None], 0.0, 1.0)

    if spec.grayscale:
        gray_u8 = np.clip(np.round(img[..., 1] * 255.0), 0, 255).astype(np.uint8)
        pil_img = Image.fromarray(gray_u8, mode="L")
    else:
        rgb_u8 = np.clip(np.round(img * 255.0), 0, 255).astype(np.uint8)
        pil_img = Image.fromarray(rgb_u8, mode="RGB")

    return pil_img, cells, px_per_um


def build_fixture_specs() -> List[FixtureSpec]:
    """Return the 12 canonical cross-engine contract fixtures."""
    return [
        FixtureSpec(
            id="01_blank_10x",
            filename="01_blank_10x.png",
            description="Blank PBS control slide (0 cells, 1x1 mm ruling, eyepiece vignette and dust fibers)",
            width=720,
            height=720,
            chamber_type="neubauer_improved",
            grid_mode="single_square_1mm",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2801,
            num_live=0,
            num_dead=0,
            clump_pairs=0,
            eyepiece_vignette=True,
            illumination_gradient=0.14,
            num_debris=4,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="none",
            viability_available=True,
        ),
        FixtureSpec(
            id="02_standard_10x",
            filename="02_standard_10x.png",
            description="Standard 10x single Neubauer 1x1 mm square (~58 cells, ~80% viable)",
            width=720,
            height=720,
            chamber_type="neubauer_improved",
            grid_mode="single_square_1mm",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2802,
            num_live=46,
            num_dead=12,
            clump_pairs=4,
            cell_diameter_um_range=(13.5, 18.5),
            eyepiece_vignette=True,
            illumination_gradient=0.14,
            num_debris=2,
            qc_status_allowed=("pass",),
            range_status_expected="low_caution",
            viability_available=True,
        ),
        FixtureSpec(
            id="03_full_3x3_4x",
            filename="03_full_3x3_4x.png",
            description="Full 3x3 mm Neubauer grid at 4x magnification (~104 cells across 9 large squares)",
            width=840,
            height=840,
            chamber_type="neubauer_improved",
            grid_mode="full_grid_3mm",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2803,
            num_live=83,
            num_dead=21,
            clump_pairs=5,
            cell_diameter_um_range=(15.0, 21.0),
            eyepiece_vignette=False,
            illumination_gradient=0.10,
            blur_sigma=0.45,
            num_debris=2,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="low_caution",
            viability_available=False,
        ),
        FixtureSpec(
            id="04_center_5x5_20x",
            filename="04_center_5x5_20x.png",
            description="Central 5x5 Neubauer sub-squares (0.2x0.2 mm each, ~105 small dense cells)",
            width=800,
            height=800,
            chamber_type="neubauer_improved",
            grid_mode="center_5x5_1mm",
            dilution_factor=2.0,
            min_cell_diameter_um=5.0,
            max_cell_diameter_um=24.0,
            sensitivity=0.55,
            seed=2804,
            num_live=89,
            num_dead=16,
            clump_pairs=6,
            cell_diameter_um_range=(9.5, 12.5),
            min_gap_factor=1.16,
            eyepiece_vignette=False,
            illumination_gradient=0.10,
            blur_sigma=0.55,
            num_debris=2,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="low_severe",
            viability_available=True,
        ),
        FixtureSpec(
            id="05_tilted_5deg",
            filename="05_tilted_5deg.png",
            description="Tilted (+4.8 deg) 1x1 mm Neubauer square with uneven warm halogen illumination",
            width=720,
            height=720,
            chamber_type="neubauer_improved",
            grid_mode="single_square_1mm",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2805,
            num_live=42,
            num_dead=14,
            clump_pairs=4,
            cell_diameter_um_range=(13.5, 18.5),
            eyepiece_vignette=True,
            illumination_gradient=0.34,
            rotation_deg=4.8,
            bg_tint=(0.87, 0.83, 0.77),
            num_debris=2,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="low_caution",
            viability_available=True,
        ),
        FixtureSpec(
            id="06_blurred_defocus",
            filename="06_blurred_defocus.png",
            description="Severely defocused 1x1 mm Neubauer slide that must fail on focus and withhold viability",
            width=720,
            height=720,
            chamber_type="neubauer_improved",
            grid_mode="single_square_1mm",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2806,
            num_live=44,
            num_dead=11,
            clump_pairs=3,
            cell_diameter_um_range=(13.5, 18.5),
            eyepiece_vignette=True,
            illumination_gradient=0.14,
            blur_sigma=5.2,
            noise_std=0.0,
            num_debris=1,
            qc_status_allowed=("fail",),
            range_status_expected="low_severe",
            viability_available=False,
        ),
        FixtureSpec(
            id="07_small_7_9um",
            filename="07_small_7_9um.png",
            description="Small 7-9 um cells at 1.0 px/um calibrated free FOV (~80% viable)",
            width=640,
            height=640,
            chamber_type="neubauer_improved",
            grid_mode="free_fov",
            dilution_factor=2.0,
            min_cell_diameter_um=5.0,
            max_cell_diameter_um=24.0,
            sensitivity=0.55,
            seed=2807,
            manual_px_per_micron=1.0,
            num_live=88,
            num_dead=22,
            clump_pairs=5,
            cell_diameter_um_range=(7.0, 9.0),
            eyepiece_vignette=False,
            illumination_gradient=0.08,
            blur_sigma=0.40,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="optimal",
            viability_available=True,
        ),
        FixtureSpec(
            id="08_mixed_pbmc_7_15um",
            filename="08_mixed_pbmc_7_15um.png",
            description="Bimodal PBMC-like mix: ~70% 7.5 um and ~30% 15 um cells at 1.0 px/um",
            width=640,
            height=640,
            chamber_type="neubauer_improved",
            grid_mode="free_fov",
            dilution_factor=2.0,
            min_cell_diameter_um=5.0,
            max_cell_diameter_um=28.0,
            sensitivity=0.55,
            seed=2808,
            manual_px_per_micron=1.0,
            num_live=88,
            num_dead=22,
            clump_pairs=4,
            bimodal_small_fraction=0.70,
            bimodal_small_um_range=(7.0, 8.2),
            bimodal_large_um_range=(14.0, 16.0),
            eyepiece_vignette=False,
            illumination_gradient=0.08,
            blur_sigma=0.40,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="optimal",
            viability_available=True,
        ),
        FixtureSpec(
            id="09_dense_1500_mm2",
            filename="09_dense_1500_mm2.png",
            description="High-density resolved slide (~1,400 cells/mm^2, frequent touching cells)",
            width=540,
            height=540,
            chamber_type="neubauer_improved",
            grid_mode="free_fov",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=28.0,
            sensitivity=0.55,
            seed=2809,
            manual_px_per_micron=1.0,
            num_live=328,
            num_dead=82,
            clump_pairs=36,
            cell_diameter_um_range=(11.5, 14.5),
            min_gap_factor=1.02,
            eyepiece_vignette=False,
            illumination_gradient=0.08,
            blur_sigma=0.55,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="crowded",
            viability_available=True,
        ),
        FixtureSpec(
            id="10_saturated_2800_mm2",
            filename="10_saturated_2800_mm2.png",
            description="Severely overcrowded confluent slide (~2,800 cells/mm^2) where detector saturates",
            width=540,
            height=540,
            chamber_type="neubauer_improved",
            grid_mode="free_fov",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=28.0,
            sensitivity=0.55,
            seed=2810,
            manual_px_per_micron=1.0,
            num_live=672,
            num_dead=168,
            clump_pairs=96,
            cell_diameter_um_range=(13.6, 16.0),
            min_gap_factor=0.45,
            eyepiece_vignette=False,
            illumination_gradient=0.08,
            blur_sigma=0.55,
            qc_status_allowed=("warn",),
            range_status_expected="saturated",
            viability_available=False,
        ),
        FixtureSpec(
            id="11_pale_dead_low_viab",
            filename="11_pale_dead_low_viab.png",
            description="Low-viability (~30% live) 1x1 mm slide with pale Trypan Blue stained dead cells",
            width=720,
            height=720,
            chamber_type="neubauer_improved",
            grid_mode="single_square_1mm",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2811,
            num_live=18,
            num_dead=42,
            clump_pairs=4,
            cell_diameter_um_range=(13.5, 18.5),
            eyepiece_vignette=True,
            illumination_gradient=0.12,
            bg_tint=(0.82, 0.85, 0.86),
            dead_stain_strength_range=(0.24, 0.36),
            num_debris=2,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="low_caution",
            viability_available=True,
        ),
        FixtureSpec(
            id="12_grayscale_unruled",
            filename="12_grayscale_unruled.png",
            description="Monochrome grayscale Countess-like unruled free_fov slide at 1.1481 px/um",
            width=640,
            height=640,
            chamber_type="countess_3",
            grid_mode="free_fov",
            dilution_factor=2.0,
            min_cell_diameter_um=6.0,
            max_cell_diameter_um=34.0,
            sensitivity=0.55,
            seed=2812,
            manual_px_per_micron=1.1481,
            num_live=88,
            num_dead=22,
            clump_pairs=5,
            cell_diameter_um_range=(12.0, 17.0),
            eyepiece_vignette=False,
            illumination_gradient=0.10,
            blur_sigma=0.60,
            grayscale=True,
            qc_status_allowed=("pass", "warn"),
            range_status_expected="optimal",
            viability_available=False,
        ),
    ]


def _compute_sha256(path: Path) -> str:
    h = hashlib.sha256()
    h.update(path.read_bytes())
    return h.hexdigest()


def _format_manifest_json(manifest: Dict[str, Any]) -> str:
    """Format manifest cleanly while keeping per-cell ground truth entries compact on one line."""
    # Temporarily replace ground_truth.cells lists with placeholders so standard pretty-print stays readable
    placeholders: Dict[str, str] = {}
    cloned = json.loads(json.dumps(manifest))
    for idx, entry in enumerate(cloned["fixtures"]):
        gt = entry["ground_truth"]
        if "cells" in gt:
            token = f"__CELLS_PLACEHOLDER_{idx}__"
            cell_lines = [
                "          " + json.dumps(c, separators=(", ", ": "))
                for c in gt["cells"]
            ]
            if cell_lines:
                placeholders[f'"{token}"'] = "[\n" + ",\n".join(cell_lines) + "\n        ]"
            else:
                placeholders[f'"{token}"'] = "[]"
            gt["cells"] = token

    text = json.dumps(cloned, indent=2) + "\n"
    for token, replacement in placeholders.items():
        text = text.replace(token, replacement)
    return text


def generate_all(output_dir: Path = CONTRACT_IMAGES_DIR) -> Dict[str, Any]:
    """Generate all 12 contract PNGs and write manifest.json."""
    output_dir.mkdir(parents=True, exist_ok=True)
    specs = build_fixture_specs()
    fixture_entries: List[Dict[str, Any]] = []

    for spec in specs:
        img, cells, px_per_um = _generate_fixture(spec)
        out_path = output_dir / spec.filename
        img.save(out_path, format="PNG", compress_level=9, optimize=True)
        sha256 = _compute_sha256(out_path)
        size_bytes = out_path.stat().st_size

        total = len(cells)
        live = sum(1 for c in cells if c.is_live)
        dead = total - live
        viability_pct = round((100.0 * live / total), 2) if total > 0 else 0.0

        if spec.grid_mode == "free_fov":
            area_mm2 = (spec.width / (px_per_um * 1000.0)) * (spec.height / (px_per_um * 1000.0))
        elif spec.grid_mode == "full_grid_3mm":
            area_mm2 = 9.0
        else:
            area_mm2 = 1.0
        density_per_mm2 = round(total / max(area_mm2, 1e-6), 1)

        params_dict: Dict[str, Any] = {
            "chamber_type": spec.chamber_type,
            "grid_mode": spec.grid_mode,
            "dilution_factor": spec.dilution_factor,
            "min_cell_diameter_um": spec.min_cell_diameter_um,
            "max_cell_diameter_um": spec.max_cell_diameter_um,
            "sensitivity": spec.sensitivity,
        }
        if spec.manual_px_per_micron is not None:
            params_dict["manual_px_per_micron"] = spec.manual_px_per_micron

        gt_dict: Dict[str, Any] = {
            "total": total,
            "live": live,
            "dead": dead,
            "viability_percent": viability_pct,
            "density_per_mm2": density_per_mm2,
        }
        if spec.id == "08_mixed_pbmc_7_15um":
            gt_dict["small_count"] = sum(1 for c in cells if c.size_group == "small")
            gt_dict["large_count"] = sum(1 for c in cells if c.size_group == "large")
        gt_dict["cells"] = [
            {
                "x": round(c.x, 2),
                "y": round(c.y, 2),
                "radius_px": round(c.radius_px, 2),
                "is_live": c.is_live,
            }
            for c in cells
        ]

        fixture_entries.append(
            {
                "id": spec.id,
                "filename": spec.filename,
                "description": spec.description,
                "sha256": sha256,
                "bytes": size_bytes,
                "width": spec.width,
                "height": spec.height,
                "px_per_micron": round(px_per_um, 6),
                "params": params_dict,
                "ground_truth": gt_dict,
                "expected": {
                    "qc_status_allowed": list(spec.qc_status_allowed),
                    "range_status_expected": spec.range_status_expected,
                    "viability_available": spec.viability_available,
                },
            }
        )

    manifest: Dict[str, Any] = {
        "version": MANIFEST_VERSION,
        "generator": "engine/benchmarks/generate_contract_images.py",
        "fixtures": fixture_entries,
    }
    manifest_path = output_dir / "manifest.json"
    manifest_path.write_text(_format_manifest_json(manifest), encoding="utf-8")
    return manifest


def main() -> None:
    manifest = generate_all()
    total_bytes = sum(f["bytes"] for f in manifest["fixtures"])
    manifest_bytes = MANIFEST_PATH.stat().st_size
    print(f"Generated {len(manifest['fixtures'])} contract fixtures in {CONTRACT_IMAGES_DIR}")
    for f in manifest["fixtures"]:
        gt = f["ground_truth"]
        extra = ""
        if "small_count" in gt:
            extra = f" (small={gt['small_count']}, large={gt['large_count']})"
        print(
            f"  {f['filename']:<26} {f['width']}x{f['height']} "
            f"{f['bytes']/1024:>6.1f} KB  scale={f['px_per_micron']:.4f} px/um  "
            f"GT={gt['total']:>4} (live={gt['live']}, dead={gt['dead']}, {gt['viability_percent']:>5.1f}%){extra}  "
            f"sha256={f['sha256'][:12]}"
        )
    print(
        f"Total PNG bytes: {total_bytes/1024:.1f} KB | "
        f"manifest.json: {manifest_bytes/1024:.1f} KB | "
        f"Folder total: {(total_bytes + manifest_bytes)/1024:.1f} KB"
    )


if __name__ == "__main__":
    main()

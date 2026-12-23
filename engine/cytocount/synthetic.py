"""Realistic synthetic hemocytometer brightfield + Trypan Blue micrograph generator.

Used for deterministic golden benchmarks, unit testing, and built-in demo fixtures.
Simulates:
- Neubauer Improved triple/single engraved ruling lines (1x1 mm single square or 3x3 mm full grid)
- Realistic brightfield live cells (bright refractile center + dark Becke-line halo)
- Trypan Blue dead cells (dark blue-stained interior with realistic indigo/cobalt chroma)
- Touching cell doublets (clumps)
- Circular microscope eyepiece vignette, uneven illumination gradient, camera tilt, sensor noise, and dust fibers
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import List, Tuple

import numpy as np
from PIL import Image
from scipy import ndimage

from .models import GridMode


@dataclass
class GroundTruthCell:
    x: float
    y: float
    radius_px: float
    is_live: bool
    is_clumped: bool = False


@dataclass
class SyntheticScenario:
    name: str
    description: str
    image: Image.Image
    ground_truth: List[GroundTruthCell]
    grid_mode: GridMode
    px_per_micron: float
    origin_x: float
    origin_y: float
    rotation_deg: float = 0.0
    dilution_factor: float = 2.0


def generate_hemocytometer_image(
    name: str = "standard_10x",
    description: str = "Standard 10x single Neubauer square",
    width: int = 960,
    height: int = 960,
    grid_mode: GridMode = GridMode.SINGLE_SQUARE_1MM,
    num_live: int = 48,
    num_dead: int = 12,
    clump_pairs: int = 5,
    cell_diameter_um_range: Tuple[float, float] = (12.0, 19.0),
    eyepiece_vignette: bool = True,
    illumination_gradient: float = 0.16,
    rotation_deg: float = 0.0,
    noise_std: float = 0.015,
    blur_sigma: float = 0.7,
    num_debris: int = 4,
    bg_tint: Tuple[float, float, float] = (0.83, 0.84, 0.82),
    seed: int = 42,
) -> SyntheticScenario:
    rng = np.random.default_rng(seed)

    # 1) Base off-white microscope brightfield background with smooth illumination gradient
    yy, xx = np.mgrid[0:height, 0:width].astype(np.float32)
    nx = (xx / width) - 0.5
    ny = (yy / height) - 0.5
    rad_dist = np.sqrt(nx * nx + ny * ny)

    grad_angle = rng.uniform(0, 2 * np.pi)
    linear_grad = illumination_gradient * (np.cos(grad_angle) * nx + np.sin(grad_angle) * ny)
    radial_falloff = -0.18 * (rad_dist ** 2)
    illum = np.clip(1.0 + linear_grad + radial_falloff, 0.55, 1.15)

    img = np.zeros((height, width, 3), dtype=np.float32)
    for c in range(3):
        img[..., c] = bg_tint[c] * illum

    # 2) Neubauer grid geometry
    if grid_mode == GridMode.FULL_GRID_3MM:
        grid_span_px = min(width, height) * 0.84
        large_sq_px = grid_span_px / 3.0
        px_per_um = large_sq_px / 1000.0
        n_major = 3
        sub_per_major = 4
    else:
        grid_span_px = min(width, height) * 0.72
        large_sq_px = grid_span_px
        px_per_um = large_sq_px / 1000.0
        n_major = 1
        sub_per_major = 4

    origin_x = (width - grid_span_px) * 0.5
    origin_y = (height - grid_span_px) * 0.5

    # Draw Neubauer ruling lines (dark etched chrome lines; triple border on major squares)
    line_darkness = 0.24
    sub_px = large_sq_px / sub_per_major
    total_sub = n_major * sub_per_major
    for i in range(total_sub + 1):
        is_major = (i % sub_per_major) == 0
        pos_x = origin_x + i * sub_px
        pos_y = origin_y + i * sub_px
        offsets = [-3.0, 0.0, 3.0] if (is_major and grid_mode == GridMode.SINGLE_SQUARE_1MM) else [0.0]
        strength = line_darkness if is_major else line_darkness * 0.68
        for off in offsets:
            # Horizontal line
            ly = pos_y + off
            mask_h = (np.abs(yy - ly) <= 1.1) & (xx >= origin_x - 10) & (xx <= origin_x + grid_span_px + 10)
            img[mask_h] *= (1.0 - strength)
            # Vertical line
            lx = pos_x + off
            mask_v = (np.abs(xx - lx) <= 1.1) & (yy >= origin_y - 10) & (yy <= origin_y + grid_span_px + 10)
            img[mask_v] *= (1.0 - strength)

    # 3) Place cells (isolated + touching clumps) inside the grid region
    gt: List[GroundTruthCell] = []
    min_d_px = cell_diameter_um_range[0] * px_per_um
    max_d_px = cell_diameter_um_range[1] * px_per_um

    def sample_radius() -> float:
        return float(rng.uniform(min_d_px * 0.5, max_d_px * 0.5))

    margin = max(14.0, max_d_px * 0.8)
    lo_x = origin_x + margin
    hi_x = origin_x + grid_span_px - margin
    lo_y = origin_y + margin
    hi_y = origin_y + grid_span_px - margin

    def can_place(cx: float, cy: float, r: float, min_gap_factor: float = 1.25) -> bool:
        for g in gt:
            if np.hypot(cx - g.x, cy - g.y) < (r + g.radius_px) * min_gap_factor:
                return False
        return True

    # Place clump pairs first (touching doublets)
    live_rem = num_live
    dead_rem = num_dead
    for _ in range(clump_pairs):
        if live_rem + dead_rem < 2:
            break
        for _attempt in range(80):
            r1 = sample_radius()
            r2 = sample_radius()
            cx1 = float(rng.uniform(lo_x + r1, hi_x - r1))
            cy1 = float(rng.uniform(lo_y + r1, hi_y - r1))
            ang = float(rng.uniform(0, 2 * np.pi))
            dist = (r1 + r2) * float(rng.uniform(0.92, 1.06))
            cx2 = cx1 + dist * np.cos(ang)
            cy2 = cy1 + dist * np.sin(ang)
            if not (lo_x <= cx2 <= hi_x and lo_y <= cy2 <= hi_y):
                continue
            if can_place(cx1, cy1, r1, 1.25) and can_place(cx2, cy2, r2, 1.25):
                live1 = (live_rem > 0) and (dead_rem == 0 or rng.random() < live_rem / (live_rem + dead_rem))
                if live1:
                    live_rem -= 1
                else:
                    dead_rem -= 1
                live2 = (live_rem > 0) and (dead_rem == 0 or rng.random() < live_rem / (live_rem + dead_rem))
                if live2:
                    live_rem -= 1
                else:
                    dead_rem -= 1
                gt.append(GroundTruthCell(cx1, cy1, r1, is_live=live1, is_clumped=True))
                gt.append(GroundTruthCell(cx2, cy2, r2, is_live=live2, is_clumped=True))
                break

    # Place remaining isolated live & dead cells
    labels_rem = [True] * live_rem + [False] * dead_rem
    rng.shuffle(labels_rem)
    for is_live in labels_rem:
        r = sample_radius()
        for _attempt in range(120):
            cx = float(rng.uniform(lo_x, hi_x))
            cy = float(rng.uniform(lo_y, hi_y))
            if can_place(cx, cy, r, 1.22):
                gt.append(GroundTruthCell(cx, cy, r, is_live=is_live, is_clumped=False))
                break

    # 4) Render realistic cell optics onto the brightfield canvas
    for cell in gt:
        pad = int(np.ceil(cell.radius_px * 1.8))
        x0, x1 = max(0, int(cell.x) - pad), min(width, int(cell.x) + pad + 1)
        y0, y1 = max(0, int(cell.y) - pad), min(height, int(cell.y) + pad + 1)
        sub_y, sub_x = np.mgrid[y0:y1, x0:x1].astype(np.float32)
        d = np.sqrt((sub_x - cell.x) ** 2 + (sub_y - cell.y) ** 2) / max(cell.radius_px, 1.0)

        if cell.is_live:
            # Refractile live cell: bright glistening center (d < 0.72) + crisp dark Becke-line ring (0.72..1.08)
            bright_core = np.exp(-((d / 0.56) ** 2)) * float(rng.uniform(0.18, 0.28))
            dark_ring = np.exp(-(((d - 0.88) / 0.20) ** 2)) * float(rng.uniform(0.30, 0.44))
            patch = img[y0:y1, x0:x1]
            # Slight warm/neutral refractile tint
            factor = np.clip(1.0 + bright_core - dark_ring, 0.35, 1.28)
            img[y0:y1, x0:x1] = np.clip(patch * factor[..., None], 0.0, 1.0)
        else:
            # Trypan Blue dead cell: dark cobalt/indigo absorbed interior + soft dark rim
            interior = np.clip(1.0 - np.power(np.clip(d / 1.02, 0.0, 1.5), 3.0), 0.0, 1.0)
            rim = np.exp(-(((d - 0.90) / 0.18) ** 2)) * 0.25
            stain_strength = float(rng.uniform(0.50, 0.72))
            # Trypan blue absorbs red & green strongly, preserves more blue!
            patch = img[y0:y1, x0:x1]
            att_r = 1.0 - stain_strength * (0.86 * interior + 0.35 * rim)
            att_g = 1.0 - stain_strength * (0.68 * interior + 0.30 * rim)
            att_b = 1.0 - stain_strength * (0.28 * interior + 0.20 * rim)
            img[y0:y1, x0:x1, 0] = np.clip(patch[..., 0] * att_r, 0.04, 1.0)
            img[y0:y1, x0:x1, 1] = np.clip(patch[..., 1] * att_g, 0.05, 1.0)
            img[y0:y1, x0:x1, 2] = np.clip(patch[..., 2] * att_b, 0.08, 1.0)

    # 5) Add elongated dust fibers & tiny sub-cellular speckles (non-cell debris!)
    for _ in range(num_debris):
        fx = float(rng.uniform(lo_x, hi_x))
        fy = float(rng.uniform(lo_y, hi_y))
        length = float(rng.uniform(22.0, 58.0))
        ang = float(rng.uniform(0, np.pi))
        t_vals = np.linspace(-length * 0.5, length * 0.5, int(length * 2))
        pxs = np.clip(np.round(fx + t_vals * np.cos(ang)).astype(int), 1, width - 2)
        pys = np.clip(np.round(fy + t_vals * np.sin(ang)).astype(int), 1, height - 2)
        for py, px in zip(pys, pxs):
            img[py - 1:py + 2, px - 1:px + 2] *= 0.62

    # 6) Apply microscope optics blur
    if blur_sigma > 0.1:
        for c in range(3):
            img[..., c] = ndimage.gaussian_filter(img[..., c], sigma=blur_sigma)

    # 7) Apply slight camera rotation (rotate both image and ground-truth coordinates)
    if abs(rotation_deg) > 0.05:
        rad = np.deg2rad(rotation_deg)
        cos_a, sin_a = np.cos(rad), np.sin(rad)
        cx0, cy0 = width * 0.5, height * 0.5
        for c in range(3):
            img[..., c] = ndimage.rotate(img[..., c], rotation_deg, reshape=False, order=1, mode="nearest")
        rotated_gt: List[GroundTruthCell] = []
        for g in gt:
            # scipy.ndimage.rotate positive angle rotates counter-clockwise in screen coords (y-down -> -angle)
            dx = g.x - cx0
            dy = g.y - cy0
            rx = cx0 + dx * cos_a + dy * sin_a
            ry = cy0 - dx * sin_a + dy * cos_a
            rotated_gt.append(GroundTruthCell(rx, ry, g.radius_px, g.is_live, g.is_clumped))
        gt = rotated_gt

    # 8) Optional circular eyepiece vignette (simulating iPhone held up to 10x eyepiece)
    if eyepiece_vignette:
        # Smooth circular aperture centered near image middle with slight offset
        shift_x = float(rng.uniform(-0.02, 0.02))
        shift_y = float(rng.uniform(-0.02, 0.02))
        vx = nx - shift_x
        vy = ny - shift_y
        vr = np.sqrt(vx * vx + vy * vy)
        aperture_r = 0.475
        vignette = 1.0 / (1.0 + np.exp((vr - aperture_r) * 55.0))
        img = img * vignette[..., None] + 0.02 * (1.0 - vignette[..., None])
        # Keep only ground-truth cells clearly inside the (shifted) eyepiece aperture
        gt = [
            g for g in gt
            if np.hypot((g.x / width) - 0.5 - shift_x, (g.y / height) - 0.5 - shift_y) < (aperture_r - 0.03)
        ]

    # 9) Add realistic camera sensor noise
    if noise_std > 0:
        img = np.clip(img + rng.normal(0.0, noise_std, size=img.shape).astype(np.float32), 0.0, 1.0)

    pil_img = Image.fromarray((img * 255.0).round().astype(np.uint8), mode="RGB")
    return SyntheticScenario(
        name=name,
        description=description,
        image=pil_img,
        ground_truth=gt,
        grid_mode=grid_mode,
        px_per_micron=px_per_um,
        origin_x=origin_x,
        origin_y=origin_y,
        rotation_deg=rotation_deg,
    )


def build_benchmark_suite() -> List[SyntheticScenario]:
    """8 diverse, realistic hemocytometer benchmark scenarios."""
    return [
        generate_hemocytometer_image(
            name="01_blank_control",
            description="Blank PBS control slide (0 cells, ruling lines + dust fibers)",
            num_live=0,
            num_dead=0,
            clump_pairs=0,
            eyepiece_vignette=True,
            num_debris=5,
            seed=101,
        ),
        generate_hemocytometer_image(
            name="02_standard_10x_optimal",
            description="Standard 10x eyepiece, 80% viability, optimal density (60 cells)",
            num_live=48,
            num_dead=12,
            clump_pairs=4,
            eyepiece_vignette=True,
            illumination_gradient=0.14,
            seed=202,
        ),
        generate_hemocytometer_image(
            name="03_clumped_doublets",
            description="Heavy touching doublets (14 clump pairs, 70 cells total)",
            num_live=52,
            num_dead=18,
            clump_pairs=14,
            eyepiece_vignette=False,
            illumination_gradient=0.10,
            seed=303,
        ),
        generate_hemocytometer_image(
            name="04_tilted_uneven_eyepiece",
            description="Smartphone eyepiece tilt (+4.5°), strong condenser gradient & vignette",
            num_live=38,
            num_dead=14,
            clump_pairs=4,
            eyepiece_vignette=True,
            illumination_gradient=0.34,
            rotation_deg=4.5,
            bg_tint=(0.86, 0.83, 0.77),  # Warm halogen microscope lamp
            seed=404,
        ),
        generate_hemocytometer_image(
            name="05_low_viability_stress",
            description="Low viability stress assay (~30% live / 70% Trypan Blue dead)",
            num_live=18,
            num_dead=42,
            clump_pairs=5,
            eyepiece_vignette=True,
            bg_tint=(0.80, 0.84, 0.87),  # Cool LED lamp
            seed=505,
        ),
        generate_hemocytometer_image(
            name="06_high_density",
            description="High density culture (135 cells, 12 clump pairs)",
            num_live=108,
            num_dead=27,
            clump_pairs=12,
            eyepiece_vignette=False,
            cell_diameter_um_range=(11.0, 16.5),
            seed=606,
        ),
        generate_hemocytometer_image(
            name="07_dim_noisy_capture",
            description="Dim microscope exposure + higher camera ISO noise",
            num_live=34,
            num_dead=11,
            clump_pairs=3,
            eyepiece_vignette=True,
            noise_std=0.028,
            bg_tint=(0.54, 0.56, 0.55),
            seed=707,
        ),
        generate_hemocytometer_image(
            name="08_full_3x3_grid_4x",
            description="Full 3x3 mm Neubauer grid (wide 4x view, 110 cells)",
            width=1200,
            height=1200,
            grid_mode=GridMode.FULL_GRID_3MM,
            num_live=88,
            num_dead=22,
            clump_pairs=6,
            cell_diameter_um_range=(14.0, 21.0),
            eyepiece_vignette=False,
            blur_sigma=0.5,
            seed=808,
        ),
    ]

"""Image loading, EXIF normalization, eyepiece FOV masking, flat-fielding & QC metrics."""

from __future__ import annotations

import io
from dataclasses import dataclass
from typing import Optional, Tuple

import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage


@dataclass
class PreprocessedImage:
    rgb: np.ndarray                 # float32 [H, W, 3] in [0, 1]
    luma: np.ndarray                # float32 [H, W] perceptual luminance [0, 1]
    flat_rgb: np.ndarray            # float32 [H, W, 3] flat-fielded (bg ~ 1.0)
    flat_luma: np.ndarray           # float32 [H, W] flat-fielded luminance (bg ~ 1.0)
    illumination: np.ndarray        # float32 [H, W] estimated background field
    fov_mask: np.ndarray            # bool [H, W] valid field of view (excludes dark eyepiece vignette)
    scale_factor: float             # working_dim / original_dim (<= 1.0)
    original_size: Tuple[int, int]  # (width, height)
    focus_score: float
    glare_ratio: float
    illumination_uniformity: float
    vignette_detected: bool
    fov_coverage: float


def _high_bit_depth_to_8bit(img: Image.Image) -> Image.Image:
    """Scale a 16-bit, 32-bit or float grayscale image to 8 bits; ``convert("RGB")`` would clip it to white.

    The full scale is the smallest 8, 9, .. 16-bit (or larger) range holding the 99.9th percentile, so 12-bit
    camera data stored in 16 bits is not left almost black. Nothing is subtracted: detection works on
    ratios to the background, and an offset would inflate the contrast of a nearly blank slide.
    """
    arr = np.asarray(img).astype(np.float64)
    finite = np.isfinite(arr)
    if not finite.any():
        return Image.new("L", img.size)
    arr = np.where(finite, arr, 0.0)
    if img.mode == "F" and 0.0 < arr.max() <= 1.0:
        full_scale = 1.0
    else:
        high = max(float(np.percentile(arr, 99.9)), 255.0)
        full_scale = 2.0 ** np.ceil(np.log2(high + 1.0)) - 1.0
    return Image.fromarray(np.clip(np.round(arr * (255.0 / full_scale)), 0, 255).astype(np.uint8))


def load_image_rgb(source: Image.Image | str | bytes) -> Image.Image:
    """Load an image, normalize EXIF orientation, and convert embedded ICC profiles (e.g. Display P3) to sRGB."""
    if isinstance(source, Image.Image):
        img = source
    elif isinstance(source, str):
        img = Image.open(source)
    else:
        img = Image.open(io.BytesIO(source))
    icc_profile = img.info.get("icc_profile")
    img = ImageOps.exif_transpose(img)
    if img.mode in ("I", "F") or img.mode.startswith("I;16"):
        img = _high_bit_depth_to_8bit(img)
    if img.mode != "RGB":
        img = img.convert("RGB")
    profile_bytes = img.info.get("icc_profile") or icc_profile
    if profile_bytes:
        try:
            from PIL import ImageCms
            src_profile = ImageCms.ImageCmsProfile(io.BytesIO(profile_bytes))
            dst_profile = ImageCms.createProfile("sRGB")
            converted = ImageCms.profileToProfile(img, src_profile, dst_profile, outputMode="RGB")
            if converted is not None:
                img = converted
        except Exception:
            pass
    return img


def perspective_warp_rgb(
    img: Image.Image,
    corners: list[tuple[float, float]],
    output_size: Optional[Tuple[int, int]] = None,
) -> Image.Image:
    """Warp a 4-corner quadrilateral (TL, TR, BR, BL in top-left image coords) to a flat rectangle."""
    if len(corners) != 4:
        return img
    tl, tr, br, bl = [np.array(p, dtype=np.float64) for p in corners]
    w_top = np.linalg.norm(tr - tl)
    w_bot = np.linalg.norm(br - bl)
    h_left = np.linalg.norm(bl - tl)
    h_right = np.linalg.norm(br - tr)
    out_w = int(round(output_size[0] if output_size else max(w_top, w_bot)))
    out_h = int(round(output_size[1] if output_size else max(h_left, h_right)))
    out_w = max(64, out_w)
    out_h = max(64, out_h)

    # Solve homography mapping destination -> source for PIL Image.Transform.PERSPECTIVE
    dst = np.array([[0, 0], [out_w, 0], [out_w, out_h], [0, out_h]], dtype=np.float64)
    src = np.array([tl, tr, br, bl], dtype=np.float64)
    A = []
    B = []
    for (dx, dy), (sx, sy) in zip(dst, src):
        A.append([dx, dy, 1, 0, 0, 0, -sx * dx, -sx * dy])
        B.append(sx)
        A.append([0, 0, 0, dx, dy, 1, -sy * dx, -sy * dy])
        B.append(sy)
    coeffs = np.linalg.lstsq(np.array(A, dtype=np.float64), np.array(B, dtype=np.float64), rcond=None)[0]
    return img.transform(
        (out_w, out_h),
        Image.Transform.PERSPECTIVE,
        tuple(coeffs.tolist()),
        resample=Image.Resampling.BICUBIC,
    )


def rgb_to_hsv_array(rgb: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized sRGB [0,1] -> HSV (H in [0,360), S in [0,1], V in [0,1])."""
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    maxc = np.maximum(np.maximum(r, g), b)
    minc = np.minimum(np.minimum(r, g), b)
    delta = maxc - minc

    h = np.zeros_like(maxc)
    nz = delta > 1e-6
    r_max = nz & (maxc == r)
    g_max = nz & (maxc == g) & (~r_max)
    b_max = nz & (~r_max) & (~g_max)

    h[r_max] = (60.0 * (((g[r_max] - b[r_max]) / delta[r_max]) % 6.0))
    h[g_max] = 60.0 * (((b[g_max] - r[g_max]) / delta[g_max]) + 2.0)
    h[b_max] = 60.0 * (((r[b_max] - g[b_max]) / delta[b_max]) + 4.0)
    h = np.mod(h, 360.0)

    s = np.where(maxc > 1e-6, delta / np.maximum(maxc, 1e-6), 0.0)
    v = maxc
    return h.astype(np.float32), s.astype(np.float32), v.astype(np.float32)


def rgb_to_lab_array(rgb: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized sRGB [0,1] -> CIE LAB (D65)."""
    rgb_c = np.clip(rgb, 0.0, 1.0)
    lin = np.where(rgb_c > 0.04045, np.power((rgb_c + 0.055) / 1.055, 2.4), rgb_c / 12.92)
    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047
    y = (0.2126729 * r + 0.7151522 * g + 0.0721750 * b) / 1.00000
    z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883

    eps = 0.008856
    kappa = 903.3

    def f(t: np.ndarray) -> np.ndarray:
        return np.where(t > eps, np.cbrt(np.maximum(t, 0.0)), (kappa * t + 16.0) / 116.0)

    fx, fy, fz = f(x), f(y), f(z)
    L = 116.0 * fy - 16.0
    a = 500.0 * (fx - fy)
    b_star = 200.0 * (fy - fz)
    return L.astype(np.float32), a.astype(np.float32), b_star.astype(np.float32)


class ImagePreprocessor:
    """Performs FOV masking, illumination flat-fielding, and focus/glare QC."""

    @staticmethod
    def preprocess(
        image: Image.Image,
        max_dim: int = 1280,
    ) -> PreprocessedImage:
        orig_w, orig_h = image.size
        long_side = max(orig_w, orig_h)
        if long_side > max_dim:
            scale = max_dim / float(long_side)
            new_w = max(1, int(round(orig_w * scale)))
            new_h = max(1, int(round(orig_h * scale)))
            work_img = image.resize((new_w, new_h), Image.Resampling.LANCZOS)
        else:
            scale = 1.0
            work_img = image

        rgb = np.asarray(work_img, dtype=np.float32) / 255.0
        luma = (0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]).astype(np.float32)

        # 1) Detect circular microscope eyepiece vignette (dark corners)
        fov_mask, vignette_detected = ImagePreprocessor._detect_eyepiece_fov(luma)
        fov_coverage = float(np.mean(fov_mask))

        # 2) Flat-field illumination estimation (normalized convolution inside FOV)
        illumination, flat_rgb, flat_luma, uniformity = ImagePreprocessor._flat_field(rgb, luma, fov_mask)

        # 3) Quality metrics inside valid FOV
        focus_score = ImagePreprocessor._focus_score(flat_luma, fov_mask)
        glare_ratio = ImagePreprocessor._glare_ratio(luma, fov_mask)

        return PreprocessedImage(
            rgb=rgb,
            luma=luma,
            flat_rgb=flat_rgb,
            flat_luma=flat_luma,
            illumination=illumination,
            fov_mask=fov_mask,
            scale_factor=scale,
            original_size=(orig_w, orig_h),
            focus_score=focus_score,
            glare_ratio=glare_ratio,
            illumination_uniformity=uniformity,
            vignette_detected=vignette_detected,
            fov_coverage=fov_coverage,
        )

    @staticmethod
    def _detect_eyepiece_fov(luma: np.ndarray) -> Tuple[np.ndarray, bool]:
        """Detect dark outer borders from smartphone-through-eyepiece vignetting."""
        h, w = luma.shape
        if min(h, w) < 16:
            return np.ones((h, w), dtype=bool), False
        # Check corner brightness vs central brightness
        ch0, ch1 = int(h * 0.25), int(h * 0.75)
        cw0, cw1 = int(w * 0.25), int(w * 0.75)
        center_med = float(np.median(luma[ch0:ch1, cw0:cw1]))
        corner_size = max(8, min(h, w) // 12)
        corners = np.concatenate([
            luma[:corner_size, :corner_size].ravel(),
            luma[:corner_size, -corner_size:].ravel(),
            luma[-corner_size:, :corner_size].ravel(),
            luma[-corner_size:, -corner_size:].ravel(),
        ])
        corner_med = float(np.median(corners))

        if center_med < 0.12 or corner_med > center_med * 0.52:
            # No dark corners. Room light can still brighten them outside the dark ring around the eyepiece.
            ringed = ImagePreprocessor._detect_ringed_fov(luma)
            return (np.ones((h, w), dtype=bool), False) if ringed is None else (ringed, True)

        # Smooth heavily and threshold to find bright circular FOV
        smooth = ndimage.gaussian_filter(luma, sigma=max(3.0, min(h, w) / 80.0))
        thresh = max(0.08, center_med * 0.32)
        raw = smooth > thresh

        # Keep largest connected component containing the bright field
        labeled, n = ndimage.label(raw)
        if n == 0:
            return np.ones((h, w), dtype=bool), False
        sizes = ndimage.sum(raw, labeled, range(1, n + 1))
        largest = int(np.argmax(sizes)) + 1
        mask = labeled == largest
        mask = ndimage.binary_fill_holes(mask)

        # Erode slightly to avoid noisy vignette rim edge artifacts (exact Euclidean disk via EDT)
        erode_r = max(4, int(min(h, w) * 0.018))
        padded = np.pad(mask, 1, mode="constant", constant_values=False)
        eroded = ndimage.distance_transform_edt(padded)[1:-1, 1:-1] > erode_r
        if np.mean(eroded) < 0.15:
            return np.ones((h, w), dtype=bool), False
        return eroded, True

    @staticmethod
    def _detect_ringed_fov(luma: np.ndarray) -> Optional[np.ndarray]:
        """Eyepiece field in a photo whose corners are lit: a bright disc enclosed by a dark ring, else None.

        The disc may be cut off by the image border. Everywhere else its rim must be dark on the outside, which
        no plain micrograph satisfies.
        """
        h, w = luma.shape
        if min(h, w) < 16:
            return None
        step = max(1, min(h, w) // 300)
        small = ndimage.gaussian_filter(luma, sigma=1.5 * step)[::step, ::step]
        sh, sw = small.shape
        if min(sh, sw) < 8:
            return None
        middle = np.zeros(small.shape, dtype=bool)
        middle[int(0.35 * sh):int(0.65 * sh), int(0.35 * sw):int(0.65 * sw)] = True
        yy, xx = np.mgrid[:sh, :sw]
        theta = np.linspace(0.0, 2.0 * np.pi, 72, endpoint=False)
        level = float(np.median(small[middle]))
        best: Optional[Tuple[float, np.ndarray]] = None
        for fraction in (0.15, 0.2, 0.25, 0.32, 0.4, 0.5):
            labels, n = ndimage.label(small > fraction * level)
            if n == 0:
                continue
            counts = np.bincount(labels[middle], minlength=n + 1)
            counts[0] = 0
            disc = ndimage.binary_fill_holes(labels == int(counts.argmax()))
            # An opening cuts bridges to the lit surroundings
            disc = ndimage.distance_transform_edt(np.pad(disc, 1))[1:-1, 1:-1] > 0.03 * min(sh, sw)
            labels, n = ndimage.label(disc)
            if n == 0:
                continue
            disc = labels == int(np.bincount(labels[disc]).argmax())
            if not 0.12 <= disc.mean() <= 0.80:
                continue
            rows, cols = np.nonzero(disc & ~ndimage.binary_erosion(disc))
            inside = (rows > 1) & (rows < sh - 2) & (cols > 1) & (cols < sw - 2)
            if inside.sum() < 40:
                continue
            # Circle through the rim (algebraic fit), refined once without its outliers
            rows, cols = rows[inside].astype(float), cols[inside].astype(float)
            keep = np.ones(rows.size, dtype=bool)
            for _ in range(3):
                a = np.column_stack([cols[keep], rows[keep], np.ones(int(keep.sum()))])
                sol = np.linalg.lstsq(a, cols[keep] ** 2 + rows[keep] ** 2, rcond=None)[0]
                cx, cy = 0.5 * sol[0], 0.5 * sol[1]
                r = float(np.sqrt(max(sol[2] + cx * cx + cy * cy, 1.0)))
                miss = np.abs(np.hypot(cols - cx, rows - cy) - r)
                keep = miss <= max(1.5, 1.5 * float(np.median(miss)))
            circle = (xx - cx) ** 2 + (yy - cy) ** 2 <= r * r
            overlap = float((circle & disc).sum() / max((circle | disc).sum(), 1))
            r_out = r + 0.03 * min(sh, sw)

            def ring(radius: float) -> Tuple[np.ndarray, np.ndarray]:
                rr, cc = cy + radius * np.sin(theta), cx + radius * np.cos(theta)
                seen = (rr >= 0) & (rr <= sh - 1) & (cc >= 0) & (cc <= sw - 1)
                return ndimage.map_coordinates(small, [rr, cc], order=1, mode="nearest"), seen

            inner, _ = ring(0.92 * r)
            outer, seen = ring(1.12 * r_out)
            if seen.sum() < 36 or overlap < 0.88:
                continue
            enclosed = float(np.mean(outer[seen] < 0.6 * inner[seen]))
            if enclosed >= 0.8 and (best is None or overlap > best[0]):
                best = (overlap, (cy, cx, r))
        if best is None:
            return None
        cy, cx, r = (step * v for v in best[1])
        rows, cols = np.ogrid[:h, :w]
        return (cols - cx) ** 2 + (rows - cy) ** 2 <= r * r

    @staticmethod
    def _flat_field(
        rgb: np.ndarray,
        luma: np.ndarray,
        fov_mask: np.ndarray,
    ) -> Tuple[np.ndarray, np.ndarray, np.ndarray, float]:
        """Estimate smooth illumination background using downsampled normalized Gaussian convolution inside FOV."""
        h, w = luma.shape
        sigma = max(18.0, min(h, w) * 0.045)
        fov_f = fov_mask.astype(np.float32)

        # Downsample 4x for low-frequency background estimation (~16x faster, mathematically equivalent)
        ds = 4 if min(h, w) >= 256 else 1
        if ds > 1:
            sh = max(16, h // ds)
            sw = max(16, w // ds)
            zoom_down = (sh / h, sw / w)
            zoom_up = (h / sh, w / sw)
            sigma_s = sigma / ds
            fov_s = ndimage.zoom(fov_f, zoom_down, order=1)
            weight_s = np.maximum(ndimage.gaussian_filter(fov_s, sigma=sigma_s), 1e-4)

            flat_rgb = np.empty_like(rgb)
            for c in range(3):
                ch_s = ndimage.zoom(rgb[..., c] * fov_f, zoom_down, order=1)
                bg_s = ndimage.gaussian_filter(ch_s, sigma=sigma_s) / weight_s
                bg_c = np.maximum(ndimage.zoom(bg_s, zoom_up, order=1)[:h, :w], 0.05)
                flat_rgb[..., c] = np.clip(rgb[..., c] / bg_c, 0.0, 2.0)

            luma_s = ndimage.zoom(luma * fov_f, zoom_down, order=1)
            illum_s = ndimage.gaussian_filter(luma_s, sigma=sigma_s) / weight_s
            illum = np.maximum(ndimage.zoom(illum_s, zoom_up, order=1)[:h, :w], 0.05)
        else:
            weight_safe = np.maximum(ndimage.gaussian_filter(fov_f, sigma=sigma), 1e-4)
            flat_rgb = np.empty_like(rgb)
            for c in range(3):
                bg_c = ndimage.gaussian_filter(rgb[..., c] * fov_f, sigma=sigma) / weight_safe
                bg_c = np.maximum(bg_c, 0.05)
                flat_rgb[..., c] = np.clip(rgb[..., c] / bg_c, 0.0, 2.0)
            illum = np.maximum(ndimage.gaussian_filter(luma * fov_f, sigma=sigma) / weight_safe, 0.05)

        flat_luma = np.clip(luma / illum, 0.0, 2.0).astype(np.float32)

        vals = illum[fov_mask]
        if vals.size > 16:
            p10, p50, p90 = np.percentile(vals, [10, 50, 90])
            uniformity = float(np.clip(1.0 - (p90 - p10) / max(float(p50), 1e-4), 0.0, 1.0))
        else:
            uniformity = 1.0

        return illum.astype(np.float32), flat_rgb.astype(np.float32), flat_luma, uniformity

    @staticmethod
    def _focus_score(flat_luma: np.ndarray, fov_mask: np.ndarray, rulings: Optional[np.ndarray] = None) -> float:
        """Noise-immune variance of Laplacian inside FOV (scaled so standard ~25+ thresholds apply).

        Smoothing (sigma=1.2) attenuates pixel-level sensor noise, and subtracting the robust MAD-squared
        noise floor prevents noisy blurred photos from scoring high. Pixels on ``rulings`` are left out
        when provided: their high contrast would pass a photo whose cells are out of focus.
        """
        h, w = flat_luma.shape
        if min(h, w) < 4:
            return 0.0
        smoothed = ndimage.gaussian_filter(flat_luma, sigma=1.2)
        lap = ndimage.laplace(smoothed * 200.0)
        # Exclude 4px border of FOV mask
        inner = ndimage.binary_erosion(fov_mask, iterations=4)
        if rulings is not None and rulings.any():
            inner &= ~ndimage.binary_dilation(rulings, iterations=2)
        vals = lap[inner] if np.any(inner) else lap.ravel()
        if vals.size == 0:
            return 0.0
        var = float(np.var(vals))
        med = float(np.median(vals))
        mad_sigma = float(np.median(np.abs(vals - med)) * 1.4826)
        excess = max(0.0, var - mad_sigma * mad_sigma)
        return round(28.0 * excess, 2)

    @staticmethod
    def _glare_ratio(luma: np.ndarray, fov_mask: np.ndarray) -> float:
        """Fraction of FOV pixels that are clipped/saturated bright (>= 0.98)."""
        vals = luma[fov_mask]
        if vals.size == 0:
            return 0.0
        return round(float(np.mean(vals >= 0.98)), 4)

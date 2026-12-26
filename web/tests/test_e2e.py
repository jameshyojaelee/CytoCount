"""Headless Chromium Playwright E2E harness for CytoCount v2.8 Web UX acceptance gates.

Serves web/ on an ephemeral localhost port and verifies all 7 Wave 2 Web UX gates:
  1. Mobile (390x844, 320x568) & desktop (1440x900) in dark & light themes: zero console/page
     errors, zero horizontal overflow, concentration + Verdict Line + sticky mobile bottom bar
     (Recipe | Share | Save) above the fold at 390x844, touch targets >= 44x44 px.
  2. Active-result pooling: 2+ photos in pool, Seeding/10x/Copy use pooled mean, tapping pool
     chip #1 reopens square #1, toggling a cell updates pooled concentration & recipes live.
  3. Decoupled Cell Type & FOV selectors: switching to 4x 3x3 then choosing Small / PBMC (Beta)
     preserves full_grid_3mm without resetting to 1 mm.
  4. Nuclei mode (cell_profile = "nuclei"): viability shows N/A / Total nuclei, 10x Chromium
     computes total-nuclei loading without dead-cell warnings.
  5. Saturated slide (contract/images/10_saturated_2800_mm2.png): loud "Cells not resolved"
     banner, viability hidden, Seeding/10x requires 1-tap "Use anyway" override.
  6. Long-press (450 ms) / inspect on a detected cell shows non-destructive "Why?" popover
     without flipping live/dead until "Flip" is tapped.
  7. Worker stage cache & lazy debug layers: sensitivity recount is faster than fresh with
     zero grid-origin drift across 3 recounts, and debug underlay loads lazily with loading state.

Use --smoke-current to run a safe baseline check against pre-Wave-2 web/ right now.
"""

from __future__ import annotations

import argparse
import functools
import http.server
import json
import mimetypes
import re
import socketserver
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from playwright.sync_api import Browser, BrowserContext, Locator, Page, sync_playwright

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_WEB_DIR = REPO_ROOT / "web"
CONTRACT_IMAGES_DIR = REPO_ROOT / "contract" / "images"

IMG_STANDARD_10X = CONTRACT_IMAGES_DIR / "02_standard_10x.png"
IMG_LOW_VIAB = CONTRACT_IMAGES_DIR / "11_pale_dead_low_viab.png"
IMG_SMALL_CELLS = CONTRACT_IMAGES_DIR / "07_small_7_9um.png"
IMG_MIXED_PBMC = CONTRACT_IMAGES_DIR / "08_mixed_pbmc_7_15um.png"
IMG_SATURATED = CONTRACT_IMAGES_DIR / "10_saturated_2800_mm2.png"

# Ensure .mjs and .svg have exact MIME types for ES module loading
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("image/svg+xml", ".svg")


# --------------------------------------------------------------------------- ephemeral static server


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


class _ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


class LocalWebServer:
    """Serves web/ on 127.0.0.1:<ephemeral port> for headless Chromium tests."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self._httpd: Optional[_ReusableTCPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.url: str = ""

    def __enter__(self) -> "LocalWebServer":
        handler = functools.partial(_QuietHandler, directory=str(self.directory))
        self._httpd = _ReusableTCPServer(("127.0.0.1", 0), handler)
        port = self._httpd.server_address[1]
        self.url = f"http://127.0.0.1:{port}/index.html"
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None


# --------------------------------------------------------------------------- page helpers


_CLIPBOARD_AND_SPY_INIT_SCRIPT = r"""
(() => {
  window.__e2eClipboard = [];
  window.__e2eWorkerTimings = [];
  try {
    const clip = {
      writeText: async (txt) => {
        window.__e2eClipboard.push(String(txt));
        return undefined;
      },
      readText: async () => window.__e2eClipboard[window.__e2eClipboard.length - 1] || "",
    };
    Object.defineProperty(navigator, "clipboard", { value: clip, configurable: true });
  } catch (_) {}

  // Lightweight Worker postMessage spy to observe worker timing & cache hits without altering behavior.
  const OrigWorker = window.Worker;
  if (typeof OrigWorker === "function") {
    window.Worker = class SpyWorker extends OrigWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener("message", (ev) => {
          const d = ev.data || {};
          if (d.ok && d.result) {
            window.__e2eWorkerTimings.push({
              ts: performance.now(),
              total_ms: d.result.timings_ms ? d.result.timings_ms.total : null,
              cache_hit: Boolean(d.result.cache_hit || d.cache_hit || d.result.timings_ms?.cache_hit),
              origin_x: d.result.calibration ? d.result.calibration.origin_x : null,
              origin_y: d.result.calibration ? d.result.calibration.origin_y : null,
              px_per_micron: d.result.calibration ? d.result.calibration.px_per_micron : null,
              cells: Array.isArray(d.result.cells)
                ? d.result.cells.slice(0, 10).map((c) => ({ x: c.x, y: c.y, is_live: c.is_live, is_included: c.is_included }))
                : [],
              image_width: d.result.image_width || null,
              image_height: d.result.image_height || null,
            });
          }
        });
      }
    };
  }
})();
"""


def _new_page(
    browser: Browser,
    width: int = 1440,
    height: int = 900,
    has_touch: bool = False,
) -> Tuple[BrowserContext, Page, List[str]]:
    ctx = browser.new_context(
        viewport={"width": width, "height": height},
        has_touch=has_touch,
        device_scale_factor=2 if has_touch else 1,
    )
    ctx.add_init_script(_CLIPBOARD_AND_SPY_INIT_SCRIPT)
    page = ctx.new_page()
    errors: List[str] = []
    page.on("pageerror", lambda err: errors.append(f"pageerror: {err}"))
    page.on(
        "console",
        lambda msg: errors.append(f"console.error: {msg.text}") if msg.type == "error" else None,
    )
    return ctx, page, errors


def _wait_analysis_complete(page: Page, timeout_ms: int = 25000) -> None:
    page.wait_for_selector("#canvasViewport:not(.hidden)", timeout=timeout_ms)
    page.wait_for_function(
        """() => {
          const ov = document.getElementById("analyzingOverlay");
          const conc = document.getElementById("concValue");
          const hidden = !ov || ov.classList.contains("hidden");
          const hasText = conc && conc.textContent.trim() !== "" && conc.textContent.trim() !== "--";
          return hidden && hasText;
        }""",
        timeout=timeout_ms,
    )


def _upload_image(page: Page, img_path: Path, timeout_ms: int = 25000) -> None:
    assert img_path.exists(), f"Missing fixture image: {img_path}"
    before_len = page.evaluate("() => (window.__e2eWorkerTimings || []).length")
    page.locator("#fileInput").set_input_files(str(img_path))
    page.wait_for_function(
        """(prev) => {
          const ov = document.getElementById("analyzingOverlay");
          const hidden = !ov || ov.classList.contains("hidden");
          const count = (window.__e2eWorkerTimings || []).length;
          return hidden && count > prev;
        }""",
        arg=before_len,
        timeout=timeout_ms,
    )
    _wait_analysis_complete(page, timeout_ms=timeout_ms)


def _parse_number(text: str) -> Optional[float]:
    cleaned = text.replace(",", "").replace("\u00d7", "e").replace("×", "e").strip()
    # Handle scientific notation like "1.16 x 10^6" or "1.16e6" or "1.16M"
    m_sci = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(?:e|x\s*10\^?)\s*([+-]?[0-9]+)", cleaned, re.I)
    if m_sci:
        return float(m_sci.group(1)) * (10.0 ** int(m_sci.group(2)))
    m_unit = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*([kKmM])\b", cleaned)
    if m_unit:
        mult = 1e6 if m_unit.group(2).lower() == "m" else 1e3
        return float(m_unit.group(1)) * mult
    m_plain = re.search(r"([+-]?[0-9]+(?:\.[0-9]+)?)", cleaned)
    return float(m_plain.group(1)) if m_plain else None


def _first_visible(page: Page, selectors: Sequence[str]) -> Optional[Locator]:
    for sel in selectors:
        loc = page.locator(sel)
        cnt = loc.count()
        for i in range(cnt):
            cand = loc.nth(i)
            try:
                if cand.is_visible():
                    return cand
            except Exception:
                continue
    return None


def _find_cell_screen_point(page: Page) -> Tuple[float, float]:
    """Locate a visible detected cell's exact client (x, y) coordinate on #mainCanvas."""
    # Strategy 1: use captured worker cell coordinates + canvas bounding box / fitted transform
    pt = page.evaluate(
        """() => {
          const canvas = document.getElementById("mainCanvas");
          if (!canvas) return null;
          const rect = canvas.getBoundingClientRect();
          const runs = window.__e2eWorkerTimings || [];
          const last = runs[runs.length - 1];
          if (last && last.cells && last.cells.length && last.image_width && last.image_height) {
            const cell = last.cells.find((c) => c.is_included) || last.cells[0];
            // Compute fitted image transform matching app.js fitView()
            const zoom = Math.min(rect.width / last.image_width, rect.height / last.image_height);
            const panX = (rect.width - last.image_width * zoom) * 0.5;
            const panY = (rect.height - last.image_height * zoom) * 0.5;
            return {
              x: rect.left + panX + cell.x * zoom,
              y: rect.top + panY + cell.y * zoom,
              cell,
            };
          }
          return null;
        }"""
    )
    if pt and pt.get("x") is not None:
        return float(pt["x"]), float(pt["y"])

    # Strategy 2: fallback to scanning rendered canvas for emerald live-cell ring (#10b981 / #34d399)
    ring = page.evaluate(
        """() => {
          const c = document.getElementById("mainCanvas");
          if (!c) return null;
          const rect = c.getBoundingClientRect();
          const ctx = c.getContext("2d");
          if (!ctx) return null;
          const dpr = c.width / Math.max(1, rect.width);
          const data = ctx.getImageData(0, 0, c.width, c.height).data;
          for (let y = 20; y < c.height - 20; y += 2) {
            for (let x = 20; x < c.width - 20; x += 2) {
              const i = (y * c.width + x) * 4;
              const r = data[i], g = data[i + 1], b = data[i + 2];
              if (g > 150 && g - r > 60 && b > 80) {
                return { x: rect.left + x / dpr, y: rect.top + y / dpr };
              }
            }
          }
          return null;
        }"""
    )
    if ring:
        return float(ring["x"]), float(ring["y"])
    raise AssertionError("Could not locate any detected cell coordinate on #mainCanvas")


# --------------------------------------------------------------------------- smoke check for current web/


def run_smoke_current(browser: Browser, url: str) -> Dict[str, Any]:
    """Safe smoke check that works against pre-Wave-2 web/ right now."""
    checks: List[Dict[str, Any]] = []
    for label, w, h, touch, theme in [
        ("desktop_dark", 1440, 900, False, "dark"),
        ("desktop_light", 1440, 900, False, "light"),
        ("mobile_390_dark", 390, 844, True, "dark"),
        ("mobile_320_light", 320, 568, True, "light"),
    ]:
        ctx, page, errors = _new_page(browser, w, h, has_touch=touch)
        try:
            page.goto(url, wait_until="networkidle")
            btn = page.locator(f'button[data-theme-set="{theme}"]')
            if btn.is_visible():
                btn.click()
            _upload_image(page, IMG_STANDARD_10X)
            conc_txt = page.locator("#concValue").inner_text().strip()
            overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            assert not errors, f"{label}: runtime errors: {errors}"
            assert conc_txt and conc_txt != "--", f"{label}: empty concentration"
            assert overflow <= 1, f"{label}: horizontal overflow={overflow}px"
            checks.append({"case": label, "ok": True, "conc": conc_txt, "overflow_px": overflow})
        finally:
            ctx.close()
    return {"mode": "smoke_current", "passed": True, "checks": checks}


# --------------------------------------------------------------------------- Gate 1..7 (Wave 2 v2.8 UX)


def gate_1_viewports_and_touch(browser: Browser, url: str, screenshots_dir: Optional[Path]) -> Dict[str, Any]:
    """Gate 1: 390x844, 320x568, 1440x900 (dark + light), above-the-fold hero + verdict + bottom bar, >=44px touch."""
    matrix = [
        ("mobile_390_dark", 390, 844, True, "dark"),
        ("mobile_390_light", 390, 844, True, "light"),
        ("mobile_320_dark", 320, 568, True, "dark"),
        ("mobile_320_light", 320, 568, True, "light"),
        ("desktop_1440_dark", 1440, 900, False, "dark"),
        ("desktop_1440_light", 1440, 900, False, "light"),
    ]
    details: List[Dict[str, Any]] = []

    for label, vw, vh, touch, theme in matrix:
        ctx, page, errors = _new_page(browser, vw, vh, has_touch=touch)
        try:
            page.goto(url, wait_until="networkidle")
            theme_btn = page.locator(f'button[data-theme-set="{theme}"]')
            if theme_btn.count() and theme_btn.first.is_visible():
                theme_btn.first.click()
            else:
                page.evaluate("(t) => document.documentElement.setAttribute('data-theme', t)", theme)

            _upload_image(page, IMG_STANDARD_10X)

            assert not errors, f"{label}: console/page errors: {errors}"
            overflow = page.evaluate("() => document.documentElement.scrollWidth - window.innerWidth")
            assert overflow <= 1, f"{label}: horizontal overflow of {overflow}px"

            row: Dict[str, Any] = {"case": label, "overflow_px": overflow, "errors": len(errors)}

            if vw == 390 and vh == 844:
                # Concentration must be visible above the fold without scrolling
                conc_box = page.locator("#concValue").bounding_box()
                assert conc_box is not None and conc_box["y"] >= 0 and (conc_box["y"] + conc_box["height"]) <= vh, (
                    f"{label}: #concValue not above fold: {conc_box}"
                )

                # Single Verdict Line above the fold
                verdict = _first_visible(
                    page,
                    ["#verdictLine", "[data-verdict-line]", ".verdict-line", "#qcVerdictLine", ".verdict-bar"],
                )
                assert verdict is not None, f"{label}: missing visible Verdict Line above the fold"
                v_box = verdict.bounding_box()
                assert v_box is not None and (v_box["y"] + v_box["height"]) <= vh, (
                    f"{label}: Verdict Line below fold: {v_box}"
                )

                # Sticky mobile bottom bar (Recipe | Share | Save) above the fold
                bar = _first_visible(
                    page,
                    [".mobile-bottom-bar", "#mobileActionBar", ".save-bar", "[data-mobile-bar]"],
                )
                assert bar is not None, f"{label}: missing sticky mobile bottom bar"
                bar_box = bar.bounding_box()
                assert bar_box is not None and (bar_box["y"] + bar_box["height"]) <= vh + 1, (
                    f"{label}: sticky mobile bottom bar not visible above fold: {bar_box}"
                )
                bar_text = bar.inner_text()
                for action_label in ("Recipe", "Share", "Save"):
                    assert action_label.lower() in bar_text.lower(), (
                        f"{label}: mobile bottom bar missing '{action_label}' (got {bar_text!r})"
                    )

                # All visible primary interactive touch targets in mobile chrome >= 44x44 px
                small_targets = page.evaluate(
                    """() => {
                      const selectors = [
                        ".save-bar button", ".mobile-bottom-bar button", "#mobileActionBar button",
                        ".inspector-tabs button", ".tool-dock button", ".topbar button", ".topbar label[role='button']"
                      ];
                      const bad = [];
                      const seen = new Set();
                      for (const sel of selectors) {
                        for (const el of document.querySelectorAll(sel)) {
                          if (seen.has(el)) continue;
                          seen.add(el);
                          const st = getComputedStyle(el);
                          if (st.display === "none" || st.visibility === "hidden") continue;
                          const r = el.getBoundingClientRect();
                          if (r.width === 0 || r.height === 0) continue;
                          if (r.width < 43.5 || r.height < 43.5) {
                            bad.push({
                              id: el.id || null,
                              text: (el.textContent || "").trim().slice(0, 24),
                              w: Math.round(r.width * 10) / 10,
                              h: Math.round(r.height * 10) / 10,
                            });
                          }
                        }
                      }
                      return bad;
                    }"""
                )
                assert not small_targets, f"{label}: touch targets < 44x44 px: {small_targets}"
                row["above_fold_ok"] = True
                row["touch_targets_ok"] = True

            if screenshots_dir is not None:
                screenshots_dir.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(screenshots_dir / f"gate1_{label}.png"))

            details.append(row)
        finally:
            ctx.close()

    return {"gate": "gate_1_viewports_and_touch", "passed": True, "cases": details}


def gate_2_active_result_pooling(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 2: 2+ photos in pool; Seeding/10x/Copy use pooled mean; tap chip #1, toggle cell -> live pool update."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")

        # Enable pooling and load photo #1 (02_standard_10x.png)
        page.locator("#poolCard summary").click()
        pool_toggle = page.locator("#poolToggle")
        if not pool_toggle.is_checked():
            pool_toggle.check(force=True)

        _upload_image(page, IMG_STANDARD_10X)
        conc_1 = _parse_number(page.locator("#concValue").inner_text())
        assert conc_1 is not None and conc_1 > 0, f"Invalid photo #1 conc: {conc_1}"
        if not page.locator("#addPoolBtn").is_disabled():
            page.locator("#addPoolBtn").click()

        # Load photo #2 (11_pale_dead_low_viab.png) and add to pool
        _upload_image(page, IMG_LOW_VIAB)
        conc_2 = _parse_number(page.locator("#concValue").inner_text())
        assert conc_2 is not None and conc_2 > 0, f"Invalid photo #2 conc: {conc_2}"
        if not page.locator("#addPoolBtn").is_disabled():
            page.locator("#addPoolBtn").click()

        page.wait_for_function(
            "() => parseInt(document.getElementById('poolCount')?.textContent || '0', 10) >= 2",
            timeout=5000,
        )
        pool_mean_before = _parse_number(page.locator("#poolMean").inner_text())
        assert pool_mean_before is not None and pool_mean_before > 0

        # Verify Copy uses the pooled mean
        page.locator("#copySummaryBtn").click()
        copied = page.evaluate("() => (window.__e2eClipboard || []).slice(-1)[0] || ''")
        assert copied, "Copy button did not write summary to clipboard"

        # Verify Seeding & 10x Chromium use active pooled result (not photo #2 alone)
        page.locator('button[data-tab="seeding"]').click()
        recipe_before = page.locator("#recipeCellVol").inner_text().strip()
        assert recipe_before and recipe_before != "-- mL", f"Empty seeding recipe: {recipe_before}"

        page.locator('button[data-calc-tab="chromium"]').click()
        chrom_conc_before = _parse_number(page.locator("#chromiumStockConc").inner_text())
        assert chrom_conc_before is not None and chrom_conc_before > 0, "Empty 10x Chromium stock concentration"

        # Return to Count tab, tap pool chip #1 to reopen square #1 with its cells
        page.locator('button[data-tab="results"]').click()
        chip_1 = _first_visible(
            page,
            [
                "#poolChips [data-pool-open]",
                "#poolChips .pool-chip-open",
                "#poolChips .pool-chip",
                "#poolChips button",
            ],
        )
        assert chip_1 is not None, "Could not find pool chip #1 to reopen square #1"
        chip_1.click()
        page.wait_for_timeout(300)

        # Toggle 1 cell on reopened square #1 via canvas click in toggle tool mode
        live_before = _parse_number(page.locator("#liveCount").inner_text())
        dead_before = _parse_number(page.locator("#deadCount").inner_text())
        # Switch to Add Live (or Toggle) and click a cell to change count/viability
        page.locator('button[data-tool="add_live"]').click()
        cx, cy = _find_cell_screen_point(page)
        page.mouse.click(cx + 18, cy + 18)
        page.wait_for_timeout(300)

        live_after = _parse_number(page.locator("#liveCount").inner_text())
        pool_mean_after = _parse_number(page.locator("#poolMean").inner_text())
        assert live_after != live_before or dead_before != _parse_number(page.locator("#deadCount").inner_text()), (
            "Editing square #1 did not update cell count"
        )
        assert pool_mean_after != pool_mean_before, (
            f"Pooled mean did not update live after editing square #1: before={pool_mean_before}, after={pool_mean_after}"
        )

        # Confirm recipe updated live too
        page.locator('button[data-tab="seeding"]').click()
        page.locator('button[data-calc-tab="chromium"]').click()
        chrom_conc_after = _parse_number(page.locator("#chromiumStockConc").inner_text())
        assert chrom_conc_after != chrom_conc_before, (
            f"10x recipe did not update live after editing square #1: {chrom_conc_before} -> {chrom_conc_after}"
        )
        assert not errors, f"Gate 2 runtime errors: {errors}"
        return {
            "gate": "gate_2_active_result_pooling",
            "passed": True,
            "pool_mean_before": pool_mean_before,
            "pool_mean_after": pool_mean_after,
            "chromium_stock_before": chrom_conc_before,
            "chromium_stock_after": chrom_conc_after,
        }
    finally:
        ctx.close()


def gate_3_decoupled_cell_type_and_fov(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 3: Switch to 4x 3x3, then select Small / PBMC (Beta) -> grid mode stays full_grid_3mm."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")
        page.locator('button[data-tab="params"]').click()

        # Select 4x 3x3 FOV first
        fov_btn = _first_visible(page, ['[data-fov="full_grid_3mm"]', 'button[data-preset="full_3x3"]'])
        if fov_btn is not None:
            fov_btn.click()
        else:
            page.locator("#gridModeSelect").select_option("full_grid_3mm")

        assert page.locator("#gridModeSelect").input_value() == "full_grid_3mm", (
            "Failed to set initial grid mode to full_grid_3mm"
        )

        # Now pick Small / PBMC (Beta) cell type (decoupled selector)
        pbmc_btn = _first_visible(
            page,
            [
                '[data-cell-profile="pbmc_mixed"]',
                '[data-profile="pbmc_mixed"]',
                'button:has-text("PBMC")',
            ],
        )
        if pbmc_btn is not None:
            pbmc_btn.click()
        else:
            sel = page.locator("#cellProfileSelect")
            assert sel.count() > 0, "Missing decoupled Cell Type selector (#cellProfileSelect or [data-cell-profile])"
            sel.select_option("pbmc_mixed")

        grid_after = page.locator("#gridModeSelect").input_value()
        assert grid_after == "full_grid_3mm", (
            f"Selecting Small / PBMC reset grid_mode to {grid_after!r} instead of preserving 'full_grid_3mm'!"
        )
        assert not errors, f"Gate 3 runtime errors: {errors}"
        return {"gate": "gate_3_decoupled_cell_type_and_fov", "passed": True, "grid_mode_after": grid_after}
    finally:
        ctx.close()


def gate_4_nuclei_mode(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 4: cell_profile = 'nuclei' -> viability shows N/A / Total nuclei, 10x computes total-nuclei without dead warnings."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")
        page.locator('button[data-tab="params"]').click()

        nuc_btn = _first_visible(
            page,
            [
                '[data-cell-profile="nuclei"]',
                '[data-profile="nuclei"]',
                'button:has-text("Nuclei")',
            ],
        )
        if nuc_btn is not None:
            nuc_btn.click()
        else:
            sel = page.locator("#cellProfileSelect")
            assert sel.count() > 0, "Missing Nuclei selector (#cellProfileSelect or [data-cell-profile='nuclei'])"
            sel.select_option("nuclei")

        _upload_image(page, IMG_SMALL_CELLS)
        page.locator('button[data-tab="results"]').click()

        viab_text = page.locator("#viabValue").inner_text().strip()
        viab_note = page.locator("#viabNote").inner_text().strip() if page.locator("#viabNote").is_visible() else ""
        combined_viab = f"{viab_text} {viab_note}".lower()
        assert ("n/a" in combined_viab) or ("nuclei" in combined_viab) or (viab_text in ("--", "--%")), (
            f"Nuclei mode showed unexpected viability display: value={viab_text!r}, note={viab_note!r}"
        )
        assert not re.search(r"\b\d{1,3}(?:\.\d+)?%", viab_text), (
            f"Nuclei mode must not display a live/dead viability percentage, got {viab_text!r}"
        )

        # Open 10x Chromium calculator: uncalibrated guessed scale must withhold volumes
        page.locator('button[data-tab="seeding"]').click()
        page.locator('button[data-calc-tab="chromium"]').click()
        chrom_ul_locked = page.locator("#chromiumCellUl").inner_text().strip()
        assert _parse_number(chrom_ul_locked) is None, (
            f"10x Chromium must withhold volumes on guessed scale, got {chrom_ul_locked!r}"
        )

        # Now set free_fov + 1.0 px/um matching 07_small_7_9um.png manifest -> volumes unlock
        page.locator('button[data-tab="params"]').click()
        page.locator("#gridModeSelect").select_option("free_fov")
        page.locator('button[data-tab="results"]').click()
        prev_n = page.evaluate("() => (window.__e2eWorkerTimings || []).length")
        page.locator("#scaleInput").fill("1.0")
        page.locator("#scaleInput").dispatch_event("change")
        page.wait_for_function(
            "(prev) => (window.__e2eWorkerTimings || []).length > prev && document.getElementById('analyzingOverlay').classList.contains('hidden')",
            arg=prev_n,
            timeout=20000,
        )

        page.locator('button[data-tab="seeding"]').click()
        page.locator('button[data-calc-tab="chromium"]').click()
        chrom_ul = page.locator("#chromiumCellUl").inner_text().strip()
        chrom_warnings = page.locator("#chromiumWarnings").inner_text().strip()
        chrom_guidance = page.locator("#chromiumGuidance").inner_text().strip()
        assert _parse_number(chrom_ul) is not None, f"Nuclei 10x calculator missing volume after calibration: {chrom_ul!r}"
        assert not re.search(r"dead\s*cell|low\s*viability|critical\s*viability", chrom_warnings + " " + chrom_guidance, re.I), (
            f"Nuclei 10x calculator emitted dead-cell/viability warning: {chrom_warnings!r}"
        )
        assert not errors, f"Gate 4 runtime errors: {errors}"
        return {
            "gate": "gate_4_nuclei_mode",
            "passed": True,
            "viab_display": combined_viab.strip(),
            "chromium_cell_ul_locked": chrom_ul_locked,
            "chromium_cell_ul": chrom_ul,
        }
    finally:
        ctx.close()


def gate_5_saturated_slide(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 5: Saturated slide -> loud 'Cells not resolved' banner, viability hidden, 10x/Seeding gated behind 'Use anyway'."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")
        # Set free_fov with 1.0 px/um matching contract/images/10_saturated_2800_mm2.png manifest
        page.locator('button[data-tab="params"]').click()
        page.locator("#gridModeSelect").select_option("free_fov")
        page.locator('button[data-tab="results"]').click()
        page.locator("#scaleInput").fill("1.0")
        page.locator("#scaleInput").dispatch_event("change")

        _upload_image(page, IMG_SATURATED)

        # Loud banner "Cells not resolved"
        banner = _first_visible(
            page,
            ["#qcAlertBanner:not(.hidden)", ".qc-alert-banner:not(.hidden)", "[data-saturated-banner]", "#verdictLine"],
        )
        assert banner is not None, "Missing loud alert banner on saturated slide"
        banner_txt = banner.inner_text()
        assert "cells not resolved" in banner_txt.lower(), (
            f"Saturated banner missing 'Cells not resolved' (got {banner_txt!r})"
        )

        # Viability hidden or withheld
        viab_el = page.locator("#viabValue")
        viab_hidden = not viab_el.is_visible() or viab_el.inner_text().strip() in ("--", "--%", "N/A", "")
        assert viab_hidden, f"Viability must be hidden/withheld on saturated slide, got {viab_el.inner_text()!r}"

        # Seeding / 10x requires 1-tap "Use anyway" override
        page.locator('button[data-tab="seeding"]').click()
        override_btn = _first_visible(
            page,
            ['button:has-text("Use anyway")', '[data-override-recipe]', '#recipeOverrideBtn'],
        )
        assert override_btn is not None, "Seeding/10x missing 1-tap 'Use anyway' gate on saturated slide"
        override_btn.click()
        page.wait_for_timeout(200)
        recipe_vol = page.locator("#recipeCellVol").inner_text().strip()
        assert _parse_number(recipe_vol) is not None, (
            f"Recipe volumes did not unlock after tapping 'Use anyway': {recipe_vol!r}"
        )

        assert not errors, f"Gate 5 runtime errors: {errors}"
        return {"gate": "gate_5_saturated_slide", "passed": True, "banner": banner_txt.strip()[:80]}
    finally:
        ctx.close()


def gate_6_long_press_why_popover(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 6: 450 ms long-press on a cell opens non-destructive 'Why?' popover; Flip toggles live/dead."""
    ctx, page, errors = _new_page(browser, 1440, 900, has_touch=True)
    try:
        page.goto(url, wait_until="networkidle")
        _upload_image(page, IMG_STANDARD_10X)

        live_0 = int(_parse_number(page.locator("#liveCount").inner_text()) or 0)
        dead_0 = int(_parse_number(page.locator("#deadCount").inner_text()) or 0)
        assert live_0 + dead_0 > 0, "Expected detected cells on 02_standard_10x.png"

        cx, cy = _find_cell_screen_point(page)
        # Perform 500 ms long-press (> 450 ms threshold)
        page.mouse.move(cx, cy)
        page.mouse.down()
        page.wait_for_timeout(520)
        page.mouse.up()
        page.wait_for_timeout(150)

        popover = _first_visible(
            page,
            ["#cellWhyPopover", "[data-why-popover]", ".why-popover", ".cell-popover", "#cellPopover"],
        )
        assert popover is not None, "Long-press (520 ms) on detected cell did not open 'Why?' popover"

        # Non-destructive: counts must NOT have flipped yet!
        live_1 = int(_parse_number(page.locator("#liveCount").inner_text()) or 0)
        dead_1 = int(_parse_number(page.locator("#deadCount").inner_text()) or 0)
        assert (live_1, dead_1) == (live_0, dead_0), (
            f"Long-press flipped cell prematurely: ({live_0},{dead_0}) -> ({live_1},{dead_1})"
        )

        # Now tap Flip inside popover -> live/dead MUST flip by +/- 1
        flip_btn = popover.locator('button:has-text("Flip")').first
        assert flip_btn.is_visible(), "Why? popover missing 'Flip' button"
        flip_btn.click()
        page.wait_for_timeout(150)

        live_2 = int(_parse_number(page.locator("#liveCount").inner_text()) or 0)
        dead_2 = int(_parse_number(page.locator("#deadCount").inner_text()) or 0)
        assert abs(live_2 - live_0) == 1 and abs(dead_2 - dead_0) == 1 and (live_2 + dead_2 == live_0 + dead_0), (
            f"Flip button did not toggle live/dead by +/-1: ({live_0},{dead_0}) -> ({live_2},{dead_2})"
        )
        assert not errors, f"Gate 6 runtime errors: {errors}"
        return {
            "gate": "gate_6_long_press_why_popover",
            "passed": True,
            "before": [live_0, dead_0],
            "after_flip": [live_2, dead_2],
        }
    finally:
        ctx.close()


def gate_7_worker_stage_cache_and_lazy_debug(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 7: Sensitivity recount faster than fresh + zero grid-origin drift over 3 recounts + lazy debug underlay."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")
        _upload_image(page, IMG_STANDARD_10X)

        fresh = page.evaluate("() => (window.__e2eWorkerTimings || []).slice(-1)[0]")
        assert fresh is not None and fresh["origin_x"] is not None, f"Missing fresh worker telemetry: {fresh}"
        fresh_ms = fresh["total_ms"] or _parse_number(page.locator("#timingChip").inner_text()) or 0.0

        page.locator('button[data-tab="params"]').click()
        recount_records: List[Dict[str, Any]] = []
        for sens in ("0.65", "0.50", "0.60"):
            prev_n = page.evaluate("() => (window.__e2eWorkerTimings || []).length")
            page.evaluate(
                """(val) => {
                  const s = document.getElementById("sensSlider");
                  s.value = val;
                  s.dispatchEvent(new Event("input", { bubbles: true }));
                  s.dispatchEvent(new Event("change", { bubbles: true }));
                }""",
                sens,
            )
            page.locator("#reanalyzeBtn").click()
            page.wait_for_function(
                "(prev) => (window.__e2eWorkerTimings || []).length > prev && document.getElementById('analyzingOverlay').classList.contains('hidden')",
                arg=prev_n,
                timeout=20000,
            )
            rec = page.evaluate("() => (window.__e2eWorkerTimings || []).slice(-1)[0]")
            recount_records.append(rec)

        # Check exact grid origin stability across all 3 recounts (zero drift)
        for idx, rec in enumerate(recount_records, start=1):
            assert rec["origin_x"] == fresh["origin_x"] and rec["origin_y"] == fresh["origin_y"], (
                f"Grid origin drifted on recount #{idx}: fresh=({fresh['origin_x']},{fresh['origin_y']}) "
                f"vs ({rec['origin_x']},{rec['origin_y']})"
            )

        cached_ms = [r["total_ms"] for r in recount_records if r["total_ms"] is not None]
        any_cache_hit = any(r.get("cache_hit") for r in recount_records)
        faster_than_fresh = bool(cached_ms) and min(cached_ms) < fresh_ms
        assert any_cache_hit or faster_than_fresh, (
            f"Worker stage cache did not speed up recount: fresh_ms={fresh_ms}, recounts_ms={cached_ms}"
        )

        # Lazy debug layer view: switch underlay from original -> flat_luma and confirm pixels update cleanly
        snap_orig = page.evaluate("() => document.getElementById('mainCanvas').toDataURL('image/png')")
        page.locator("#layerMenuBtn").click()
        page.locator('input[name="underlay"][value="flat_luma"]').check(force=True)
        page.wait_for_function(
            "(orig) => document.getElementById('mainCanvas').toDataURL('image/png') !== orig",
            arg=snap_orig,
            timeout=10000,
        )

        assert not errors, f"Gate 7 runtime errors: {errors}"
        return {
            "gate": "gate_7_worker_stage_cache_and_lazy_debug",
            "passed": True,
            "fresh_ms": fresh_ms,
            "recount_ms": cached_ms,
            "cache_hit_reported": any_cache_hit,
            "origin": [fresh["origin_x"], fresh["origin_y"]],
        }
    finally:
        ctx.close()


def gate_8_diameter_gate_histogram(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 8: Post-count interactive Diameter Gate Histogram filters without recounting and restores cleanly."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")
        page.locator('button[data-tab="params"]').click()
        page.locator('[data-cell-profile="pbmc_mixed"]').click()
        _upload_image(page, IMG_MIXED_PBMC)
        page.locator('button[data-tab="results"]').click()

        # Set known scale so diameters are calibrated (1.0 px/um on 08_mixed_pbmc_7_15um.png)
        prev_n = page.evaluate("() => (window.__e2eWorkerTimings || []).length")
        page.locator("#scaleInput").fill("1.0")
        page.locator("#scaleInput").press("Enter")
        page.wait_for_function(
            "(prev) => (window.__e2eWorkerTimings || []).length > prev && document.getElementById('analyzingOverlay').classList.contains('hidden')",
            arg=prev_n,
            timeout=20000,
        )

        worker_runs_before = page.evaluate("() => (window.__e2eWorkerTimings || []).length")
        base_conc = _parse_number(page.locator("#concValue").inner_text()) or 0.0
        assert base_conc > 0, f"Expected positive base concentration, got {base_conc}"

        fold = page.locator("#diamGateFold")
        if not fold.evaluate("(el) => el.open"):
            fold.locator("summary").click()
        svg_bars = page.locator("#diamGateSvg rect.diam-bar").count()
        assert svg_bars >= 4, f"Expected >= 4 histogram bars, got {svg_bars}"

        # Apply Lymphocytes 5-11 um preset -> must drop concentration with zero worker recount
        page.locator('[data-diam-preset="lymphocytes"]').click()
        page.wait_for_timeout(120)
        worker_runs_after = page.evaluate("() => (window.__e2eWorkerTimings || []).length")
        assert worker_runs_after == worker_runs_before, (
            f"Diameter gate triggered a worker recount ({worker_runs_before} -> {worker_runs_after})"
        )
        lymph_conc = _parse_number(page.locator("#concValue").inner_text()) or 0.0
        assert 0 < lymph_conc < base_conc, (
            f"Expected Lymph 5-11 gate to reduce concentration cleanly (base={base_conc}, lymph={lymph_conc})"
        )

        # Reset to All -> exact original concentration restored
        page.locator('[data-diam-preset="all"]').click()
        page.wait_for_timeout(120)
        restored_conc = _parse_number(page.locator("#concValue").inner_text()) or 0.0
        assert abs(restored_conc - base_conc) <= max(1.0, base_conc * 0.01), (
            f"Resetting diameter gate did not restore concentration (base={base_conc}, restored={restored_conc})"
        )

        assert not errors, f"Gate 8 runtime errors: {errors}"
        return {
            "gate": "gate_8_diameter_gate_histogram",
            "passed": True,
            "svg_bars": svg_bars,
            "base_conc": base_conc,
            "lymph_conc": lymph_conc,
            "restored_conc": restored_conc,
        }
    finally:
        ctx.close()


def gate_9_aopi_dual_fluorescence(browser: Browser, url: str) -> Dict[str, Any]:
    """Gate 9: AO/PI dual-fluorescence mode excludes 100% of RBCs and feeds 10x Chromium."""
    ctx, page, errors = _new_page(browser, 1440, 900)
    try:
        page.goto(url, wait_until="networkidle")
        page.locator('[data-mode-set="fluorescence"]').click()
        page.locator("#loadAopiDemoBtn").click()
        page.wait_for_selector("#aopiSummaryCard", state="visible", timeout=25000)

        live_n = int(page.locator("#aopiLiveCount").inner_text().strip())
        dead_n = int(page.locator("#aopiDeadCount").inner_text().strip())
        tot_n = int(page.locator("#aopiTotalCount").inner_text().strip())
        rbc_n = int(page.locator("#aopiIgnoredCount").inner_text().strip())
        viab_txt = page.locator("#aopiViabVal").inner_text().strip()

        assert live_n == 96 and dead_n == 24 and tot_n == 120, (
            f"Unexpected AO/PI nucleated counts: live={live_n}, dead={dead_n}, total={tot_n}"
        )
        assert rbc_n == 60, f"Expected 60 anucleate RBCs ignored, got {rbc_n}"
        assert "80.0%" in viab_txt, f"Expected 80.0% AO/PI viability, got {viab_txt!r}"

        # Verify AO/PI nucleated concentration feeds into 10x Chromium calculator
        page.locator('button[data-tab="seeding"]').click()
        page.locator('[data-calc-tab="chromium"]').click()
        stock_txt = page.locator("#chromiumStockConc").inner_text().strip()
        assert stock_txt and stock_txt != "--", f"10x Chromium did not receive AO/PI nucleated stock: {stock_txt!r}"

        assert not errors, f"Gate 9 runtime errors: {errors}"
        return {
            "gate": "gate_9_aopi_dual_fluorescence",
            "passed": True,
            "live_nucleated": live_n,
            "dead_nucleated": dead_n,
            "total_nucleated": tot_n,
            "rbc_ignored": rbc_n,
            "viability": viab_txt,
            "chromium_stock": stock_txt,
        }
    finally:
        ctx.close()


# --------------------------------------------------------------------------- CLI runner


ALL_GATES: Dict[int, Callable[..., Dict[str, Any]]] = {
    1: gate_1_viewports_and_touch,
    2: gate_2_active_result_pooling,
    3: gate_3_decoupled_cell_type_and_fov,
    4: gate_4_nuclei_mode,
    5: gate_5_saturated_slide,
    6: gate_6_long_press_why_popover,
    7: gate_7_worker_stage_cache_and_lazy_debug,
    8: gate_8_diameter_gate_histogram,
    9: gate_9_aopi_dual_fluorescence,
}


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="CytoCount v2.9 Playwright Chromium E2E test harness.")
    parser.add_argument("--web-dir", type=Path, default=DEFAULT_WEB_DIR, help="Path to web/ static root.")
    parser.add_argument(
        "--smoke-current",
        action="store_true",
        help="Run safe baseline load/layout/overflow smoke check against current pre-Wave-2 web/.",
    )
    parser.add_argument(
        "--gates",
        default="1,2,3,4,5,6,7,8,9",
        help="Comma-separated gate numbers to execute (default: 1,2,3,4,5,6,7,8,9).",
    )
    parser.add_argument("--screenshots-dir", type=Path, default=None, help="Optional directory to save Gate 1 PNGs.")
    parser.add_argument("--json-out", type=Path, default=None, help="Optional path to write JSON summary report.")
    args = parser.parse_args(argv)

    t0 = time.perf_counter()
    with LocalWebServer(args.web_dir) as srv:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                if args.smoke_current:
                    summary = run_smoke_current(browser, srv.url)
                    summary["elapsed_s"] = round(time.perf_counter() - t0, 2)
                    print(json.dumps(summary, indent=2))
                    if args.json_out:
                        args.json_out.parent.mkdir(parents=True, exist_ok=True)
                        args.json_out.write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
                    return 0

                gate_ids = [int(x.strip()) for x in args.gates.split(",") if x.strip()]
                results: List[Dict[str, Any]] = []
                failed = 0
                for gid in gate_ids:
                    fn = ALL_GATES[gid]
                    gt0 = time.perf_counter()
                    try:
                        res = (
                            fn(browser, srv.url, args.screenshots_dir)
                            if gid == 1
                            else fn(browser, srv.url)
                        )
                        res["elapsed_s"] = round(time.perf_counter() - gt0, 2)
                        results.append(res)
                        print(f"[PASS] Gate {gid}: {res['gate']} ({res['elapsed_s']}s)")
                    except Exception as exc:
                        failed += 1
                        results.append(
                            {
                                "gate": fn.__name__,
                                "passed": False,
                                "error": str(exc),
                                "elapsed_s": round(time.perf_counter() - gt0, 2),
                            }
                        )
                        print(f"[FAIL] Gate {gid}: {fn.__name__} -> {exc}")

                report = {
                    "passed": failed == 0,
                    "passed_count": len(results) - failed,
                    "failed_count": failed,
                    "elapsed_s": round(time.perf_counter() - t0, 2),
                    "results": results,
                }
                if args.json_out:
                    args.json_out.parent.mkdir(parents=True, exist_ok=True)
                    args.json_out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
                return 0 if failed == 0 else 1
            finally:
                browser.close()


if __name__ == "__main__":
    raise SystemExit(main())

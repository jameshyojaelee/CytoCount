# CytoCount

Automated hemocytometer cell counting and Trypan Blue viability analyzer.

CytoCount runs **100% locally on-device** as a zero-dependency static Web App / PWA (`web/`), with matching Python (`engine/cytocount/`) and native Swift (`Packages/CytoCountCore/` + `Sources/CytoCount/`) engines.

## Highlights

- **100% client-side offline PWA (`web/`):**
  - Runs the full CV pipeline inside a browser Web Worker (`web/engine/cv-core.js`)—images never leave the user's device, works offline in cell culture rooms via Service Worker (`web/sw.js`), saves history locally in `IndexedDB`, and exports RFC-4180 CSVs, annotated PNGs, and pure-JS PDF reports.
  - Deploy `web/` directly to **Cloudflare Pages**, **Vercel**, or **GitHub Pages** for **$0** with no build step and no backend server.
- **Physics-grounded brightfield & Trypan Blue CV engine:**
  - Circular eyepiece vignette masking, downsampled normalized flat-field illumination correction, focus & glare checks.
  - Neubauer ruling-line detection, triple-ruling suppression/inpainting, and automatic `px/µm` calibration (`0.5%` mean scale error).
  - Multi-scale scale-normalized LoG (`-σ²∇²G`) + marker-seeded watershed clump splitting + 8-sector angular surround symmetry + white-balanced CIE LAB/HSV Trypan Blue viability classification.
- **Multi-channel fluorescence counting (Web PWA + Python engine):**
  - Drag-and-drop real 8-bit/16-bit TIFFs (including LZW-compressed Thermo Fisher Countess 3 FL stacks decoded client-side via `web/engine/tiff-decoder.js`), PNG, or JPEG.
  - Supports Brightfield + 1–3 fluorescence channels (GFP/FITC, RFP/mCherry, CFP/DAPI) with composite false-color overlays, instant live threshold sliders (< 1 ms re-gating), 32-bin intensity histograms, co-expression matrices, and Fluorescence-only mode (`engine/cytocount/fluorescence.py` + `web/engine/fluorescence.js`).
- **Exact hemocytometer math & seeding calculator:**
  - Neubauer Improved (`0.1 mm`, `×10⁴`), Bürker (`0.1 mm`), and Fuchs-Rosenthal (`0.2 mm`, `×5×10³`); 1×1 mm single square (10×), 3×3 mm full grid (4×), or free calibrated FOV.
  - Top/left border inclusion, bottom/right exclusion, zero-count square preservation, Poisson CV & 95% CI, and plating/passaging volume calculator.

## Validation Summary

Full methodology, caveats, and paired commercial-counter protocol are documented in [`docs/VALIDATION.md`](docs/VALIDATION.md).

- **Real Countess 3 FL brightfield comparison (114 captures, 68,532 cells, HEK293T & N2a):**
  - Total count agreement across two orders of magnitude: **Pearson r = 0.995 (R² = 0.989)**, **Lin's ρc = 0.994**, Deming slope `0.981`, mean bias `-2.4%` (95% limits `-22.4%` to `+17.7%`).
  - Cell-level agreement vs Countess: **F1 = 87.1%** (88.4% precision, 86.3% recall) at default settings; **89.7%** on held-out dates at true optical scale (`1.148 px/µm`, sensitivity `0.1`). Countess is a reference method, not human ground truth.
- **Real Countess 3 FL fluorescence validation (62 held-out captures, 82 channel images, 41,730 cells):**
  - Per-cell positive/negative **F1 = 0.957** (CFP `0.960`, GFP `0.945`, RFP `0.960`, double-positive `0.920`), **% positive MAE = 3.5 percentage points**, **R² = 0.971**.
- **In-silico ISO 20391-2-style validation (80 synthetic slides, `engine/benchmarks/iso_validation.py`):**
  - Serial dilution linearity (30 slides): **R² = 0.9993**, OLS slope `0.996` (95% CI `0.985–1.007`), Proportionality Index `0.109`.
  - Trypan Blue viability mixing (25 slides): **R² = 0.9972**, slope `1.004`, MAE `1.26 pp`.
  - In-silico slides exclude pipetting and chamber-loading variance and do not prove ISO conformity.

## Benchmark Performance (Python Engine, 8 Synthetic Scenarios)

| Scenario | GT Cells | Precision | Recall | F1 | Viability Acc | Clump Recall | Scale Error |
|---|---:|---:|---:|---:|---:|---:|---:|
| Blank PBS control (+ dust fibers) | 0 | 100.0% (0 FP) | 100.0% | 100.0% | 100.0% | — | 0.8% |
| Standard 10× eyepiece (optimal) | 60 | 100.0% | 96.7% | 98.3% | 100.0% | 87.5% | 0.8% |
| Heavy clumped doublets | 70 | 98.5% | 92.9% | 95.6% | 100.0% | 92.9% | 0.7% |
| Tilted (+4.5°) uneven warm halogen | 52 | 100.0% | 92.3% | 96.0% | 100.0% | 100.0% | 0.3% |
| Low viability stress (~30% live) | 60 | 96.7% | 96.7% | 96.7% | 100.0% | 90.0% | 0.8% |
| High density (135 cells) | 135 | 97.0% | 95.6% | 96.3% | 100.0% | 100.0% | 0.3% |
| Dim noisy capture | 45 | 85.7% | 80.0% | 82.8% | 100.0% | 66.7% | 0.8% |
| Full 3×3 mm Neubauer grid (4×) | 110 | 100.0% | 87.3% | 93.2% | 100.0% | 91.7% | 0.0% |
| **Overall** | **532** | **96.8%** | **91.6%** | **94.1%** | **100.0%** | **89.8%** | **0.5%** |

The pure-JS browser WebWorker engine (`web/engine/cv-core.js`) matches `0 FP` on blank controls, `97.2% F1` and `100.0%` viability accuracy on standard 10× slides in `~970 ms` locally in the browser.

## Quick Start

### Run Static Web App Locally (Zero Dependencies)

```bash
make web
# Open http://127.0.0.1:8765 (or http://<your-lan-ip>:8765 on iPhone)
```

### Deploy Publicly ($0 Static Hosting)

- **Cloudflare Pages / Vercel:** Connect `https://github.com/jameshyojaelee/CytoCount`, set **Build command** to empty and **Publish / Output directory** to `web`. Point custom domain `cytocount.openscienceinfra.com` to it.
- **GitHub Pages:** Publish the `web/` directory directly.

### Tests & Benchmarks

```bash
make test-js       # Pure-JS browser engine smoke test (Node)
make test-python   # Python CV engine + FastAPI tests
make test-swift    # Native Swift CytoCountCore release verification
make benchmark     # Full 8-scenario benchmark + visual diagnostic plate
```

> Research use only. Not validated as an in-vitro medical diagnostic device.

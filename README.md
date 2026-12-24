<div align="center">

# CytoCount

**On-device brightfield and fluorescence cell counting.**

[**Launch Web App**](https://jameshyojaelee.github.io/CytoCount/) · [**OpenScienceInfra Hub**](https://app.openscienceinfra.com/studios/cytocount/) · [**Validation Report**](docs/VALIDATION.md)

</div>

<div align="center">

![CytoCount v2.7.0 Demo](docs/assets/cytocount-demo.webp)

</div>

## Capabilities

- **100% local PWA:** runs inside a browser Web Worker with zero cloud uploads, offline Service Worker caching, local `IndexedDB` history, and offline CSV, PNG, and PDF export.
- **Brightfield & Trypan Blue:** auto-deskew and chamber-specific ruling calibration across 8 chambers (Neubauer Improved, Bürker, Bürker-Türk, Fuchs-Rosenthal, Malassez, Makler, Kova, Countess 3), custom depth override, automatic partial/clipped-FOV sub-square counting, interactive 20× center 5×5 sub-grid, binary-heap watershed clump splitting, and monochrome grayscale detection.
- **Multi-channel fluorescence:** pure-JS 8-bit/16-bit LZW TIFF decoding, 1 to 3 channels (CFP/DAPI, GFP/FITC, RFP/mCherry), live sub-millisecond threshold histograms, outlier-resistant WT control gating, and reversible linear spillover compensation.
- **Bench workflow:** Auto-snap burst focus, translationally registered Z-Sweep focus fusion, hands-free voice readout, lamp color calibrator (synthetic-tested), auto-save with prefix indexing, replicate pooling with shift-invariant duplicate detection, plating/resuspension/10x Genomics Chromium (`3' v3.1` & `GEM-X v4`) calculators, and longitudinal doubling-time (`Td`) tracking.

## Validation & Performance (`v2.7.0`)

Countess 3 FL is a commercial comparator. A multi-chamber paired manual hemocytometer study has not yet been completed; `v2.7.0` adds an initial single-session `10×` phone-over-eyepiece bench check on an inCyto C-Chip Fuchs-Rosenthal chamber.

- **Real `10×` C-Chip eyepiece check (`v2.7.0`):** Evaluated on 11 blank captures (6 dev, 5 unseen held-out) and 4 HEK293FT Trypan Blue fields (2 dev, 2 unseen held-out). `4×` full-grid and defocused shots remain warn-gated.
- **Brightfield segmentation (`v2.6.0`):** Evaluated in Python only on 114 unruled, monochrome grayscale micrographs in `FREE_FOV`, pre-scaled to `1.1481 px/µm`. These data cannot test grid auto-calibration or Trypan Blue viability.
- **Fluorescence positivity (`v2.6.0`):** Evaluated separately on 62 captures with fluorescence channels. The [validation report](docs/VALIDATION.md) describes prior exploratory use of the brightfield holdout.
- **Synthetic benchmarks (`v2.6.0`):** Test regression under the simulated optical model and exclude pipetting and loading error.

| Benchmark | Dataset & Conditions | Result |
|---|---|---|
| **Real `10×` C-Chip eyepiece (`v2.7.0`)** | iPhone over eyepiece, inCyto C-Chip DHC-F01 Fuchs-Rosenthal (`0.2 mm`), 11 blanks (5 held-out) + 4 HEK293FT fields (2 held-out) | Held-out blanks: **0/5 FP** (Python CLI) / **0–2 FP** (Web app, **0** on full-res `8866–8867`); 4-field pooled HEK293FT: **1.33M/mL** (Web app, ~1.2 s) / **1.43M/mL** (**81%** viab, Python CLI) vs **1.37M/mL** (**80%** viab) manual on `8858` |
| **Countess 3 FL brightfield (`v2.6.0`)** | Python only, 114 unruled monochrome grayscale captures (68,532 cells), `FREE_FOV` pre-scaled to `1.1481 px/µm` | **R² = 0.996**, Lin's ρc = **0.998**, bias **+2.0%** (95% LoA `-8.7%` to `+12.7%`, MAPE `4.4%`), cell **F1 = 91.7%** (64 captures on 12 held-out dates: `R² = 0.999`, `F1 = 91.6%`) |
| **Countess 3 FL fluorescence (`v2.6.0`)** | 62 held-out captures, 82 channels (62 CFP, 12 RFP, 8 GFP; 41,730 cells) | Conditional on Countess centroids: **F1 = 95.7%** (Python) / **94.0%** (Web app, MAE `4.2 pp`); end-to-end CytoCount BF+FL Web app MAE `7.5 pp` |
| **ISO 20391-2-style in-silico (`v2.6.0`)** | 80 synthetic slides (dilution, viability, robustness; Python) | Dilution **R² = 0.9996**, slope **0.992** `[0.980, 1.002]`, viability **R² = 0.9998** (MAE **0.26 pp**), baseline **F1 = 99.7%**, all CV `< 10%` |
| **8-scenario synthetic suite (`v2.6.0`)** | Blank, 10×, clumps, tilt, low viability, dense, dim, 4× (Python) | **0 blank FP**, **100.0% precision**, **95.8% recall**, **97.8% F1**, **100.0% matched viability** (slide MAE **0.7 pp**), `0.5%` scale error |

### Real Phone-Over-Eyepiece Hemocytometer Check (`10×` C-Chip Fuchs-Rosenthal, `v2.7.0`)

![Real 10x iPhone-over-eyepiece C-Chip Fuchs-Rosenthal validation across 11 blanks and 4 HEK293FT fields](docs/assets/real_cchip_validation.png)

### Brightfield Agreement vs. Countess 3 FL (`1.1481 px/µm`)

![CytoCount vs Countess 3 FL brightfield regression and Bland-Altman plot](docs/assets/countess_regression_bland_altman.png)

### Multi-Channel Fluorescence Agreement vs. Countess 3 FL

![CytoCount vs Countess 3 FL fluorescence validation across CFP, GFP, RFP, and double-positive cells](docs/assets/fluorescence_validation.png)

### In-Silico Dilution, Viability & Robustness (ISO 20391-2 Style)

![Four-panel ISO 20391-2-style in-silico validation figure](docs/assets/iso20391_validation.png)

Full statistical tables, Bland-Altman assumption checks, caveats, and paired commercial-counter SOP are in [docs/VALIDATION.md](docs/VALIDATION.md).

## Run Locally

```bash
make web      # Static PWA at http://127.0.0.1:8765 (no build step)
make test     # Run Python (180 tests), Swift (176 self-tests + 37 unit tests), and JS (78 unit tests)
```

> Research use only. Not validated as an in-vitro medical diagnostic device.

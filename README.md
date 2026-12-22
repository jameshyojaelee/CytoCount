<div align="center">

# CytoCount

**On-device brightfield and fluorescence cell counting.**

[**Launch Web App**](https://jameshyojaelee.github.io/CytoCount/) · [**1080p Commercial (MP4 + Audio)**](docs/assets/cytocount-commercial.mp4) · [**Validation Report**](docs/VALIDATION.md)

<br />

![CytoCount commercial preview](docs/assets/cytocount-demo.webp)

</div>

## Capabilities

- **100% local PWA:** runs inside a browser Web Worker with zero cloud uploads, offline Service Worker caching, local `IndexedDB` history, and offline CSV, PNG, and PDF export.
- **Brightfield & Trypan Blue:** auto-calibrated scale from grid lines, watershed clump splitting, 8 chambers (Neubauer Improved, Bürker, Bürker-Türk, Fuchs-Rosenthal, Malassez, Makler, Kova, Countess 3), custom depth override, and interactive 20× center 5×5 sub-grid.
- **Multi-channel fluorescence:** pure-JS 8-bit/16-bit LZW TIFF decoding, 1 to 3 channels (GFP/FITC, RFP/mCherry, CFP/DAPI), live sub-millisecond threshold histograms, and co-expression breakdown.
- **Bench workflow:** auto-save with prefix indexing, continuous camera capture, multi-photo replicate pooling with outlier flags, seeding calculator, and bulk History CSV export.

## Validation & Performance

| Benchmark | Dataset | Result |
|---|---|---|
| **Countess 3 FL brightfield** | 114 real captures (68,532 cells, HEK293T & N2a) | **R² = 0.989**, Lin's ρc = 0.994, bias -2.4% (held-out cell F1 **91.6%** Python / **92.1%** JS) |
| **Countess 3 FL fluorescence** | 62 held-out captures, 82 channels (41,730 cells) | **F1 = 95.7%** (CFP 96.0%, GFP 94.5%, RFP 96.0%, Double+ 92.0%), **R² = 0.976**, MAE 3.5 pp |
| **ISO 20391-2-style in-silico** | 80 synthetic slides (dilution, viability, robustness) | Dilution **R² = 0.9996**, viability **R² = 0.9982** (MAE 1.04 pp), baseline F1 **99.3%** |
| **8-scenario synthetic suite** | Blank, 10×, clumps, tilt, low viability, dense, dim, 4× | **0 blank FP**, **97.7% precision**, **94.5% F1**, **100% viability accuracy**, 0.5% scale error |

### Brightfield Agreement vs. Countess 3 FL

![CytoCount vs Countess 3 FL brightfield regression and Bland-Altman plot](docs/assets/countess_regression_bland_altman.png)

### Multi-Channel Fluorescence Agreement vs. Countess 3 FL

![CytoCount vs Countess 3 FL fluorescence validation across CFP, GFP, RFP, and double-positive cells](docs/assets/fluorescence_validation.png)

### In-Silico Dilution, Viability & Robustness (ISO 20391-2 Style)

![Four-panel ISO 20391-2-style in-silico validation figure](docs/assets/iso20391_validation.png)

Full statistical tables, caveats, and paired commercial-counter protocol are in [docs/VALIDATION.md](docs/VALIDATION.md).

## Run Locally

```bash
make web      # Static PWA at http://127.0.0.1:8765 (no build step)
make test     # Run Python (73 tests), Swift (46 checks), and JS engine checks
```

> Research use only. Not validated as an in-vitro medical diagnostic device.

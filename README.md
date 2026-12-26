<div align="center">

# CytoCount

Count cells and measure viability from hemocytometer photos, in your browser.

[**Launch Web App**](https://jameshyojaelee.github.io/CytoCount/) · [**OpenScienceInfra Hub**](https://app.openscienceinfra.com/studios/cytocount/) · [**Validation Report**](docs/VALIDATION.md)

![CytoCount v2.8.0 Demo](docs/assets/cytocount-demo.webp)

</div>

Images stay on your device. The app works offline, keeps your count history in the browser, and exports CSV, PNG and PDF.

## What it does

- Counts brightfield and Trypan Blue images with sample profiles for Cell Line, PBMC, Large / Primary, Small / Yeast (Beta) and Nuclei (total count). It straightens the photo, finds the grid, splits touching cells and flags overcrowded or out-of-focus fields.
- Supports Neubauer Improved, Bürker, Bürker-Türk, Fuchs-Rosenthal, Malassez, Makler, Kova and Countess 3 chambers, plus custom chamber depths and 2-tap manual scale calibration.
- Measures 1 to 3 fluorescence channels (CFP/DAPI, GFP/FITC, RFP/mCherry) from 8-bit or 16-bit TIFFs, with control gating and linear spillover compensation.
- Pools multi-square replicates directly into plating, resuspension and 10x Genomics Chromium (`3' v3.1` & `GEM-X v4`) loading calculators, with exact 95% confidence intervals and doubling-time tracking.

## Validation (`v2.8.0`)

No multi-chamber paired study against manual counts has been done yet. The Countess 3 FL is a commercial comparator, not ground truth. `v2.8.0` validates Python, JavaScript and Swift (`CytoCountCLI`) side by side against a shared 12-image contract, an external public Trypan Blue dataset, wave-optics simulations and real bench photos.

| Test | Data | Result |
|---|---|---|
| Phone over eyepiece, 10× (`v2.8.0`) | One session on a Fuchs-Rosenthal C-Chip (`0.2 mm`): 7 blanks, 4 HEK293FT fields and 1 defocused shot across Python, JS and Swift | Blanks: 7/7 zero FP (Swift), 6/7 (Python/JS). Four fields pooled: 1.46M to 1.50M/mL (79.3% to 82.8% viable) across all engines vs. 1.37M/mL (80%) manual on one field. Defocused shot warned on all engines |
| Tri-engine contract (`v2.8.0`) | 12 synthetic fixtures (`contract/images/manifest.json`), Python / JS / Swift | 12/12 exact agreement (100%) on QC status, range status and viability availability; 0.0% silent failures; JS vs. Swift micro-F1 = 96.8% |
| Public Kuijpers 2023 Trypan Blue (`v2.8.0`) | 142 external micrographs (60 hand-annotated, 52 HEK, 30 insect; CC BY-NC 4.0) | `hand_annotated_val` (14): F1 67.4% / 70.2% / 75.2%, viability MAE 6.2 / 8.5 / 5.7 pp (Python / JS / Swift); `insect_test` (30): count bias +3.3% (JS) / +0.9% (Swift). Sparse unruled Olympus frames with bokeh still overcount |
| Brightfield vs. Countess 3 FL (`v2.6.0`) | 114 images, 68,532 cells, Python only | R² = 0.996, bias +2.0% (95% limits -8.7% to +12.7%), per-cell F1 = 91.7% |
| Fluorescence vs. Countess 3 FL (`v2.6.0`) | 62 held-out images, 82 channels, 41,730 cells | F1 = 95.7% (Python) or 94.0% (web app) using Countess cell positions. With CytoCount's own detection, the web app's mean error is 7.5 percentage points |
| Simulated dilution and viability (`v2.8.0`) | 80 ISO 20391-2-style synthetic slides, Python | PASS (5/5): dilution R² = 0.99977 (slope 1.0077), viability R² = 0.99991 (MAE 0.15 pp), baseline F1 = 99.8% |
| Simulated problem slides (`v2.8.0`) | 8 synthetic scenarios, Python | PASS (8/8): 0 blank FP, 99.8% precision, 97.7% recall, 98.7% F1, 0.7 pp viability MAE |

The Countess brightfield images were grayscale, had no grid and were analyzed at a fixed scale, so they do not test grid calibration or Trypan Blue viability. Synthetic slides leave out pipetting and loading error. The app withholds volumes and warns when a grid is missing, focus fails or cells are too dense to resolve.

### Phone over eyepiece, 10× C-Chip

![Real 10x iPhone-over-eyepiece C-Chip Fuchs-Rosenthal validation across 11 blanks and 4 HEK293FT fields](docs/assets/real_cchip_validation.png)

### Brightfield vs. Countess 3 FL

![CytoCount vs Countess 3 FL brightfield regression and Bland-Altman plot](docs/assets/countess_regression_bland_altman.png)

### Fluorescence vs. Countess 3 FL

![CytoCount vs Countess 3 FL fluorescence validation across CFP, GFP, RFP, and double-positive cells](docs/assets/fluorescence_validation.png)

### Synthetic slides (ISO 20391-2 style)

![Four-panel ISO 20391-2-style in-silico validation figure](docs/assets/iso20391_validation.png)

The [validation report](docs/VALIDATION.md) has full statistics, weak spots, earlier use of the held-out brightfield images, and a protocol for paired tests.

## Run locally

```bash
make web      # http://127.0.0.1:8765, no build step
make setup    # Python environment for the tests (needs uv)
make test     # Python, Swift and JavaScript tests
```

[MIT license](LICENSE). Research use only. Not validated as an in-vitro medical diagnostic device.

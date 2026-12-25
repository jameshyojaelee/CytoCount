<div align="center">

# CytoCount

Count cells and measure viability from hemocytometer photos, in your browser.

[**Launch Web App**](https://jameshyojaelee.github.io/CytoCount/) · [**OpenScienceInfra Hub**](https://app.openscienceinfra.com/studios/cytocount/) · [**Validation Report**](docs/VALIDATION.md)

![CytoCount v2.7.0 Demo](docs/assets/cytocount-demo.webp)

</div>

Images stay on your device. The app works offline, keeps your count history in the browser, and exports CSV, PNG and PDF.

## What it does

- Counts brightfield and Trypan Blue images. It straightens the photo, finds the grid and splits touching cells.
- Supports Neubauer Improved, Bürker, Bürker-Türk, Fuchs-Rosenthal, Malassez, Makler, Kova and Countess 3 chambers. You can also enter a custom depth.
- Measures 1 to 3 fluorescence channels (CFP/DAPI, GFP/FITC, RFP/mCherry) from 8-bit or 16-bit TIFFs, with gating on a control and spillover compensation.
- Calculates plating, resuspension and 10x Genomics Chromium loading volumes, pools replicates, and tracks doubling time.

## Validation

No multi-chamber paired study against manual counts has been done yet. The Countess 3 FL is a commercial comparator, not ground truth.

| Test | Data | Result |
|---|---|---|
| Phone over eyepiece, 10× (`v2.7.0`) | One session on a Fuchs-Rosenthal C-Chip: 11 blanks (5 held out) and 4 HEK293FT fields (2 held out) | False positives per held-out blank: 0–2 (web app), 0 (Python). Four fields pooled: 1.33M/mL, 88% viable (web app); 1.43M/mL, 81% (Python). Manual count of one field: 1.37M/mL, 80% |
| Brightfield vs. Countess 3 FL (`v2.6.0`) | 114 images, 68,532 cells, Python only | R² = 0.996, bias +2.0% (95% limits −8.7% to +12.7%), per-cell F1 = 91.7% |
| Fluorescence vs. Countess 3 FL (`v2.6.0`) | 62 held-out images, 82 channels, 41,730 cells | F1 = 95.7% (Python) or 94.0% (web app) using Countess cell positions. With CytoCount's own detection, the web app's mean error is 7.5 percentage points |
| Simulated dilution and viability (`v2.6.0`) | 80 synthetic slides, Python | Dilution R² = 0.9996, viability R² = 0.9998 |
| Simulated problem slides (`v2.6.0`) | 8 synthetic scenarios, Python | 100.0% precision, 95.8% recall |

The Countess brightfield images were grayscale, had no grid and were analyzed at a fixed scale, so they do not test grid calibration or Trypan Blue viability. Synthetic slides leave out pipetting and loading error. The app warns about 4× full-grid and out-of-focus photos.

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

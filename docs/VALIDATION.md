# CytoCount validation (`v2.7.0` / `v2.6.0`)

**Status:** CytoCount `v2.7.0` adds an initial single-session `10×` phone-over-eyepiece bench check on an inCyto C-Chip DHC-F01 Fuchs-Rosenthal chamber (11 real blanks + 4 HEK293FT Trypan Blue fields, strict Dev vs unseen Held-Out split). Earlier `v2.6.0` benchmarks evaluated **114 real Thermo Fisher Countess 3 FL brightfield captures** (68,532 cells), **62 held-out multi-channel fluorescence captures** (82 channels, 41,730 cells), **80 synthetic slides** in an ISO 20391-2-style in-silico study, and an **8-scenario synthetic benchmark**. A multi-chamber paired wet-lab study against manual hemocytometer counting has not yet been completed, and Countess 3 FL is treated as a commercial reference comparator rather than human ground truth. This document makes no claim of ISO 20391-2 conformity or clinical equivalence to any instrument.

**Changes in `v2.7.0`** include bipolar and triple-line ruling suppression, QC warnings for ambiguous scale, ruling overlap and poor off-grid focus, and two-tap scale calibration for gloved use in the web app. The Countess and ISO synthetic results below were run on `v2.6.0`; the real `10×` C-Chip bench check below was run on `v2.7.0`.

## Headline results

- **Real `10×` C-Chip Fuchs-Rosenthal eyepiece check (`v2.7.0`, Web app & Python CLI):** On 5 unseen held-out `10×` blanks, false positives dropped from `123–877` (`v2.6.0`) to **`0/5` (Python CLI)** and **`0–2` (Web app; `0` on full-res `8866`/`8867`)**. Across 4 real `10×` HEK293FT fields (2 dev, 2 unseen held-out), pooled concentration is **`1.33M/mL` (Web app, ~1.2 s/photo)** and **`1.43M/mL` (Python CLI, `81%` mean viability)** vs **`1.37M/mL` (`80%` viability)** manual count on `8858`. `4×` full-grid and defocused shots remain warn-gated.

![Real 10x iPhone-over-eyepiece C-Chip Fuchs-Rosenthal validation](assets/real_cchip_validation.png)

- **Real Countess 3 FL brightfield (`v2.6.0`, 114 grayscale captures, Python only, unruled `FREE_FOV`, fixed `1.1481 px/µm`):** `r = 0.998`, `R² = 0.996`, Lin's `ρc = 0.998`, Bland-Altman bias `+2.0%` (parametric 95% LoA `-8.7%` to `+12.7%`; empirical 2.5 to 97.5% limits `-8.6%` to `+12.5%`), MAPE `4.4%`, per-cell `F1 = 91.7%` (`90.9%` precision, `92.7%` recall). On the 64 captures across 12 held-out dates: `r = 1.000`, `R² = 0.999`, `ρc = 0.999`, bias `+3.3%`, `F1 = 91.6%` (micro-F1 `92.6%`).
- **Real Countess 3 FL fluorescence (62 held-out captures, 82 channels: 62 CFP, 12 RFP, 8 GFP; 41,730 cells):** Conditional on Countess brightfield centroids and radii, Python achieves per-cell `F1 = 95.7%` (`R² = 0.976`, MAE `3.5 pp`), and JS achieves `F1 = 94.0%` (MAE `4.2 pp`, bias `+0.9 pp`). Running CytoCount's own brightfield detector end-to-end into JS fluorescence yields MAE `7.5 pp`.
- **In-silico dilution & viability (80 synthetic slides, Python):** Dilution `R² = 0.9996`, OLS slope `0.992 [0.980, 1.002]`, WLS `1/x` slope `0.994`, PI `0.104 [0.037, 0.225]`, viability `R² = 0.9998` (MAE `0.26 pp`, max error `1.28 pp`), baseline `F1 = 99.7%`, and algorithm CV `< 10%` at every density (all three project targets met).
- **Remaining weak spots:** Heavy defocus (`σ = 1.8 px`) drops synthetic recovery to `80%` (`F1 = 88.9%`), very small cells (`8 µm` at 4× `3×3` magnification) still miss live cells and trigger a low-pixel viability warning, and single-square counts at low density are dominated by Poisson sampling noise (`44.7%` at 5 cells/square).

## Run it

```bash
# 8-scenario synthetic benchmark
PYTHONPATH=engine .venv/bin/python engine/benchmarks/run_benchmark.py

# 80-slide ISO 20391-2-style synthetic study (about 26 s with 5 workers)
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py

# Compare real paired measurements (use --allow-example only for the template)
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py --paired-csv my_data.csv

# Real Countess 3 FL brightfield validation pipeline (requires local read-only Countess dataset)
for s in tune prototype attribute ablate runtime report; do
  PYTHONPATH=engine .venv/bin/python engine/benchmarks/countess_validation.py $s
done
```

Outputs go to `engine/benchmarks/results/` and `engine/benchmarks/countess_results/optical_scale/`, which git ignores (raw lab micrograph overlays are never committed).

## Part 1: Real Countess 3 FL brightfield concordance

Engine hash `a6f9ba2fa61b` (`v2.6.0`), evaluated at the true optical scale (`1.1481 px/µm`, `2592×1944`, `2.26 × 1.69 mm`, `0.3823 µL` at `0.1 mm` depth = `2,616 cells/mL` per count).

**Scope of the 114-capture comparison**

- The [Python benchmark](../engine/benchmarks/countess_validation.py) used unruled `FREE_FOV` images at a fixed `1.1481 px/µm`, with grid suppression and deskew both off. This tests segmentation at a supplied scale. It gives no estimate of hemocytometer calibration error.
- Brightfield captures were monochrome grayscale. They cannot test Trypan Blue viability. Part 2 evaluates fluorescence positivity separately.
- The brightfield statistics are Python-only. JS and Swift brightfield parity checks use synthetic slides and local bench fixtures. Those checks do not establish equivalent performance on the 114 captures.

**Important caveats:**
- Countess 3 FL is a reference comparator, not human ground truth.
- All design stages (`tune`, `prototype`, `attribute`, `ablate`) in `v2.6.0` use only the 50 `dev` captures. However, the 64 `held-out` dates are not strictly unseen because pre-`v2.6` exploratory runs inspected attribution and ablation on them. Fresh unseen captures are needed for an unbiased external test.
- The 114 captures span `45` HEK293T, `50` N2a, and `19` `unspecified` (folder name without cell line) captures.

### Agreement across configurations (primary optical scale `1.1481 px/µm`)

| Split & configuration | n | r | ρc | Bias | Parametric 95% LoA | Empirical 2.5-97.5% LoA | MAPE | Precision | Recall | F1 |
|---|---:|---:|---:|---:|---|---|---:|---:|---:|---:|
| **All captures, default settings** | 114 | 0.998 | 0.998 | +2.0% | -8.7 to +12.7% | -8.6 to +12.5% | 4.4% | 90.9% | 92.7% | **91.7%** |
| **Held-out dates, default settings** | 64 | 1.000 | 0.999 | +3.3% | -7.7 to +14.3% | -5.9 to +17.0% | 5.0% | 90.2% | 93.2% | **91.6%** |
| Held-out dates, tuned (`sens=0.55`, `min_d=10 µm`) | 64 | 0.999 | 0.999 | -3.0% | -14.4 to +8.4% | -13.1 to +7.6% | 4.8% | 94.4% | 91.7% | 92.9% |
| Held-out dates, prototype post-filter | 64 | 0.999 | 0.999 | +0.9% | -11.0 to +12.9% | -8.4 to +15.7% | 4.5% | 92.1% | 92.9% | 92.5% |

**Bland-Altman assumption checks (default, all 114 captures):** Shapiro-Wilk normality `p = 0.001` (prefer empirical limits `-8.6%` to `+12.5%`), Breusch-Pagan constant spread `p = 0.088`, proportional bias `-2.4 pp` per tenfold count (`95% CI -4.7 to +2.3`, `p = 0.028`). Median runtime on 11 captures spanning 32 to 3,264 cells is `1.05 s` (max `4.30 s` at `3,264` cells, where CytoCount detected `3,259`).

### Breakdown by cell line and density (default settings, all 114 captures)

| Group | n | r | ρc | Bias | 95% LoA | MAPE | F1 |
|---|---:|---:|---:|---:|---|---:|---:|
| HEK293T | 45 | 0.999 | 0.999 | +1.8% | -7.9 to +11.4% | 3.8% | 93.3% |
| N2a | 50 | 0.997 | 0.995 | +1.5% | -9.9 to +12.8% | 4.2% | 90.8% |
| Unspecified | 19 | 0.997 | 0.992 | +4.0% | -7.0 to +15.0% | 6.2% | 90.5% |
| Low density | 10 | 0.958 | 0.948 | +3.6% | -12.1 to +19.3% | 6.9% | 91.3% |
| Optimal density | 79 | 0.996 | 0.996 | +2.2% | -7.7 to +12.2% | 4.1% | 91.9% |
| High density | 25 | 0.992 | 0.991 | +0.7% | -9.9 to +11.2% | 4.0% | 91.1% |

## Part 2: Real Countess 3 FL fluorescence concordance

Evaluated on 62 held-out captures (82 channel images: `62 CFP`, `12 RFP`, `8 GFP`; `41,730` cells; `20` dual-channel captures with `15,432` cells).

- **Conditional on Countess centroids & radii:** Python achieves overall per-cell `F1 = 0.957` (`CFP 0.960`, `GFP 0.945`, `RFP 0.960`, `Double+ 0.920`), `% positive MAE = 3.5 pp`, `R² = 0.976` (identity-line `1 - SSE/SST`). JS (`v2.6.0`, with camera-noise interpolation scaling and `outer_radius_px` local background rings) achieves `F1 = 0.940`, `MAE = 4.2 pp`, bias `+0.9 pp`.
- **End-to-end CytoCount brightfield + fluorescence (JS `v2.6.0`):** `MAE = 7.5 pp` across the 82 held-out channel images (down from `9.9 pp` prior to `v2.6.0`).
- **Caveat:** Channels are CFP-heavy (`76%`), all red data came from the RFP cube (mCherry/TexasRed cubes are untested), and very dim channels can still be under-called.

## Part 3: In-silico ISO 20391-2-style validation (80 synthetic slides)

ISO 20391-2:2019 quantifies counting method performance via serial dilution proportionality [1, 2]. This suite applies that framework to 80 synthetic slides (`v2.6.0` Python engine). It differs from a real ISO 20391-2 study because there is no pipetting, mixing, staining, or chamber-loading error, and synthetic cells are matched to the detector's optical model.

| Study | Design | Slides |
|---|---|---:|
| A. Serial dilution | 5, 10, 25, 50, 100, 200 cells per 1×1 mm square × 5 replicates | 30 |
| B. Viability mixing | 0, 25, 50, 75, 100% live × 5 replicates, 60 cells per square | 25 |
| C. Robustness | 4 factors × 5 levels, one slide each, plus 5 baseline seeds | 25 |

### Study A: serial dilution (`v2.6.0`)

Because synthetic ground truth has zero measurement error, Study A reports OLS and `1/x`-weighted WLS (not Deming regression, which is reserved for paired commercial comparisons where both methods carry error).

| Statistic | Value | 95% CI |
|---|---:|---:|
| OLS R² | 0.99959 | 0.99945 to 0.99980 |
| OLS slope | 0.9917 | 0.9803 to 1.0020 |
| OLS intercept (cells/mL) | +4,096 | -4,763 to +13,578 |
| WLS (`1/x`) slope | 0.9937 | (weighted by `1/x`) |
| WLS (`1/x`) intercept (cells/mL) | +1,583 | |
| Proportional constant β | 0.9949 | |
| Proportionality index (PI) | 0.1042 | 0.0371 to 0.2251 |

| Cells per square | Nominal cells/mL | Bias | CV raw | Algorithm CV | Poisson floor | Expected total CV, one square |
|---:|---:|---:|---:|---:|---:|---:|
| 5 | 1×10⁵ | -4.00% | 9.32% | 9.32% | 44.7% | 45.7% |
| 10 | 2×10⁵ | +4.65% | 8.21% | 8.21% | 31.6% | 32.7% |
| 25 | 5×10⁵ | +0.05% | 2.48% | 3.69% | 20.0% | 20.3% |
| 50 | 1×10⁶ | +0.04% | 0.83% | 1.28% | 14.1% | 14.2% |
| 100 | 2×10⁶ | -0.96% | 2.14% | 2.10% | 10.0% | 10.2% |
| 200 | 4×10⁶ | -0.66% | 1.39% | 1.33% | 7.1% | 7.2% |

Algorithm CV intervals in `iso20391_results.json` use the McKay-Vangel interval (about 95% coverage at `n = 5` in simulation). Synthetic Panel C omits real-instrument CV bands to avoid apples-to-oranges visual comparisons against wet-lab pipetting/loading variance.

### Study B: viability (`v2.6.0`)

| Statistic | Value |
|---|---:|
| R² | 0.99980 |
| Slope | 1.0016 |
| Intercept | -0.07 pp |
| Mean absolute error | 0.26 percentage points |
| Largest error | 1.28 percentage points |
| Live/dead calls correct among matched cells | 1,478 of 1,478 |

### Study C: robustness (`v2.6.0`)

Each cell shows F1 / count recovery (measured / true) in %. Baseline F1 over 5 seeds is **99.7%** (`99.2%` to `100.0%`).

| Factor | Level 1 | Level 2 | Level 3 | Level 4 | Level 5 |
|---|---:|---:|---:|---:|---:|
| Blur σ, px (0.4, 0.75, 1.1, 1.45, 1.8) | 98.3 / 97 | 100.0 / 100 | 100.0 / 100 | 99.2 / 98 | **88.9 / 80** |
| Illumination gradient (0.05, 0.15, 0.25, 0.35, 0.45) | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 | 99.2 / 98 | 95.7 / 92 |
| Tilt, ° (0, 1.75, 3.5, 5.25, 7) | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 |
| Cells in doublets, % (0, 10, 20, 30, 40) | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 | 100.0 / 100 |

## Part 4: 8-scenario synthetic benchmark (`v2.6.0`)

| Scenario | GT | Pred | Prec | Rec | F1 | Matched Viab | Slide Viab Err | Scale Err |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `01_blank_control` | 0 | 0 | 100.0% | 100.0% | 100.0% | 100.0% | n/a | 0.7% |
| `02_standard_10x_optimal` | 60 | 59 | 100.0% | 98.3% | 99.2% | 100.0% | 1.4 pp | 0.7% |
| `03_clumped_doublets` | 70 | 68 | 100.0% | 97.1% | 98.6% | 100.0% | 0.7 pp | 0.5% |
| `04_tilted_uneven_eyepiece` | 52 | 52 | 100.0% | 100.0% | 100.0% | 100.0% | 0.0 pp | 0.3% |
| `05_low_viability_stress` | 59 | 58 | 100.0% | 98.3% | 99.1% | 100.0% | 0.5 pp | 0.7% |
| `06_high_density` | 135 | 130 | 100.0% | 96.3% | 98.1% | 100.0% | 0.8 pp | 0.2% |
| `07_dim_noisy_capture` | 45 | 38 | 100.0% | 84.4% | 91.6% | 100.0% | 0.8 pp | 0.6% |
| `08_full_3x3_grid_4x` | 110 | 106 | 100.0% | 96.4% | 98.1% | 100.0% | 0.8 pp | 0.0% |
| **Overall** | | **0 blank FP** | **100.0%** | **95.8%** | **97.8%** | **100.0%** | **0.7 pp MAE** | **0.5%** |

## Reference benchmarks (wet-lab context)

| Method | Figure | Source |
|---|---|---|
| Countess 3 | Count-to-count CV `< 10%` (specification); `< 5%` routine | Vendor brochure [5] |
| Countess 3 | Best accuracy and precision at `1×10⁵` to `1×10⁷` cells/mL | Vendor brochure [5] |
| Countess 3 FL | CV `< 2%` recounting one slide; `~11%` between separately prepared replicates | Vendor application note [6] |
| Bio-Rad TC20 | `5×10⁴` to `1×10⁷` cells/mL; `6` to `50 µm` cells | Reseller page [7] |
| Manual hemocytometer | `~20%` for density, `~5%` for viability | Peer-reviewed study [8] |

## Wet-lab paired SOP

To validate against a manual hemocytometer and commercial counter with your own wet-lab samples, use at least 20 independent samples (40 recommended) spanning `1×10⁵` to `4×10⁶` cells/mL across the viability range. Copy [`paired_comparison_template.csv`](../engine/benchmarks/paired_comparison_template.csv), replace all example rows (the script refuses template rows unless `--allow-example` is passed), and run:

```bash
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py --paired-csv my_data.csv --deming-delta 1.0
```

The paired report plots all three method pairs (`cytocount vs countess`, `cytocount vs manual`, `countess vs manual`) using Deming regression, `ddof=1` Lin's concordance correlation, exact Bland-Altman standard errors (`sqrt(1/n + 1.96^2 / (2*(n-1)))`), Shapiro-Wilk normality checks, and empirical 2.5 to 97.5% limits of agreement.

## References

1. ISO 20391-2:2019. *Biotechnology. Cell counting. Part 2: Experimental design and statistical analysis to quantify counting method performance.* [iso.org/standard/67892](https://www.iso.org/standard/67892.html)
2. Sarkar S, et al. Evaluating the quality of a cell counting measurement process via a dilution series experimental design. *Cytotherapy* 2017. [doi:10.1016/j.jcyt.2017.08.014](https://doi.org/10.1016/j.jcyt.2017.08.014)
3. Lin LI-K. A concordance correlation coefficient to evaluate reproducibility. *Biometrics* 1989. [doi:10.2307/2532051](https://doi.org/10.2307/2532051)
4. Bland JM, Altman DG. Statistical methods for assessing agreement between two methods of clinical measurement. *Lancet* 1986. [doi:10.1016/S0140-6736(86)90837-8](https://doi.org/10.1016/S0140-6736%2886%2990837-8)
5. Thermo Fisher Scientific. [Countess 3 brochure](https://assets.thermofisher.com/TFS-Assets/BID/brochures/cell-counter-that-thinks-like-cell-biologist-countess-3-brochure.pdf)
6. Thermo Fisher Scientific. [Improving cell counting accuracy](https://documents.thermofisher.com/TFS-Assets/BID/Application-Notes/improving-cell-counting-accuracy-app-note.pdf), Figure 9.
7. Marshall Scientific. [Bio-Rad TC20 product page](https://marshallscientific.com/products/biorad-tc20-automated-cell-counter)
8. Piccinini F, et al. Cell counting and viability assessment of 2D and 3D cell cultures: expected reliability of the Trypan Blue assay. *Biological Procedures Online* 2017. [doi:10.1186/s12575-017-0056-3](https://doi.org/10.1186/s12575-017-0056-3)

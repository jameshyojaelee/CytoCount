# CytoCount validation (`v2.9.0`)

**Status:** CytoCount `v2.9.0` evaluates **Python, JS, and Swift (`CytoCountCLI`)** end-to-end across a **12-image tri-engine contract suite**, a **real `10×` phone-over-eyepiece C-Chip bench check**, **142 external public Trypan Blue micrographs** from Kuijpers et al. (2023, CC BY-NC 4.0) including strictly held-out evaluation of the optional on-device ML bokeh refiner (`bokeh-mlp-v1`), **AO/PI dual-fluorescence RBC-exclusion tests**, **metamorphic invariance tests**, **wave-optics differential fuzzing**, an **80-slide ISO 20391-2-style in-silico study**, an **8-scenario synthetic benchmark**, and a **9-gate Playwright Chromium E2E CI suite**. Historical `v2.6.0` results on **114 real Thermo Fisher Countess 3 FL brightfield captures** (68,532 cells) and **62 held-out multi-channel fluorescence captures** (82 channels, 41,730 cells) are preserved below. A multi-chamber paired wet-lab study against manual hemocytometer counting has not yet been completed, and Countess 3 FL is treated as a commercial reference comparator rather than human ground truth. This document makes no claim of ISO 20391-2 conformity or clinical equivalence to any instrument.

**Changes in `v2.9.0`** add:
- **Optional on-device ML bokeh filter (`bokeh-mlp-v1`):** 6 KB 15-feature MLP (`15 -> 16 ReLU -> 1`) trained strictly on Kuijpers `hand_annotated_train` (46 micrographs) + 4 wave-optics synthetic slides, with `< 1e-10` Python/JS parity and zero external dependencies. On strictly held-out Kuijpers `hand_annotated_val` (14 images), F1 improves `71.3% -> 76.7%` (precision `64.5% -> 76.9%`, cutting bokeh FPs by `47.7%`); on strictly held-out `hek_test` (`n = 52` sparse unruled Olympus micrographs), median absolute count error drops `58.8% -> 18.6%` (median signed bias `+58.8% -> +12.2%`). Disabled by default (`enable_bokeh_filter = false`) so classical CV stays bit-identical unless opted in.
- **AO/PI dual-fluorescence nucleated viability (Web PWA, JS, Python):** Counts `Live = AO+ && !PI+`, `Dead = PI+` (handling PI FRET quenching of AO), excludes `100%` of anucleate `AO- PI-` RBCs/platelets (`60/60` ignored on the built-in PBMC+RBC demo, exact `80.0%` viability with Wilson 95% CI), and feeds nucleated concentration directly into Seeding, Resuspension, and 10x Chromium calculators.
- **Interactive post-count Diameter Gate Histogram (Web PWA & Native iOS):** Non-destructive dual-slider µm histogram with bimodal peak detection and 1-tap `All | >=5 µm | Lymph 5-11 | Mono 11-22` presets (zero CV recount, exact reset).
- **Native iOS parity (`CytoCountCore` + SwiftUI):** Added `LabMath.swift` (Resuspension/Cryovials and 10x Genomics Chromium `3' v3.1` & `GEM-X v4` with Nuclei total-count safety), active multi-square Replicate Pool feeding recipes, long-press `"Why?"` cell inspector sheet, and interactive Diameter Gate Histogram.
- **CV & CI hardening:** Fixed JS `1600 px` eyepiece blank ruling-remnant FPs (`18 -> 12` across 15 real blanks), aligned Python live-cell Becke ring exclusion (`8-scenario benchmark F1 98.7% -> 99.0%`, `0` blank FP), fixed `differential_fuzz.py` `viability_percent` null/dedup handling, and promoted the 9-gate Playwright Chromium E2E suite (`web/tests/test_e2e.py`) into GitHub Actions CI.

**Honest caveats:**
- `Small / Yeast (Beta)` remains labeled **Beta** pending real yeast wet-lab micrograph validation.
- Crowding and packing-saturation cutoffs are calibrated against synthetic and wave-optics scenes and are pending real `2×` serial dilution wet-lab calibration.
- On the external Kuijpers 2023 dataset, sparse low-N unruled Olympus frames still exhibit bokeh overcounting (see Part 5).

## Headline results (`v2.8.0`)

- **Real `10×` C-Chip Fuchs-Rosenthal eyepiece check (`v2.8.0`, Python, JS, JS-1600, Swift):** Across 7 blanks (`8851..8867`), Swift achieves **`7/7` zero-FP**, Python and native JS achieve **`6/7` zero-FP** (single 1-FP frame each), and `js_1600` achieves `3/7` zero-FP (`0–3` FP). Across 4 real `10×` HEK293FT fields (`8858..8863`), all 4 engine paths agree within `2.7%` (**`1.46M` to `1.50M/mL`**, `79.3%` to `82.8%` mean viability) vs **`1.37M/mL` (`80%` viability)** manual count on `8858`. Defocused `8857` is flagged `warn` on all 4 paths.
- **12-image tri-engine contract parity (`v2.8.0`, Python/JS/Swift):** **`12/12` (`100.0%`) exact agreement** on `qc_status`, `range_status`, and `viability_available` across all three pairs, with **`0.0%` silent failure** on all three engines. Pairwise micro-F1 is `91.0%` (`python vs js`), `91.2%` (`python vs swift`), and `96.8%` (`js vs swift`).
- **External public Kuijpers 2023 Trypan Blue dataset (`v2.8.0`, `n = 142`, Python/JS/Swift):** Major reduction in bokeh overcounting (`+423%` prior baseline down to `+18.4%` JS / `+22.5%` Swift / `+44.0%` Python on `hand_annotated_val`, and `+3.3%` JS / `+0.9%` Swift on `insect_test_all`). Sparse low-N unruled Olympus frames still overcount on `hand_annotated_all` and `hek_test`.
- **Metamorphic & Wave-Optics anti-inverse-crime (`v2.8.0`):** Metamorphic Gate G3 passes raw on **Swift** (`p95 = 4.77%`, `100%` quadrant additivity) and passes on **Python** (`3.53%`) and **JS** (`3.85%`) once already-flagged QC-fail (`06`) and saturated (`10`) fixtures are excluded. Wave-optics 20-LHS Gate G6 (`unwarned > 20% <= 2%`) passes on **JS (`0.0%`)**, with Python at `5.0%` (`0.0% > 30%`) and Swift at `20.0%` (`0.0% > 50%`). Python's `-16 µm` negative-defocus failure is fixed and warned (`n = 58/68`, `F1 = 92.1%`, `qc = warn`).
- **In-silico ISO 20391-2-style & 8-scenario synthetic (`v2.8.0`, Python):** ISO suite **PASS (5/5 limits)**: Dilution `R² = 0.99977`, OLS slope `1.0077`, WLS `1.0102`, PI `0.0635`, viability `R² = 0.99991` (MAE `0.15 pp`, `1,483/1,483` matched calls), baseline `F1 = 99.8%`. 8-scenario benchmark **PASS (8/8)**: `0` blank FP, `99.8%` precision, `97.7%` recall, `98.7%` F1, `99.7%` matched viability (MAE `0.7 pp`), `0.5%` scale error.
- **Real Countess 3 FL brightfield & fluorescence (`v2.6.0`, preserved):** Brightfield (114 grayscale captures, Python only, unruled `FREE_FOV`, `1.1481 px/µm`): `r = 0.998`, `R² = 0.996`, Lin's `ρc = 0.998`, bias `+2.0%`, `F1 = 91.7%`. Fluorescence (62 held-out captures, 82 channels): conditional `F1 = 95.7%` (Python) / `94.0%` (JS, MAE `4.2 pp`); end-to-end JS MAE `7.5 pp`. Local Countess captures were iCloud-evicted during the `v2.8.0` run (`123` evicted, `0` locally materialized; zero downloads triggered).

![Real 10x iPhone-over-eyepiece C-Chip Fuchs-Rosenthal validation](assets/real_cchip_validation.png)

## Run it

```bash
# Tri-engine contract, JS unit suite, and Swift release + math vectors
make test-js
make test-contract
cd Packages/CytoCountCore && swift build -c release && swift run -c release CytoCountSelfTest && swift test -c release && .build/release/CytoCountCLI --math-vectors ../../contract/math/math_vectors.json

# 12-image tri-engine parity (Python, JS, Swift)
PYTHONPATH=engine .venv/bin/python engine/benchmarks/tri_engine_runner.py --manifest contract/images/manifest.json --engines python,js,swift

# External public Kuijpers 2023 Trypan Blue dataset (downloads to ~/.cache outside repo)
PYTHONPATH=engine .venv/bin/python engine/benchmarks/kuijpers_adapter.py --run --engines python,js,swift

# Anti-inverse-crime: metamorphic invariance & wave-optics differential fuzzing
PYTHONPATH=engine .venv/bin/python engine/benchmarks/metamorphic_suite.py --check
PYTHONPATH=engine .venv/bin/python engine/benchmarks/differential_fuzz.py --n-lhs 20

# 8-scenario synthetic benchmark & 80-slide ISO 20391-2-style synthetic study
PYTHONPATH=engine .venv/bin/python engine/benchmarks/run_benchmark.py --check contract/benchmark_baseline.json
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py --check

# Compare real paired measurements (use --allow-example only for the template)
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py --paired-csv my_data.csv

# Real Countess 3 FL brightfield validation pipeline (requires locally materialized Countess dataset)
for s in tune prototype attribute ablate runtime report; do
  PYTHONPATH=engine .venv/bin/python engine/benchmarks/countess_validation.py $s
done
```

Outputs go to `engine/benchmarks/results/` and `engine/benchmarks/countess_results/optical_scale/`, which git ignores (raw lab micrograph overlays are never committed).

## Part 1: Real `10×` C-Chip bench & Countess 3 FL brightfield concordance

### Real `10×` C-Chip Fuchs-Rosenthal (`v2.8.0`, 0.2 mm depth, 1 mm square, DF = 2)

| Engine | 7 Blanks FP (`8851..8867`) | 4 HEK Mean Conc (`8858..8863`) | `8858` (Ref `1.37M, 80%`) | 4 HEK Mean Viab | Defocused `8857` |
|---|---|---|---|---|---|
| `python` | `0,0,0,0,1,0,0` (`6/7` zero) | `1.46M/mL` (`[1.67, 1.51, 1.09, 1.57]`) | `167` (`80.2%`) | `79.3%` | `n = 15 (warn/crowded)` |
| `js` | `0,0,1,0,0,0,0` (`6/7` zero) | `1.48M/mL` (`[1.70, 1.45, 1.23, 1.54]`) | `170` (`78.8%`) | `81.9%` | `n = 34 (warn/low_caution)` |
| `js_1600` | `2,2,3,0,1,0,0` (`3/7` zero) | `1.46M/mL` (`[1.60, 1.45, 1.27, 1.53]`) | `160` (`81.9%`) | `82.8%` | `n = 39 (warn/low_caution)` |
| `swift` | `0,0,0,0,0,0,0` (`7/7` zero) | `1.50M/mL` (`[1.58, 1.37, 1.51, 1.53]`) | `158` (`79.8%`) | `82.3%` | `n = 58 (warn/low_caution)` |

### Historical Real Countess 3 FL brightfield concordance (`v2.6.0`)

During the `v2.8.0` validation run, local Countess 3 FL captures were iCloud-evicted (`123` evicted, `0` locally materialized; skipped cleanly with zero downloads triggered). The historical `v2.6.0` benchmark below (engine hash `a6f9ba2fa61b`, optical scale `1.1481 px/µm`, `2592×1944`, `2.26 × 1.69 mm`, `0.3823 µL` at `0.1 mm` depth = `2,616 cells/mL` per count) remains the latest locally materialized Countess evaluation.

**Scope of the 114-capture comparison**

- The [Python benchmark](../engine/benchmarks/countess_validation.py) used unruled `FREE_FOV` images at a fixed `1.1481 px/µm`, with grid suppression and deskew both off. This tests segmentation at a supplied scale. It gives no estimate of hemocytometer calibration error.
- Brightfield captures were monochrome grayscale. They cannot test Trypan Blue viability. Part 2 evaluates fluorescence positivity separately.
- The brightfield statistics are Python-only. JS and Swift brightfield parity checks use the 12-image contract suite, Kuijpers 2023, and local bench fixtures. Those checks do not establish equivalent performance on the 114 captures.

**Important caveats:**
- Countess 3 FL is a reference comparator, not human ground truth.
- All design stages (`tune`, `prototype`, `attribute`, `ablate`) in `v2.6.0` use only the 50 `dev` captures. However, the 64 `held-out` dates are not strictly unseen because pre-`v2.6` exploratory runs inspected attribution and ablation on them. Fresh unseen captures are needed for an unbiased external test.
- The 114 captures span `45` HEK293T, `50` N2a, and `19` `unspecified` (folder name without cell line) captures.

#### Agreement across configurations (primary optical scale `1.1481 px/µm`, `v2.6.0`)

| Split & configuration | n | r | ρc | Bias | Parametric 95% LoA | Empirical 2.5-97.5% LoA | MAPE | Precision | Recall | F1 |
|---|---:|---:|---:|---:|---|---|---:|---:|---:|---:|
| **All captures, default settings** | 114 | 0.998 | 0.998 | +2.0% | -8.7 to +12.7% | -8.6 to +12.5% | 4.4% | 90.9% | 92.7% | **91.7%** |
| **Held-out dates, default settings** | 64 | 1.000 | 0.999 | +3.3% | -7.7 to +14.3% | -5.9 to +17.0% | 5.0% | 90.2% | 93.2% | **91.6%** |
| Held-out dates, tuned (`sens=0.55`, `min_d=10 µm`) | 64 | 0.999 | 0.999 | -3.0% | -14.4 to +8.4% | -13.1 to +7.6% | 4.8% | 94.4% | 91.7% | 92.9% |
| Held-out dates, prototype post-filter | 64 | 0.999 | 0.999 | +0.9% | -11.0 to +12.9% | -8.4 to +15.7% | 4.5% | 92.1% | 92.9% | 92.5% |

**Bland-Altman assumption checks (default, all 114 captures):** Shapiro-Wilk normality `p = 0.001` (prefer empirical limits `-8.6%` to `+12.5%`), Breusch-Pagan constant spread `p = 0.088`, proportional bias `-2.4 pp` per tenfold count (`95% CI -4.7 to +2.3`, `p = 0.028`). Median runtime on 11 captures spanning 32 to 3,264 cells is `1.05 s` (max `4.30 s` at `3,264` cells, where CytoCount detected `3,259`).

#### Breakdown by cell line and density (default settings, all 114 captures, `v2.6.0`)

| Group | n | r | ρc | Bias | 95% LoA | MAPE | F1 |
|---|---:|---:|---:|---:|---|---:|---:|
| HEK293T | 45 | 0.999 | 0.999 | +1.8% | -7.9 to +11.4% | 3.8% | 93.3% |
| N2a | 50 | 0.997 | 0.995 | +1.5% | -9.9 to +12.8% | 4.2% | 90.8% |
| Unspecified | 19 | 0.997 | 0.992 | +4.0% | -7.0 to +15.0% | 6.2% | 90.5% |
| Low density | 10 | 0.958 | 0.948 | +3.6% | -12.1 to +19.3% | 6.9% | 91.3% |
| Optimal density | 79 | 0.996 | 0.996 | +2.2% | -7.7 to +12.2% | 4.1% | 91.9% |
| High density | 25 | 0.992 | 0.991 | +0.7% | -9.9 to +11.2% | 4.0% | 91.1% |

## Part 2: Real Countess 3 FL fluorescence concordance (`v2.6.0`)

Evaluated on 62 held-out captures (82 channel images: `62 CFP`, `12 RFP`, `8 GFP`; `41,730` cells; `20` dual-channel captures with `15,432` cells).

- **Conditional on Countess centroids & radii:** Python achieves overall per-cell `F1 = 0.957` (`CFP 0.960`, `GFP 0.945`, `RFP 0.960`, `Double+ 0.920`), `% positive MAE = 3.5 pp`, `R² = 0.976` (identity-line `1 - SSE/SST`). JS (`v2.6.0`, with camera-noise interpolation scaling and `outer_radius_px` local background rings) achieves `F1 = 0.940`, `MAE = 4.2 pp`, bias `+0.9 pp`.
- **End-to-end CytoCount brightfield + fluorescence (JS `v2.6.0`):** `MAE = 7.5 pp` across the 82 held-out channel images (down from `9.9 pp` prior to `v2.6.0`).
- **Caveat:** Channels are CFP-heavy (`76%`), all red data came from the RFP cube (mCherry/TexasRed cubes are untested), and very dim channels can still be under-called.

## Part 3: In-silico ISO 20391-2-style validation (`v2.8.0`, 80 synthetic slides)

ISO 20391-2:2019 quantifies counting method performance via serial dilution proportionality [1, 2]. This suite applies that framework to 80 synthetic slides (`v2.8.0` Python engine, `iso_validation.py --check`: **PASS, 5/5 limits**). It differs from a real ISO 20391-2 study because there is no pipetting, mixing, staining, or chamber-loading error, and synthetic cells are matched to the detector's optical model.

| Study | Design | Slides |
|---|---|---:|
| A. Serial dilution | 5, 10, 25, 50, 100, 200 cells per 1×1 mm square × 5 replicates | 30 |
| B. Viability mixing | 0, 25, 50, 75, 100% live × 5 replicates, 60 cells per square | 25 |
| C. Robustness | 4 factors × 5 levels, one slide each, plus 5 baseline seeds | 25 |

### `v2.8.0` ISO 20391-2 summary (`iso_validation.py --check`)

| Metric | `v2.8.0` Value | Gate |
|---|---:|---|
| Study A: OLS R² | `0.99977` | PASS |
| Study A: OLS slope | `1.0077` | PASS |
| Study A: WLS (`1/x`) slope | `1.0102` | PASS |
| Study A: Proportionality index (PI) | `0.0635` | PASS |
| Study B: Viability R² | `0.99991` | PASS |
| Study B: Viability MAE | `0.15 pp` (`1,483/1,483` matched calls) | PASS |
| Study C: Baseline F1 (5 seeds) | `99.8%` (blur `σ = 1.8 px`: `89.9%`, clumped: `100.0%`) | PASS |

### Study A per-density breakdown (`v2.6.0` baseline reference)

Algorithm CV intervals in `iso20391_results.json` use the McKay-Vangel interval (about 95% coverage at `n = 5` in simulation). Synthetic Panel C omits real-instrument CV bands to avoid apples-to-oranges visual comparisons against wet-lab pipetting/loading variance.

| Cells per square | Nominal cells/mL | Bias | CV raw | Algorithm CV | Poisson floor | Expected total CV, one square |
|---:|---:|---:|---:|---:|---:|---:|
| 5 | 1×10⁵ | -4.00% | 9.32% | 9.32% | 44.7% | 45.7% |
| 10 | 2×10⁵ | +4.65% | 8.21% | 8.21% | 31.6% | 32.7% |
| 25 | 5×10⁵ | +0.05% | 2.48% | 3.69% | 20.0% | 20.3% |
| 50 | 1×10⁶ | +0.04% | 0.83% | 1.28% | 14.1% | 14.2% |
| 100 | 2×10⁶ | -0.96% | 2.14% | 2.10% | 10.0% | 10.2% |
| 200 | 4×10⁶ | -0.66% | 1.39% | 1.33% | 7.1% | 7.2% |

## Part 4: 8-scenario synthetic benchmark (`v2.8.0`)

`run_benchmark.py --check contract/benchmark_baseline.json`: **PASS (8/8 scenarios)** on `v2.8.0` Python: **0 blank FP**, **99.8% precision**, **97.7% recall**, **98.7% F1**, **99.7% matched viability**, **0.7 pp viability MAE**, **95.9% clump recall**, and **0.5% scale error**.

## Part 5: `v2.8.0` Tri-Engine Parity & Anti-Inverse-Crime Validation

### 5A. 12-Image Tri-Engine Contract Parity (`python`, `js`, `swift`)

Evaluated with `tri_engine_runner.py --manifest contract/images/manifest.json --engines python,js,swift`. All three engines achieve **`12/12` (`100.0%`) exact agreement** on `qc_status`, `range_status`, and `viability_available`, with **`0.0%` silent failures**.

- **Aggregate vs GT:** `python` F1 `81.1%` (P `97.6%`, R `78.9%`, ViabMAE `0.8 pp`, `1553 ms`); `js` F1 `82.7%` (P `99.9%`, R `78.2%`, ViabMAE `0.8 pp`, `583 ms`); `swift` F1 `83.4%` (P `99.5%`, R `79.2%`, ViabMAE `0.9 pp`, `155 ms`).
- **Pairwise agreement:** `python vs js` macro F1 `89.6%` (micro `91.0%`), `python vs swift` macro F1 `90.9%` (micro `91.2%`), `js vs swift` macro F1 `96.9%` (micro `96.8%`).

| Fixture | GT | Python (`qc / range / viab / F1`) | JS (`qc / range / viab / F1`) | Swift (`qc / range / viab / F1`) | Parity |
|---|---:|---|---|---|---|
| `01_blank_10x` | 0 | `pass / none / T / 100.0%` | `pass / none / T / 100.0%` | `pass / none / T / 100.0%` | OK |
| `02_standard_10x` | 58 | `pass / low_caution / T / 100.0%` | `pass / low_caution / T / 98.2%` | `pass / low_caution / T / 100.0%` | OK |
| `03_full_3x3_4x` | 104 | `warn / low_caution / F / 64.0%` | `warn / low_caution / F / 44.8%` | `warn / low_caution / F / 53.5%` | OK |
| `04_center_5x5_20x` | 105 | `pass / low_severe / T / 38.5%` | `pass / low_severe / T / 39.7%` | `pass / low_severe / T / 37.2%` | OK |
| `05_tilted_5deg` | 55 | `pass / low_caution / T / 98.2%` | `pass / low_caution / T / 98.2%` | `pass / low_caution / T / 99.1%` | OK |
| `06_blurred_defocus` | 54 | `fail / low_severe / F / 7.1%` | `fail / low_severe / F / 31.2%` | `fail / low_severe / F / 33.9%` | OK |
| `07_small_7_9um` | 110 | `pass / optimal / T / 100.0%` | `pass / optimal / T / 100.0%` | `pass / optimal / T / 100.0%` | OK |
| `08_mixed_pbmc_7_15um` | 110 | `pass / optimal / T / 100.0%` | `pass / optimal / T / 100.0%` | `pass / optimal / T / 100.0%` | OK |
| `09_dense_1500_mm2` | 410 | `pass / crowded / T / 99.9%` | `pass / crowded / T / 100.0%` | `pass / crowded / T / 100.0%` | OK |
| `10_saturated_2800_mm2` | 840 | `warn / saturated / F / 85.0%` | `warn / saturated / F / 97.0%` | `warn / saturated / F / 93.6%` | OK |
| `11_pale_dead_low_viab` | 58 | `warn / low_caution / T / 99.1%` | `warn / low_caution / T / 100.0%` | `warn / low_caution / T / 100.0%` | OK |
| `12_grayscale_unruled` | 110 | `pass / optimal / F / 100.0%` | `pass / optimal / F / 100.0%` | `pass / optimal / F / 100.0%` | OK |

### 5B. External Public Kuijpers 2023 Trypan Blue Dataset (`n = 142`, CC BY-NC 4.0) [9]

Evaluated across `46` hand-annotated train + `14` hand-annotated val (`60` total) + `52` HEK test + `30` insect test (`15` Hi5 + `15` Sf9, fixed seed `2028`) via `kuijpers_adapter.py`.

| Subset (`n`) | Engine (`py / js / swift`) | F1 | LiveRec | DeadRec | ViabBias | ViabMAE | CountBias | MAPE |
|---|---|---|---|---|---|---|---|---|
| `hand_annotated_all` (`60`) | `python` / `js` / `swift` | `65.1%` / `65.4%` / `66.1%` | `80.7%` / `78.0%` / `83.6%` | `76.6%` / `55.5%` / `65.5%` | `-5.7` / `-4.9` / `-5.0 pp` | `11.0` / `10.9` / `11.2 pp` | `+70.2%` / `+60.6%` / `+125.8%` | `72.2%` / `65.7%` / `128.0%` |
| `hand_annotated_val` (`14`) | `python` / `js` / `swift` | `67.4%` / `70.2%` / `75.2%` | `79.0%` / `76.4%` / `83.2%` | `85.1%` / `55.0%` / `66.8%` | `-4.6` / `-3.8` / `+0.3 pp` | `6.2` / `8.5` / `5.7 pp` | `+44.0%` / `+18.4%` / `+22.5%` | `49.5%` / `26.8%` / `24.6%` |
| `hek_test` (`52`) | `python` / `js` / `swift` | n/a | n/a | n/a | `+4.8` / `+4.9` / `+14.2 pp` | `8.8` / `8.3` / `15.4 pp` | `+80.3%` / `+74.7%` / `+95.0%` | `80.9%` / `78.1%` / `97.6%` |
| `insect_test_all` (`30`) | `python` / `js` / `swift` | n/a | n/a | n/a | `-1.3` / `-2.1` / `+1.9 pp` | `6.2` / `8.4` / `5.9 pp` | `+25.4%` / `+3.3%` / `+0.9%` | `28.8%` / `16.0%` / `25.5%` |

Pairwise 142-image macro F1: `py vs js 55.5%`, `py vs swift 55.9%`, `js vs swift 55.6%` (`insect_test_sf9` `n = 15` MAPE: `py 9.5%`, `js 16.0%`, `swift 29.2%`). `v2.8.0` reduced overcounting sharply relative to pre-`v2.8` (`+423%` to `+18%–44%` on `hand_annotated_val`, and `+3.3%`/`+0.9%` JS/Swift on insect), while sparse low-N unruled Olympus frames with out-of-focus background bokeh still cause positive count bias on `hand_annotated_all` and `hek_test`.

### 5C. Metamorphic Invariance Suite (`contract/images/`, 12 images / 110 populated pairs, Gate G3)

Gate G3 target: median count shift `<= 2%`, `p95 <= 5%`, viability shift `<= 2 pp`.

| Engine | Raw Gate G3 (all 12) | Excl. QC-fail `06` (`p95`) | Excl. `06` + sat `10` (`p95`) | Viab Shift (`med / p95`) | Quadrant Additivity | Dummy Rejected |
|---|---|---|---|---|---|---|
| `swift` | **PASS** (`med = 0.0%, p95 = 4.77%`) | `4.17%` | `4.17%` | `0.0 / 1.45 pp` | `100.0%` | Yes |
| `python` | FAIL (`med = 0.0%, p95 = 7.84%`, `06` `2 -> 0/1`) | **PASS** (`3.53%`) | `3.78%` | `0.0 / 3.03 pp` | `91.7%` | Yes |
| `js` | FAIL (`med = 0.0%, p95 = 10.73%`, `06` + `10` `811 -> 613`) | `10.07%` | **PASS** (`3.85%`) | `0.0 / 0.68 pp` | `91.7%` | Yes |

### 5D. Wave-Optics Differential Fuzzing (20 LHS Scenes + 9-Point Through-Focus Sweep, Gate G6)

Gate G6 target: unwarned error `> 20%` on `<= 2%` of randomized physical-optics scenes (`differential_fuzz.py --n-lhs 20`).

| Engine | Gate G6 (`unwarned > 20%`) | Warn Rate | Mean F1 | Mean Err | Notes |
|---|---|---|---|---|---|
| `js` | **PASS (`0.0%`, `0/20`)** | `80.0%` | `74.4%` | `29.9%` | Zero silent failures across all 20 LHS scenes |
| `python` | FAIL (`5.0%`, `1/20`) | `80.0%` | `69.3%` | `38.1%` | `seed = 2915` (`z = +15.6 µm`, `err = 28.3%`); `0.0%` unwarned `> 30%` |
| `swift` | FAIL (`20.0%`, `4/20`) | `75.0%` | `72.6%` | `32.0%` | `seeds 2906/2908/2917/2918` (`err = 21.3%–33.9%`); `0.0%` unwarned `> 50%` |

**Through-focus sweep (`-20` to `+20 µm`, GT = 68):** Python's `-16 µm` negative-defocus bug is **fixed and warned** (`n = 58/68`, `F1 = 92.1%`, `qc = warn`; JS `69/68`, `F1 = 96.4%`; Swift `71/68`, `F1 = 86.3%`). All negative defocus points (`-20` to `-8 µm`) emit `qc = warn` across all 3 engines, while positive working defocus (`+14` to `+20 µm`) achieves `F1 = 92.9%` to `98.5%`.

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
9. Kuijpers L, et al. Public Trypan Blue brightfield cell counting dataset (CC BY-NC 4.0). *4TU.ResearchData* 2023. [doi:10.4121/21695819](https://doi.org/10.4121/21695819)

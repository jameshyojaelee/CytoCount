# CytoCount validation

**Status:** the image-analysis step has been tested on 80 synthetic slides. No wet-lab comparison against a Countess 3 or a manual count has been done yet, so this document makes no claim of ISO conformity or of equivalence to any instrument.

On synthetic slides, CytoCount counts are proportional to the true concentration from 1×10⁵ to 4×10⁶ cells/mL (R² = 0.9993, slope 0.996). Viability is within 1.3 percentage points on average. Two weak spots stand out:

- **Sparse squares.** At 5 cells per square, one missed or extra cell is a 20% error, and algorithm CV is 20%.
- **Heavy defocus.** At a blur of σ = 1.8 px, 28% of cells are missed.

## Run it

```bash
# 80-slide synthetic study (about 25 s with 5 workers)
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py

# Compare real paired measurements
PYTHONPATH=engine .venv/bin/python engine/benchmarks/iso_validation.py --paired-csv my_data.csv
```

Outputs go to `engine/benchmarks/results/`, which git ignores:

| File | Content |
|---|---|
| `iso20391_validation.png` | Four-panel figure |
| `iso20391_results.json` | All statistics, every slide, engine hash and git commit |
| `<csv name>_report.png`, `<csv name>_report.json` | Paired comparison |

The run exits with an error if `engine/cytocount` changes while it is running. Rerun it after any engine change, because the numbers below apply only to the engine version named in [Measured results](#measured-results).

## Protocol

ISO 20391-2:2019 covers experimental design and statistical analysis for quantifying the performance of a counting method. It uses a dilution series. If no reference material exists, a good method should still give counts proportional to the dilution fraction, so departure from proportionality reveals systematic error [1, 2].

This suite applies that idea to synthetic slides. It differs from a real ISO 20391-2 study in three ways:

- The dilution series is simulated, so there is no pipetting, mixing, staining or chamber-loading error.
- The true cell count of each image is known, so bias can be measured directly.
- The proportionality index follows the published NIST formulation [2]. The free preview of the standard omits the clause 6.6 equations, so check them against the full text before citing conformity.

| Study | Design | Slides |
|---|---|---:|
| A. Serial dilution | 5, 10, 25, 50, 100, 200 cells per 1×1 mm square × 5 replicates | 30 |
| B. Viability mixing | 0, 25, 50, 75, 100% live × 5 replicates, 60 cells per square | 25 |
| C. Robustness | 4 factors × 5 levels, one slide each, plus 5 baseline seeds | 25 |

Studies A and B randomise cell positions, illumination gradient (0.05 to 0.30) and eyepiece vignette (on or off). Study C changes one factor at a time and holds the seed fixed.

**Ground truth is what is visible.** The eyepiece vignette can hide corner cells, so each slide is scored against the cells left in the image, not the number requested. Concentration is cells per square × 10⁴ × 2, where 2 is the 1:1 stain dilution.

## Statistics

Here *x* is the reference (or true) value and *y* the CytoCount value. Confidence intervals are 95% percentile bootstrap intervals from 2,000 resamples unless stated.

**Proportionality index (PI).** For level means x̄ᵢ and ȳᵢ, fit a line through the origin with weights 1/x:

```
β  = Σ ȳᵢ / Σ x̄ᵢ
PI = Σ |ȳᵢ − β·x̄ᵢ| / (β·x̄ᵢ)
```

This is the sum of scaled absolute smoothed residuals in Sarkar et al. [2], with level means as the smoothed values. Zero is perfect proportionality. PI grows with the number of levels and has no universal pass mark, so compare it only between runs of the same design. Error that scales with concentration does not change PI, so read it together with β.

**Deming regression** allows error in both methods. With sample variances s²ₓ and s²ᵧ, covariance sₓᵧ, and error-variance ratio δ = var(error in y) / var(error in x):

```
slope     = [ s²ᵧ − δs²ₓ + √( (s²ᵧ − δs²ₓ)² + 4δs²ₓᵧ ) ] / (2sₓᵧ)
intercept = ȳ − slope·x̄
```

The tool uses δ = 1. That is unweighted, so high concentrations dominate the fit.

**Lin's concordance correlation** measures closeness to the line y = x, and penalises both scatter and bias [3]:

```
ρc = 2sₓᵧ / ( s²ₓ + s²ᵧ + (x̄ − ȳ)² )
```

**Bland-Altman** [4]. With dᵢ = yᵢ − xᵢ, bias is the mean of d and the 95% limits of agreement are bias ± 1.96·SD(d). For concentration, differences are also given as a percentage of the pair mean, because the data span more than a decade.

**Two kinds of CV.** Algorithm CV is the CV of measured/true across replicates and contains image-analysis error only. A real single-square count also has Poisson sampling error, so the expected total is:

```
CV_total = √( CV_algorithm² + 1/N )      N = cells counted
```

## Reference benchmarks

| Method | Figure | Source |
|---|---|---|
| Countess 3 | Count-to-count CV < 10% (specification); < 5% "routine" | Vendor brochure [5] |
| Countess 3 | Best accuracy and precision at 1×10⁵ to 1×10⁷ cells/mL | Vendor brochure [5] |
| Countess 3 FL | CV < 2% recounting one slide; ~11% between separately prepared replicates | Vendor application note [6] |
| Bio-Rad TC20 | 5×10⁴ to 1×10⁷ cells/mL; 6 to 50 µm cells | Reseller page [7] |
| Bio-Rad TC20 | CV | **Not found** |
| Manual hemocytometer | ~20% for density, ~5% for viability | Peer-reviewed study [8] |

These figures are not directly comparable with the synthetic CVs below, because real samples include preparation and loading variance.

**Unverified targets.** The project also uses R² ≥ 0.99 for linearity, R² ≥ 0.98 for viability and 10 to 20% for manual CV. The two R² values were described as Countess 3 specifications, but they were not found in the vendor documents checked. Treat them as project targets, not published specifications. A 1×10⁵ to 4×10⁶ cells/mL "optimal range" appeared only in a search summary of the Countess 3 FL product page and could not be confirmed on the page itself.

## Measured results

Engine: commit `203726d`, source SHA-256 `4b707acc…`, run on 2026-12-22.

### Study A: serial dilution

| Statistic | Value | 95% CI |
|---|---:|---:|
| OLS R² | 0.9993 | 0.9988 to 0.9997 |
| OLS slope | 0.996 | 0.985 to 1.007 |
| OLS intercept (cells/mL) | +9,853 | −3,228 to +24,115 |
| Deming slope | 0.996 | 0.986 to 1.008 |
| Deming intercept (cells/mL) | +9,394 | −3,607 to +23,659 |
| Proportional constant β | 1.004 | 0.995 to 1.013 |
| Proportionality index | 0.109 | 0.082 to 0.301 |

PI 0.109 over six levels is an average deviation of 1.8% per level. Its interval is lopsided because resampling adds noise, and noise tends to raise PI.

| Cells per square | Nominal cells/mL | Bias | CV of raw counts | Algorithm CV (95% CI) | Poisson floor | Expected total CV, one square |
|---:|---:|---:|---:|---:|---:|---:|
| 5 | 1×10⁵ | 0.0% | 20.0% | 20.0% (12.0 to 57.5) | 44.7% | 49.0% |
| 10 | 2×10⁵ | +4.0% | 5.3% | 5.3% (3.2 to 15.1) | 31.6% | 32.1% |
| 25 | 5×10⁵ | +2.5% | 4.0% | 5.4% (3.2 to 15.5) | 20.0% | 20.7% |
| 50 | 1×10⁶ | +3.2% | 5.0% | 5.3% (3.2 to 15.3) | 14.1% | 15.1% |
| 100 | 2×10⁶ | −1.2% | 2.3% | 1.4% (0.8 to 3.9) | 10.0% | 10.1% |
| 200 | 4×10⁶ | 0.0% | 1.9% | 1.4% (0.8 to 4.0) | 7.1% | 7.2% |

CV intervals assume normal errors and are wide because each level has five slides.

R² is dominated by the 100 and 200 cell levels, so it hides the poor precision at 5 cells. In practice, sampling error is larger than algorithm error at every level. **Count several squares.** Four squares at 50 cells each give a Poisson CV of 7.1% instead of 14.1%.

### Study B: viability

| Statistic | Value |
|---|---:|
| R² | 0.9972 |
| Slope | 1.004 |
| Mean absolute error | 1.26 percentage points |
| Largest error | 5.10 percentage points (50.0% true, 55.1% measured) |
| Live/dead calls correct among matched cells | 1,452 of 1,452 |

Every matched cell was classified correctly, so viability error here comes from missed cells and false detections. The synthetic live and dead cells are well separated in colour. Real samples include pale, partly stained and dying cells, so expect lower accuracy.

### Study C: robustness

Each cell shows F1 / count recovery (measured ÷ true), in %. One slide per point.

| Factor | Level 1 | Level 2 | Level 3 | Level 4 | Level 5 |
|---|---:|---:|---:|---:|---:|
| Blur σ, px (0.4, 0.75, 1.1, 1.45, 1.8) | 96.7 / 100 | 96.0 / 108 | 97.5 / 102 | 95.7 / 92 | **83.5 / 72** |
| Illumination gradient (0.05, 0.15, 0.25, 0.35, 0.45) | 97.6 / 105 | 97.6 / 105 | 97.6 / 105 | 96.7 / 103 | 93.3 / 100 |
| Tilt, ° (0, 1.75, 3.5, 5.25, 7) | 97.6 / 105 | 95.0 / 100 | 96.6 / 97 | 94.2 / 102 | 94.2 / 102 |
| Cells in doublets, % (0, 10, 20, 30, 40) | 99.2 / 102 | 97.6 / 105 | 97.5 / 102 | 97.6 / 105 | 95.9 / 105 |

Baseline F1 over five other slides was 98.7% (98.3 to 99.2). The sweeps all use one further slide, which scores about 97.6% near baseline settings, so most sweep points sit just below that range. Across all four seed sets, baseline F1 ranged from 95.7 to 100.0%.

Three effects appeared in the reported run and in all three [other seed sets](#seed-sensitivity):

- **Blur, severe at σ = 1.8.** F1 falls to 83 to 85% and only 72 to 77% of the true count is reported.
- **Blur, mild at σ = 1.45.** The count is already 3 to 8% low.
- **Strong illumination gradient.** F1 is 2 to 6 points lower at 0.45 than at 0.05.

Tilt up to 7° and doublets up to 40% showed no consistent loss. Counts on single slides in those two sweeps still ranged from 3% low to 12% high.

### Seed sensitivity

Three more complete runs with new random slides (`--seed-offset 1000000`, `2000000`, `3000000`):

| Statistic | Reported run | Range over 3 other runs |
|---|---:|---:|
| Study A R² | 0.9993 | 0.9987 to 0.9996 |
| Study A slope | 0.996 | 0.987 to 1.007 |
| PI | 0.109 | 0.116 to 0.169 |
| Bias at 5 cells per square | 0.0% | −8.0 to +8.0% |
| Algorithm CV at 5 cells per square | 20.0% | 8.6 to 11.9% |
| Algorithm CV at 10 to 200 cells per square | 1.4 to 5.4% | 0.9 to 8.5% |
| Study B R² | 0.9972 | 0.9985 to 0.9994 |
| Study B mean absolute error | 1.26 pp | 0.49 to 1.16 pp |
| Study C F1 at blur σ = 1.8 | 83.5% | 83.0 to 84.6% |

### Limits

- The slides come from this project's own generator, so the engine may be better matched to them than to real micrographs.
- Generated cells never touch the outer border of the square, so the top/left inclusion rule is not tested.
- Cell clumps are doublets only. Larger aggregates are not tested.
- Only the Python engine and single-square mode are covered, not the Swift or browser engines.

## Wet-lab paired SOP

This procedure is a proposed design and has not been piloted. Follow your reagent and instrument manuals where they differ.

**Samples.** Use at least 20 independent samples, and 40 if you can. The 95% interval around each limit of agreement is about ±0.8 SD at n = 20 and ±0.55 SD at n = 40. Spread them over 1×10⁵ to 4×10⁶ cells/mL and across the viability range, for example by mixing live and killed cells. Dilutions of one stock are not independent samples.

1. Mix the suspension by gentle inversion or pipetting. Break up visible clumps.
2. **Split 1:1.** In a new tube, mix 50 µL of cells with 50 µL of 0.4% Trypan Blue.
3. Wait for the staining time in the reagent manual, and use the same time for every sample.
4. Mix again. From this one tube, load 10 µL into a Countess slide chamber and 10 µL into each side of a Neubauer chamber. Randomise the loading order.
5. Let the cells settle, then read all methods within a few minutes, because Trypan Blue becomes toxic to live cells.
6. **CytoCount:** photograph at least four 1×1 mm corner squares in sharp focus. Set the dilution factor to 2. Average the concentrations, and calculate viability from the pooled live and dead counts.
7. **Manual:** a second person counts the same squares without seeing the other results, using the top/left inclusion rule. Combine the squares in the same way.
8. **Countess 3:** record the displayed concentration.
9. Repeat from step 2 with a second stained tube, and average the two results for each method.

**Record all concentrations as the original, undiluted sample.** The Countess 3 already corrects for the 1:1 stain [5], so do not multiply its result by 2 again. A manual count needs the correction: mean cells per square × 10⁴ × 2.

CytoCount and the manual count share a chamber, so their agreement excludes loading error. The Countess comparison includes it, so expect wider limits there.

### Data file

Copy [`paired_comparison_template.csv`](../engine/benchmarks/paired_comparison_template.csv) and delete the `EXAMPLE_` rows. They are made up, and the tool stamps any report containing them as illustrative.

| Column | Content |
|---|---|
| `sample_id` | Unique per row; average technical replicates first |
| `cell_line` | Free text |
| `cytocount_conc`, `countess_conc`, `manual_conc` | Cells/mL in the original sample |
| `cytocount_viab`, `countess_viab`, `manual_viab` | Percent, 0 to 100 |

Leave missing values blank. Each comparison uses the samples where both methods have a value, and needs at least three.

### Reading the report

Decide the acceptable bias and limits of agreement **before** collecting data. Then check, in this order:

1. **Bias and limits of agreement.** Would a difference of that size change what you do with the cells?
2. **Deming slope and intercept.** Intervals that include 1 and 0 show no detectable proportional or constant bias. With few samples, that is weak evidence of agreement.
3. **ρc.** Use it as a summary only. It rises when samples cover a wider range, even if agreement is no better.

## References

1. ISO 20391-2:2019. *Biotechnology. Cell counting. Part 2: Experimental design and statistical analysis to quantify counting method performance.* [iso.org/standard/67892](https://www.iso.org/standard/67892.html). Only the [free preview](https://cdn.standards.iteh.ai/samples/67892/ae6aa769c33c404f8e1a25dc5ee2ee0d/ISO-20391-2-2019.pdf) was read.
2. Sarkar S, et al. Evaluating the quality of a cell counting measurement process via a dilution series experimental design. *Cytotherapy* 2017. [doi:10.1016/j.jcyt.2017.08.014](https://doi.org/10.1016/j.jcyt.2017.08.014)
3. Lin LI-K. A concordance correlation coefficient to evaluate reproducibility. *Biometrics* 1989. [doi:10.2307/2532051](https://doi.org/10.2307/2532051)
4. Bland JM, Altman DG. Statistical methods for assessing agreement between two methods of clinical measurement. *Lancet* 1986. [doi:10.1016/S0140-6736(86)90837-8](https://doi.org/10.1016/S0140-6736%2886%2990837-8)
5. Thermo Fisher Scientific. [Countess 3 brochure](https://assets.thermofisher.com/TFS-Assets/BID/brochures/cell-counter-that-thinks-like-cell-biologist-countess-3-brochure.pdf), frequently asked questions.
6. Thermo Fisher Scientific. [Improving cell counting accuracy](https://documents.thermofisher.com/TFS-Assets/BID/Application-Notes/improving-cell-counting-accuracy-app-note.pdf), application note, Figure 9.
7. Marshall Scientific. [Bio-Rad TC20 product page](https://marshallscientific.com/products/biorad-tc20-automated-cell-counter). Bio-Rad's own pages could not be retrieved.
8. Piccinini F, et al. Cell counting and viability assessment of 2D and 3D cell cultures: expected reliability of the Trypan Blue assay. *Biological Procedures Online* 2017. [doi:10.1186/s12575-017-0056-3](https://doi.org/10.1186/s12575-017-0056-3)

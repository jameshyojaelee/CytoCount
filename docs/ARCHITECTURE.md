# CytoCount Architecture

CytoCount is a tri-platform brightfield, Trypan Blue viability, and multi-channel fluorescence cell counting studio sharing a physics-grounded computer vision and hemocytometer math pipeline across **Browser JS/PWA**, **Python**, and **Swift/iOS**.

## Modules

- **`web/`** (Zero-build-step offline PWA, primary deployment on GitHub Pages and OpenScienceInfra Hub):
  - `engine/cv-core.js`: Pure-ES-module brightfield CV engine running inside `engine/worker.js`: circular eyepiece vignette detection, 4x flat-field illumination correction, automatic slide deskew, chamber-specific ruling calibration across 8 hemocytometers (including Burker double-line merging, partial/clipped-FOV sub-squares, and 20x center 5x5 grids), multi-scale `-sigma^2 laplacian(G)` LoG detection, radial outer-radius measurement, binary-heap watershed clump splitting, chromatic-fringe suppression, CIE LAB Trypan Blue viability + monochrome detection, and exact Poisson / Student-t statistics.
  - `engine/tiff-decoder.js`: Pure-JS 8-bit and 16-bit TIFF decoder (uncompressed, PackBits, LZW + horizontal predictor, percentile 16-bit stretch, multi-page guard, and memory-cap protection).
  - `engine/fluorescence.js` & `engine/fl-compensation.js`: 1 to 3 channel fluorescence analysis (CFP/DAPI, GFP/FITC, RFP/mCherry), `outer_radius_px`-aware annular background subtraction, crowded-field background seeding, outlier-resistant WT control gating, and reversible linear spillover compensation (`M^-1`).
  - `engine/focus-stack.js`: Luma-normalized sharpness meter, motion-gated Auto-Snap burst selection, and translationally registered + gain-matched Z-Sweep focus fusion with automatic sharpest-frame fallback.
  - `engine/lab-math.js`: Plating/seeding calculator, pellet resuspension and cryovial planner with dead-volume accounting, official 10x Genomics Chromium (`3' v3.1` CG000315 Rev E and `GEM-X v4` CG000731 Rev B) loading calculator, and split-ratio-aware longitudinal doubling-time (`Td`) growth analytics.
  - `engine/bench-assist.js`: Hands-free Web Speech announcer (with iOS gesture unlock), lamp color calibrator (synthetic-tested), and shift/vignette-invariant cell-constellation duplicate-square detector.
  - `app.js`, `db.js`, `export.js`, `sw.js`, `index.html`, `styles.css`: Obsidian Dark default studio UI, `IndexedDB` local notebook with persistent-storage request, formula-safe CSV / rotated PNG / wrapped PDF / Benchling TSV exports, and scoped offline Service Worker (skipped automatically when hosted inside OpenScienceInfra via `window.__OSI_HOST__`).
- **`engine/cytocount/`** (Python CV, fluorescence & validation library):
  - `preprocessing.py`: EXIF orientation normalization, 16-bit/float dynamic-range rescaling, EDT-accelerated circular eyepiece masking, flat-field illumination correction, and sharpness/glare QC.
  - `grid.py`, `detector.py`, `counting.py`, `models.py`: Chamber-aware ruling calibration for all 8 chambers (Neubauer Improved, Burker, Burker-Turk, Fuchs-Rosenthal, Malassez, Makler, Kova, Countess 3) plus custom depth, rotated off-center grid calibration, radial outer-radius live/dead detection, chromatic-fringe suppression, partial-grid & 5x5 counting, and replicate pooling.
  - `fluorescence.py` & `fl_compensation.py`: Multi-channel brightfield+FL and FL-only analysis with `< 1e-10` numerical spillover parity against JS.
  - `storage.py`, `export.py`, & `engine/server/app.py`: Local SQLite storage (XDG user data dir when wheel-installed), formula-safe 25-column CSV, XML-escaped ReportLab PDF reports, and loopback-bound FastAPI server with upload limits.
  - `benchmarks/`: 8-scenario synthetic suite (`run_benchmark.py`), 80-slide ISO 20391-2-style validation + paired commercial comparison (`iso_validation.py`), and Countess 3 FL comparison (`countess_validation.py`). Pre-`v2.6` exploratory runs inspected the 64 held-out dates. See [validation scope](VALIDATION.md#part-1-real-countess-3-fl-brightfield-concordance).
- **`Packages/CytoCountCore/`** (Pure Swift 5/6 Package, macOS 13+ / iOS 16+, zero UIKit dependency):
  - Native Swift implementation of preprocessing, streaming working-size `ImageBuffer`, chamber-aware & rotated `GridDetector`, upgraded `CellDetector` (outer radius, chromatic-fringe suppression, grayscale viability), `CountingEngine` (partial grids, 5x5, pooling), `ExportFormatter` (shared 25-column CSV), plus release self-tests (`CytoCountSelfTest`) and unit tests (`swift test`).
- **`Sources/CytoCount/`** (Native iOS SwiftUI app):
  - Links `CytoCountCore` and `GRDB` with live CoreImage variance sharpness meter (`CameraService`), cancellable async analysis (`AppState`), relative-path `StorageService`, partial/5x5/rotated overlay (`ReviewView` + `CountingOverlay`), off-body CSV/PDF sharing (`ResultsView` + `ExportFiles`), and valid XML `PrivacyInfo.xcprivacy`.

## Ruled eyepiece photos in `v2.7.0`

- Swift uses a small preview to choose a working long side of up to 1,600 px for single-square photos with less than 72% eyepiece coverage. Full-grid mode retains the 2,048 px default. Results use source-image coordinates.
- Bipolar detection uses dark and bright ridges. The mask spans the channels between triple lines. Axial brightness estimates restore supported cell contrast along a line. Intersections use background fill because the two line intensities need not multiply.
- The active eyepiece diameter sets the minimum spacing for 4× calibration. Wide border pairs one millimeter apart anchor the single square. The 3×3 mode still selects a 3 mm region even on a 4×4 mm Fuchs-Rosenthal chamber.
- Swift warns on ambiguous automatic pitch, low focus away from the grid, or at least 35% of included centers on rulings (minimum 12 included detections). Existing failure conditions take precedence. Off-grid focus includes background and is a proxy for cell sharpness.
- The web app's two-tap scale calibration lets a gloved user mark the endpoints of a known distance. The resulting scale depends on the entered distance and endpoint placement.

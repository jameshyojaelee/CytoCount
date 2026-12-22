# CytoCount Architecture

CytoCount is a dual-platform hemocytometer cell counter and Trypan Blue viability workbench sharing an identical physics-grounded computer vision and counting algorithm across Python and Swift.

## Modules

- **`engine/cytocount/`** — Python CV & hemocytometer engine:
  - `preprocessing.py`: EXIF orientation normalization, circular eyepiece FOV masking, 4× downsampled normalized flat-field illumination correction, Laplacian sharpness & glare QC.
  - `grid.py`: Tilt-angle estimation, continuous-axis Neubauer ruling-line detection, auto `px/µm` calibration, triple-ruling inpainting.
  - `detector.py`: Multi-scale `-σ²∇²G` LoG detection (bright-core live + dark/blue dead), marker-seeded watershed clump splitting, 8-sector angular surround symmetry, CIE LAB/HSV Trypan Blue classification, circle IoU NMS.
  - `counting.py`: Neubauer Improved (`0.1 mm`), Bürker (`0.1 mm`), and Fuchs-Rosenthal (`0.2 mm`) math; top/left inclusion rule; zero-count square preservation; MAD outlier flagging; Poisson CV & 95% CI; Seeding & Passaging calculator.
  - `storage.py` & `export.py`: Local SQLite lab notebook, RFC-4180 CSVs, watermark-free ReportLab PDF reports.
- **`engine/server/`** — FastAPI REST API + zero-build-step multi-theme Web Lab App (`static/`).
- **`Packages/CytoCountCore/`** — Pure Swift Package (macOS 13+ / iOS 16+, zero UIKit dependency) implementing the same CV, watershed, viability, counting, and CSV engine natively.
- **`Sources/CytoCount/`** — Native iOS SwiftUI app linking `CytoCountCore` and `GRDB` with Obsidian Lab, Clinical Daylight, and Amber Darkroom themes.

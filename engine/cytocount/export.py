"""RFC-4180 CSV and clean publication-grade PDF lab report exporters."""

from __future__ import annotations

import csv
import html
import io
import re
from datetime import datetime, timezone
from enum import Enum
from typing import Any, Dict, Iterable, List, Optional, Sequence

from PIL import Image, ImageDraw
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter
from reportlab.lib.units import inch
from reportlab.platypus import Image as RLImage
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet

from . import __version__


# A cell that opens with one of these is run as a formula by Excel, LibreOffice and Google Sheets
_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n")
_PLAIN_NUMBER = re.compile(r"[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?")


def _csv_safe(val: Any) -> Any:
    """Return a CSV cell value that a spreadsheet cannot run as a formula.

    Numbers, including numeric text such as "-5", pass through. None is blank; booleans are true/false,
    as in the web and iOS exports.
    """
    if isinstance(val, Enum):
        val = val.value
    if val is None:
        return ""
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, (int, float)):
        return val
    text = str(val)
    if text.startswith(_FORMULA_PREFIXES) and not _PLAIN_NUMBER.fullmatch(text):
        return "'" + text
    return text


def _csv_text(header: Sequence[str], rows: Iterable[Sequence[Any]]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(header)
    for row in rows:
        writer.writerow([_csv_safe(v) for v in row])
    return buf.getvalue()


SUMMARY_COLUMNS: Sequence[str] = (
    # Aligned with web/export.js count columns, followed by depth, notes, range diagnostics, and engine metadata
    "timestamp_utc",
    "sample_name",
    "project",
    "operator",
    "chamber_type",
    "grid_mode",
    "dilution_factor",
    "squares_counted",
    "counted_area_mm2",
    "is_partial_grid",
    "live_count",
    "dead_count",
    "total_count",
    "viability_percent",
    "mean_per_large_square",
    "concentration_cells_per_ml",
    "ci95_low_cells_per_ml",
    "ci95_high_cells_per_ml",
    "poisson_cv_percent",
    "px_per_micron",
    "focus_score",
    "glare_ratio",
    "qc_status",
    "chamber_depth_mm",
    "notes",
    "range_status",
    "range_reason",
    "unexplained_pct",
    "engine",
    "engine_version",
)


def export_summary_csv(
    analysis: Dict[str, Any],
    sample_name: str = "Sample",
    project: str = "",
    operator: str = "",
    notes: str = "",
) -> str:
    """Export one-row summary CSV (RFC-4180 escaped).

    Live, dead and viability are blank for grayscale images, where Trypan Blue cannot be seen.
    """
    s = analysis["summary"]
    q = analysis["quality"]
    c = analysis["calibration"]
    stained = s.get("viability_available", True)
    return _csv_text(SUMMARY_COLUMNS, [[
        datetime.now(timezone.utc).isoformat(),
        sample_name,
        project,
        operator,
        s["chamber_type"],
        s["grid_mode"],
        s["dilution_factor"],
        s["squares_counted"],
        s.get("counted_area_mm2"),
        bool(s.get("is_partial_grid", False)),
        s["included_live"] if stained else None,
        s["included_dead"] if stained else None,
        s["included_total"],
        s["viability_percent"] if stained else None,
        s["mean_per_large_square"],
        f"{s['concentration_per_ml']:.4e}",
        f"{s['concentration_ci95_low']:.4e}",
        f"{s['concentration_ci95_high']:.4e}",
        s["poisson_cv_percent"],
        c["px_per_micron"],
        q["focus_score"],
        q["glare_ratio"],
        q["qc_status"],
        s.get("chamber_depth_mm"),
        notes,
        s.get("range_status"),
        s.get("range_reason"),
        s.get("unexplained_pct"),
        "python",
        __version__,
    ]])


BULK_COLUMNS: Dict[str, Sequence[str]] = {
    # column -> accepted record keys, most specific first
    "timestamp_utc": ("timestamp_utc", "created_at"),
    "sample_name": ("sample_name", "name"),
    "project": ("project",),
    "operator": ("operator",),
    "mode": ("mode",),
    "chamber_type": ("chamber_type",),
    "chamber_depth_mm": ("chamber_depth_mm",),
    "grid_mode": ("grid_mode",),
    "dilution_factor": ("dilution_factor",),
    "squares_counted": ("squares_counted",),
    "counted_area_mm2": ("counted_area_mm2",),
    "is_partial_grid": ("is_partial_grid",),
    # live_count and friends come last: in a CountSummary they also cover cells outside the counted squares
    "included_total": ("total", "included_total", "total_count"),
    "live_count": ("live", "included_live", "live_count"),
    "dead_count": ("dead", "included_dead", "dead_count"),
    "viability_available": ("viability_available",),
    "viability_percent": ("viability_percent",),
    "concentration_cells_per_ml": ("concentration_cells_per_ml", "concentration_per_ml"),
    "viable_concentration_cells_per_ml": ("viable_concentration_cells_per_ml",),
    "ci95_low": ("ci95_low", "concentration_ci95_low"),
    "ci95_high": ("ci95_high", "concentration_ci95_high"),
    "cv_percent": ("cv_percent", "poisson_cv_percent"),
    "qc_status": ("qc_status",),
    "notes": ("notes",),
}


def export_bulk_summary_csv(records: Sequence[Dict[str, Any]]) -> str:
    """Export one RFC-4180 row per sample.

    Accepts flat records, ``SampleStore`` rows, ``pool_replicate_summaries`` results, and records that
    nest the numbers under ``summary`` or ``analysis.summary``. Unknown values stay blank. ``cv_percent``
    is the between-photo CV for pooled records and the Poisson CV otherwise. Live, dead and viability are
    blank when ``viability_available`` is False.

    Pass ``SampleStore.get_sample`` rows, not ``list_samples`` rows: the latter lack the confidence interval
    and ``viability_available``, so a grayscale sample would show a false viability.
    """
    rows = []
    for record in records:
        analysis = record.get("analysis") or {}
        layers = [
            record,
            record.get("summary") or {},
            analysis.get("summary") or {},
            record.get("quality") or {},
            analysis.get("quality") or {},
        ]

        def find(keys: Sequence[str]) -> Any:
            for key in keys:
                for layer in layers:
                    if key in layer:
                        return layer[key]
            return None

        row = {column: find(keys) for column, keys in BULK_COLUMNS.items()}
        if row["mode"] is None and row["included_total"] is not None:
            row["mode"] = "brightfield"
        if row["viability_available"] is False:
            row.update(live_count=None, dead_count=None, viability_percent=None, viable_concentration_cells_per_ml=None)
        elif row["viable_concentration_cells_per_ml"] is None:
            concentration, viability = row["concentration_cells_per_ml"], row["viability_percent"]
            if concentration is not None and viability is not None:
                row["viable_concentration_cells_per_ml"] = round(float(concentration) * float(viability) / 100.0, 1)
        rows.append(list(row.values()))
    return _csv_text(list(BULK_COLUMNS), rows)


def export_detections_csv(analysis: Dict[str, Any]) -> str:
    """Export per-cell detections table as CSV. ``label`` is blank for grayscale images."""
    stained = (analysis.get("summary") or {}).get("viability_available", True)
    header = [
        "cell_id",
        "x_px",
        "y_px",
        "radius_px",
        "diameter_um",
        "area_px",
        "circularity",
        "solidity",
        "label",
        "confidence",
        "square_index",
        "is_included",
        "was_clump_split",
        "is_manual",
        "lab_b",
        "hue_deg",
        "saturation",
    ]
    return _csv_text(header, (
        [
            cell["id"],
            cell["x"],
            cell["y"],
            cell["radius_px"],
            cell["diameter_um"],
            cell["area_px"],
            cell["circularity"],
            cell["solidity"],
            ("live" if cell["is_live"] else "dead") if stained else None,
            cell["confidence"],
            cell["square_index"],
            cell["is_included"],
            cell["was_clump_split"],
            cell["is_manual"],
            cell["lab_b"],
            cell["hue"],
            cell["saturation"],
        ]
        for cell in analysis.get("cells", [])
    ))


def render_annotated_image(image: Image.Image, analysis: Dict[str, Any]) -> Image.Image:
    """Draw clean live/dead cell rings and calibrated grid box onto a copy of the micrograph."""
    out = image.convert("RGB").copy()
    draw = ImageDraw.Draw(out)
    cal = analysis["calibration"]
    ox, oy = cal["origin_x"], cal["origin_y"]
    gw, gh = cal["grid_width_px"], cal["grid_height_px"]

    # Draw counting area boundary (cyan-teal dashed style via solid thin border)
    if gw > 10 and gh > 10:
        draw.rectangle([ox, oy, ox + gw, oy + gh], outline=(45, 212, 191), width=max(2, int(image.width / 450)))

    lw = max(2, int(round(image.width / 420.0)))
    for cell in analysis.get("cells", []):
        x, y, r = cell["x"], cell["y"], max(4.0, cell["radius_px"])
        if not cell.get("is_included", True):
            color = (148, 163, 184)
        elif cell["is_live"]:
            color = (16, 185, 129)  # Emerald green
        else:
            color = (244, 63, 94)   # Rose red
        draw.ellipse([x - r, y - r, x + r, y + r], outline=color, width=lw)
    return out


def _xml_text(val: Any) -> str:
    """Escape text for ReportLab ``Paragraph``, which parses its input as markup and can load ``<img>`` files."""
    return html.escape(str(val), quote=True)


def export_pdf_report(
    analysis: Dict[str, Any],
    image: Optional[Image.Image] = None,
    sample_name: str = "Cell Count Report",
    project: str = "",
    operator: str = "",
    notes: str = "",
) -> bytes:
    """Generate a clean, watermark-free laboratory PDF report."""
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=letter,
        leftMargin=0.65 * inch,
        rightMargin=0.65 * inch,
        topMargin=0.6 * inch,
        bottomMargin=0.6 * inch,
    )
    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "LabTitle",
        parent=styles["Heading1"],
        fontName="Helvetica-Bold",
        fontSize=18,
        textColor=colors.HexColor("#0F172A"),
        spaceAfter=4,
    )
    subtitle_style = ParagraphStyle(
        "LabSub",
        parent=styles["Normal"],
        fontSize=9.5,
        textColor=colors.HexColor("#475569"),
        spaceAfter=14,
    )
    sec_style = ParagraphStyle(
        "LabSec",
        parent=styles["Heading2"],
        fontName="Helvetica-Bold",
        fontSize=11.5,
        textColor=colors.HexColor("#0F172A"),
        spaceBefore=12,
        spaceAfter=6,
    )
    body_style = ParagraphStyle(
        "LabBody",
        parent=styles["Normal"],
        fontSize=9,
        textColor=colors.HexColor("#334155"),
        leading=13,
    )

    s = analysis["summary"]
    q = analysis["quality"]
    cal = analysis["calibration"]
    now_str = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")

    story: List[Any] = [
        Paragraph(f"CytoCount: {_xml_text(sample_name)}", title_style),
        Paragraph(
            f"Generated {now_str}  •  Project: {_xml_text(project or '-')}  •  "
            f"Operator: {_xml_text(operator or '-')}  •  QC: {_xml_text(str(q['qc_status']).upper())}",
            subtitle_style,
        ),
    ]

    # Headline metrics table
    stained = s.get("viability_available", True)
    conc_str = f"{s['concentration_per_ml']:.2e} cells/mL"
    ci_str = f"[{s['concentration_ci95_low']:.2e}, {s['concentration_ci95_high']:.2e}]"
    metrics_data = [
        [
            "Concentration",
            "Viability",
            "Live / Dead (Counted)" if stained else "Total Counted",
            "Mean / Square",
            "Poisson CV",
        ],
        [
            conc_str,
            f"{s['viability_percent']:.1f}%" if stained else "N/A",
            f"{s['included_live']} / {s['included_dead']} (n={s['included_total']})" if stained else f"n={s['included_total']}",
            f"{s['mean_per_large_square']:.1f}",
            f"±{s['poisson_cv_percent']:.1f}%",
        ],
    ]
    t = Table(metrics_data, colWidths=[1.55 * inch, 1.0 * inch, 1.75 * inch, 1.15 * inch, 1.05 * inch])
    t.setStyle(
        TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0F172A")),
            ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
            ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
            ("FONTSIZE", (0, 0), (-1, 0), 8.5),
            ("BACKGROUND", (0, 1), (-1, 1), colors.HexColor("#F8FAFC")),
            ("FONTNAME", (0, 1), (-1, 1), "Helvetica-Bold"),
            ("FONTSIZE", (0, 1), (-1, 1), 10),
            ("TEXTCOLOR", (0, 1), (-1, 1), colors.HexColor("#0F172A")),
            ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
            ("PADDING", (0, 0), (-1, -1), 7),
        ])
    )
    story.append(t)
    story.append(Spacer(1, 10))
    story.append(
        Paragraph(
            f"<b>95% Poisson Confidence Interval:</b> {ci_str} cells/mL  •  "
            f"<b>Chamber:</b> {_xml_text(s['chamber_type'])}  •  <b>Dilution:</b> {_xml_text(s['dilution_factor'])}×  •  "
            f"<b>Scale:</b> {cal['px_per_micron']:.4f} px/µm",
            body_style,
        )
    )

    # Annotated micrograph image
    if image is not None:
        img_heading = (
            "Annotated Micrograph (Green = Live, Red = Dead)"
            if stained
            else "Annotated Micrograph (Grayscale: viability unavailable)"
        )
        story.append(Paragraph(img_heading, sec_style))
        annotated = render_annotated_image(image, analysis)
        img_buf = io.BytesIO()
        annotated.save(img_buf, format="PNG")
        img_buf.seek(0)
        aspect = annotated.height / max(annotated.width, 1)
        disp_w = 4.6 * inch
        disp_h = min(3.4 * inch, disp_w * aspect)
        disp_w = disp_h / max(aspect, 1e-4)
        story.append(RLImage(img_buf, width=disp_w, height=disp_h))

    # QC & Parameters
    story.append(Paragraph("Quality Control & Methodology", sec_style))
    qc_lines = [
        f"Focus sharpness (Laplacian variance): {q['focus_score']:.1f}  •  Glare ratio: {q['glare_ratio'] * 100:.2f}%  •  "
        f"Illumination uniformity: {q['illumination_uniformity'] * 100:.0f}%",
        "Formula: Concentration (cells/mL) = Mean cells per counted square ÷ volume above that square (mL) × dilution factor. "
        "Inclusion rule: top and left borders included; bottom and right borders excluded.",
    ]
    if q.get("warnings"):
        qc_lines.append("Warnings: " + " | ".join(q["warnings"]))
    if notes:
        qc_lines.append(f"Notes: {notes}")
    for line in qc_lines:
        story.append(Paragraph(_xml_text(line), body_style))

    story.append(Spacer(1, 10))
    story.append(Paragraph("Research use only. Not validated as an in-vitro medical diagnostic device.", subtitle_style))
    doc.build(story)
    return buf.getvalue()

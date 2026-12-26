import CytoCountCore
import UIKit

public enum PDFReportExporter {
    /// Generates a clean, watermark-free laboratory PDF report in the temporary directory.
    /// Slow for full-resolution photos; call it off the main thread.
    ///
    /// - Parameter warnings: Warnings to print; nil prints the count warnings of `analysis`.
    public static func export(
        analysis: AnalysisResult,
        image: UIImage?,
        warnings: [String]? = nil,
        sampleName: String,
        project: String = "",
        operatorName: String = "",
        notes: String = ""
    ) throws -> URL {
        let pageRect = CGRect(x: 0, y: 0, width: 612, height: 792)
        let url = ExportFiles.temporaryURL(sampleName: sampleName, suffix: "_report.pdf")
        let renderer = UIGraphicsPDFRenderer(bounds: pageRect)

        let s = analysis.summary
        let q = analysis.quality
        let cal = analysis.calibration

        try renderer.writePDF(to: url) { ctx in
            ctx.beginPage()
            let titleAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 20, weight: .bold),
                .foregroundColor: UIColor(red: 0.06, green: 0.09, blue: 0.16, alpha: 1),
            ]
            let subAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 10),
                .foregroundColor: UIColor.darkGray,
            ]
            let headerAttrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 12, weight: .semibold),
                .foregroundColor: UIColor(red: 0.06, green: 0.09, blue: 0.16, alpha: 1),
            ]
            let monoBold: [NSAttributedString.Key: Any] = [
                .font: UIFont.monospacedSystemFont(ofSize: 13, weight: .bold),
                .foregroundColor: UIColor(red: 0.06, green: 0.09, blue: 0.16, alpha: 1),
            ]

            "CytoCount: \(sampleName)".draw(at: CGPoint(x: 40, y: 36), withAttributes: titleAttrs)
            let iso = ISO8601DateFormatter().string(from: Date())
            "Timestamp: \(iso)  •  Project: \(project.isEmpty ? "n/a" : project)  •  Operator: \(operatorName.isEmpty ? "n/a" : operatorName)  •  QC: \(q.status.rawValue.uppercased())"
                .draw(in: CGRect(x: 40, y: 64, width: 532, height: 28), withAttributes: subAttrs)

            // Metric strip
            let boxY: CGFloat = 96
            let cardW: CGFloat = 128
            let metrics: [(String, String)] = [
                ("CONCENTRATION", "\(ScientificFormatter.concentration(s.concentrationPerML)) /mL"),
                ("VIABILITY", analysis.viabilityText),
                analysis.showsViability
                    ? ("LIVE / DEAD", "\(s.includedLive) / \(s.includedDead)")
                    : (analysis.countsNuclei ? "TOTAL NUCLEI" : "CELLS COUNTED", "\(s.includedTotal)"),
                ("POISSON CV", analysis.cvText),
            ]
            for (i, item) in metrics.enumerated() {
                let r = CGRect(x: 40 + CGFloat(i) * (cardW + 6), y: boxY, width: cardW, height: 54)
                UIColor(red: 0.96, green: 0.97, blue: 0.99, alpha: 1).setFill()
                UIBezierPath(roundedRect: r, cornerRadius: 8).fill()
                UIColor(white: 0.85, alpha: 1).setStroke()
                UIBezierPath(roundedRect: r, cornerRadius: 8).stroke()
                item.0.draw(at: CGPoint(x: r.minX + 8, y: r.minY + 8), withAttributes: subAttrs)
                item.1.draw(in: CGRect(x: r.minX + 8, y: r.minY + 26, width: r.width - 14, height: 22), withAttributes: monoBold)
            }

            var curY: CGFloat = 162
            let footer = "Research use only. Not validated as a medical diagnostic device."
            func drawFooter() { footer.draw(at: CGPoint(x: 40, y: 748), withAttributes: subAttrs) }

            /// Draws wrapped text at `curY`, on a new page when it would run into the footer.
            func drawBlock(_ text: String, _ attributes: [NSAttributedString.Key: Any], keepWithNext: CGFloat = 0) {
                let height = ceil(text.boundingRect(
                    with: CGSize(width: 532, height: CGFloat.greatestFiniteMagnitude),
                    options: [.usesLineFragmentOrigin], attributes: attributes, context: nil
                ).height)
                if curY + height + keepWithNext > 736, curY > 40 {
                    drawFooter()
                    ctx.beginPage()
                    curY = 40
                }
                text.draw(
                    with: CGRect(x: 40, y: curY, width: 532, height: height),
                    options: [.usesLineFragmentOrigin], attributes: attributes, context: nil
                )
                curY += height + 4
            }

            if let alert = analysis.alert, alert.tone != .note {
                var attributes = headerAttrs
                attributes[.foregroundColor] = UIColor(red: 0.75, green: 0.07, blue: 0.09, alpha: 1)
                drawBlock("\(alert.title). \(alert.message)", attributes)
            }
            let ciText = String(
                format: "95%% Poisson CI: [%@ to %@] cells/mL  •  Chamber: %@  •  Depth used: %.3g mm  •  Dilution: %.1f×  •  Counted area: %.3f mm²  •  Scale: %.4f px/µm (%@)",
                ScientificFormatter.concentration(s.concentrationCI95Low),
                ScientificFormatter.concentration(s.concentrationCI95High),
                s.chamberType.displayName,
                analysis.params.effectiveDepthMm,
                s.dilutionFactor,
                s.countedAreaMm2,
                cal.pxPerMicron,
                analysis.scaleSourceText
            )
            drawBlock(ciText, subAttrs)
            if let interval = analysis.viabilityIntervalText { drawBlock("Viability \(interval)", subAttrs) }
            curY += 6

            if let image {
                (analysis.showsViability
                    ? "Annotated Micrograph (Emerald = Live, Rose = Dead)"
                    : "Annotated Micrograph (Teal = Counted, live/dead not shown)")
                    .draw(at: CGPoint(x: 40, y: curY), withAttributes: headerAttrs)
                curY += 20
                let annotated = ImageBridge.renderAnnotated(base: image, analysis: analysis)
                let fit = ImageBridge.aspectFitRect(imageSize: annotated.size, in: CGRect(x: 0, y: 0, width: 532, height: 340).size)
                annotated.draw(in: CGRect(x: 40 + fit.minX, y: curY + fit.minY, width: fit.width, height: fit.height))
                curY += 352
            }

            drawBlock("Quality Control & Methodology", headerAttrs, keepWithNext: 40)
            drawBlock(String(
                format: "QC status: %@  •  Cell focus: %@  •  Glare: %.2f%%  •  Uniformity: %.0f%%",
                q.status.rawValue.uppercased(),
                analysis.focusText,
                q.glareRatio * 100.0,
                q.illuminationUniformity * 100.0
            ), subAttrs)
            drawBlock(analysis.formulaText, subAttrs)

            let warnings = warnings ?? s.warnings
            if !warnings.isEmpty {
                drawBlock("Warnings", headerAttrs, keepWithNext: 16)
                for warning in warnings { drawBlock("•  \(warning)", subAttrs) }
            }
            if !notes.isEmpty { drawBlock("Notes: \(notes)", subAttrs) }
            drawFooter()
        }
        return url
    }
}

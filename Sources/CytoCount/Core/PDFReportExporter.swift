import CytoCountCore
import UIKit

public enum PDFReportExporter {
    /// Generates a clean, watermark-free laboratory PDF report in the temporary directory.
    public static func export(
        analysis: AnalysisResult,
        image: UIImage?,
        sampleName: String,
        project: String = "",
        operatorName: String = "",
        notes: String = ""
    ) throws -> URL {
        let pageRect = CGRect(x: 0, y: 0, width: 612, height: 792)
        let safeName = sampleName.replacingOccurrences(of: " ", with: "_")
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(safeName)_report.pdf")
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

            "CytoCount — \(sampleName)".draw(at: CGPoint(x: 40, y: 36), withAttributes: titleAttrs)
            let iso = ISO8601DateFormatter().string(from: Date())
            "Timestamp: \(iso)  •  Project: \(project.isEmpty ? "—" : project)  •  Operator: \(operatorName.isEmpty ? "—" : operatorName)  •  QC: \(q.status.rawValue.uppercased())"
                .draw(in: CGRect(x: 40, y: 64, width: 532, height: 28), withAttributes: subAttrs)

            // Metric strip
            let boxY: CGFloat = 96
            let cardW: CGFloat = 128
            let metrics: [(String, String)] = [
                ("CONCENTRATION", "\(ScientificFormatter.concentration(s.concentrationPerML)) /mL"),
                ("VIABILITY", String(format: "%.1f%%", s.viabilityPercent)),
                ("LIVE / DEAD", "\(s.includedLive) / \(s.includedDead)"),
                ("POISSON CV", String(format: "±%.1f%%", s.poissonCVPercent)),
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

            var curY: CGFloat = 168
            let ciText = String(
                format: "95%% Poisson CI: [%@ – %@] cells/mL  •  Chamber: %@  •  Dilution: %.1f×  •  Scale: %.4f px/µm",
                ScientificFormatter.concentration(s.concentrationCI95Low),
                ScientificFormatter.concentration(s.concentrationCI95High),
                s.chamberType.displayName,
                s.dilutionFactor,
                cal.pxPerMicron
            )
            ciText.draw(in: CGRect(x: 40, y: curY, width: 532, height: 32), withAttributes: subAttrs)
            curY += 38

            if let image {
                "Annotated Micrograph (Emerald = Live, Rose = Dead)".draw(at: CGPoint(x: 40, y: curY), withAttributes: headerAttrs)
                curY += 20
                let annotated = ImageBridge.renderAnnotated(base: image, analysis: analysis)
                let fit = ImageBridge.aspectFitRect(imageSize: annotated.size, in: CGRect(x: 0, y: 0, width: 532, height: 340).size)
                annotated.draw(in: CGRect(x: 40 + fit.minX, y: curY + fit.minY, width: fit.width, height: fit.height))
                curY += 352
            }

            "Quality Control & Methodology".draw(at: CGPoint(x: 40, y: curY), withAttributes: headerAttrs)
            curY += 18
            let methodText = String(
                format: "Focus Sharpness: %.1f  •  Glare: %.2f%%  •  Uniformity: %.0f%%\nFormula: Mean cells per 1×1 mm square × chamber factor × dilution. Top & left borders included; bottom & right excluded.\n%@",
                q.focusScore,
                q.glareRatio * 100.0,
                q.illuminationUniformity * 100.0,
                notes.isEmpty ? "" : "Notes: \(notes)"
            )
            methodText.draw(in: CGRect(x: 40, y: curY, width: 532, height: 100), withAttributes: subAttrs)

            "Research use only. Not validated as a medical diagnostic device."
                .draw(at: CGPoint(x: 40, y: 748), withAttributes: subAttrs)
        }
        return url
    }
}

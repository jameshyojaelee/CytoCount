import Foundation

/// Names and writes files handed to the share sheet.
public enum ExportFiles {
    /// Turns free text such as "HEK 5/12" into a safe file name component ("HEK_5_12").
    public static func safeName(_ name: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
        var safe = String(String.UnicodeScalarView(
            name.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars.map { allowed.contains($0) ? $0 : "_" }
        ))
        // A leading dot would hide the file.
        while safe.hasPrefix(".") { safe.removeFirst() }
        // File names are limited to 255 bytes, including the suffix added later.
        while safe.utf8.count > 150 { safe.removeLast() }
        return safe.isEmpty ? "Sample" : safe
    }

    public static func temporaryURL(sampleName: String, suffix: String) -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent(safeName(sampleName) + suffix)
    }

    public static func writeCSV(_ content: String, sampleName: String, suffix: String) throws -> URL {
        let url = temporaryURL(sampleName: sampleName, suffix: suffix)
        try Data(content.utf8).write(to: url, options: .atomic)
        return url
    }
}

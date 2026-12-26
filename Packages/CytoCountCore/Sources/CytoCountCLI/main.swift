import CytoCountCore
import Foundation

private let usage = """
usage: CytoCountCLI --image <path> [--params <json or @file>] [--max-load-dim <px>]
       CytoCountCLI --math-vectors <path>

  --image          PNG, JPEG or TIFF to analyze. The result is printed as JSON.
  --params         Detection settings that differ from the defaults, as snake_case JSON.
  --max-load-dim   Longest side at which the photo is loaded (default 2048, as in the iOS app; 0 for full size).
                   Also accepted as --max-dimension.
  --math-vectors   Check the counting math against contract/math/math_vectors.json. Exits with 1 on any mismatch.

"""

/// A problem to report on stderr. Stdout carries JSON only.
struct CLIError: Error {
    let message: String
    init(_ message: String) { self.message = message }
}

private func fail(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data("CytoCountCLI: \(message)\n".utf8))
    exit(code)
}

private var options: [String: String] = [:]
private var arguments = CommandLine.arguments.dropFirst()
while let flag = arguments.popFirst() {
    if flag == "--help" || flag == "-h" {
        print(usage, terminator: "")
        exit(0)
    }
    let name = flag == "--max-dimension" ? "--max-load-dim" : flag
    guard ["--image", "--params", "--max-load-dim", "--math-vectors"].contains(name) else {
        fail("unknown option \(flag)\n\(usage)", code: 2)
    }
    guard let value = arguments.popFirst() else { fail("\(flag) needs a value", code: 2) }
    options[name] = value
}

do {
    if let path = options["--math-vectors"] {
        let report = try MathVectors.check(path: path)
        print(try report.json.text())
        exit(report.isPassed ? 0 : 1)
    }
    guard let path = options["--image"] else { fail("--image or --math-vectors is required\n\(usage)", code: 2) }
    let limitText = options["--max-load-dim"] ?? "2048"
    guard let limit = Int(limitText), limit >= 0 else { fail("--max-load-dim must be 0 or a positive integer", code: 2) }
    let params = try ContractJSON.params(from: options["--params"])
    let image = try ImageLoader.load(path: path, maxDimension: limit)
    print(try ContractJSON.output(CellDetector.analyze(image: image, params: params)).text())
} catch let error as CLIError {
    fail(error.message, code: 1)
} catch {
    fail("\(error)", code: 1)
}

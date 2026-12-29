import Foundation
import Vision

guard CommandLine.arguments.count >= 2 else {
    fputs("{\"regions\":[]}\n", stdout)
    exit(1)
}
let url = URL(fileURLWithPath: CommandLine.arguments[1])
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
request.usesLanguageCorrection = true

do {
    try VNImageRequestHandler(url: url, options: [:]).perform([request])
    var regions: [[String: Any]] = []
    for obs in request.results ?? [] {
        guard let cand = obs.topCandidates(1).first else { continue }
        let text = cand.string.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        let r = obs.boundingBox
        // Convert Vision bottom-left origin to normalized top-left [x0, y0, x1, y1]
        let x0 = max(0.0, min(1.0, Double(r.minX)))
        let y0 = max(0.0, min(1.0, Double(1.0 - r.maxY)))
        let x1 = max(0.0, min(1.0, Double(r.maxX)))
        let y1 = max(0.0, min(1.0, Double(1.0 - r.minY)))
        if x0 < x1 && y0 < y1 {
            regions.append([
                "text": text,
                "bbox": [
                    (x0 * 1e6).rounded() / 1e6,
                    (y0 * 1e6).rounded() / 1e6,
                    (x1 * 1e6).rounded() / 1e6,
                    (y1 * 1e6).rounded() / 1e6
                ]
            ])
        }
    }
    let payload: [String: Any] = ["regions": regions]
    let data = try JSONSerialization.data(withJSONObject: payload, options: [])
    FileHandle.standardOutput.write(data)
} catch {
    let payload: [String: Any] = ["regions": [], "error": "\(error)"]
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: []) {
        FileHandle.standardOutput.write(data)
    }
    exit(1)
}

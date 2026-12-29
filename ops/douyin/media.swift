import AppKit
import CryptoKit
import Vision
@preconcurrency import AVFoundation
import Foundation
import ImageIO
#if canImport(Speech)
import Speech
#endif
import UniformTypeIdentifiers

struct MediaError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

func clock(_ seconds: Double) -> String {
    let ms = max(0, Int((seconds * 1000).rounded()))
    return String(format: "%02d:%02d:%02d.%03d", ms / 3600000, ms / 60000 % 60, ms / 1000 % 60, ms % 1000)
}

func recognize(_ handler: VNImageRequestHandler) throws -> String {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try handler.perform([request])
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
}

func fingerprint(_ input: URL) throws -> String {
    let file = try FileHandle(forReadingFrom: input)
    defer { try? file.close() }
    var hash = SHA256()
    while let buffer = try file.read(upToCount: 1024 * 1024), !buffer.isEmpty { hash.update(data: buffer) }
    return hash.finalize().map { String(format: "%02x", $0) }.joined()
}

func contactSheets(_ asset: AVAsset, _ duration: Double, _ step: Double, _ out: URL) async throws -> [String: Any] {
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { return ["status": "no_video_track"] }
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 640, height: 760)
    let tolerance = CMTime(seconds: 0.12, preferredTimescale: 600)
    generator.requestedTimeToleranceBefore = tolerance
    generator.requestedTimeToleranceAfter = tolerance
    let timeRange = try await track.load(.timeRange)
    let start = max(0, timeRange.start.seconds)
    let stop = min(duration, timeRange.end.seconds)
    guard stop > start else { throw MediaError("Empty video track") }
    let intervalCount = Int(ceil((stop - start) / step))
    let last = max(start, stop - 0.05)
    let addLast = last - (start + Double(intervalCount - 1) * step) > 0.12
    let total = intervalCount + (addLast ? 1 : 0)
    let cellW = 520, cellH = 660, labelH = 38, perSheet = 6
    var failed = 0, sheets = 0, ocrFailed = 0
    var ocr: [String] = []
    for base in stride(from: 0, to: total, by: perSheet) {
        let count = min(perSheet, total - base), rows = (count + 2) / 3
        let width = min(3, count) * cellW, height = rows * (cellH + labelH)
        guard let canvas = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else {
            throw MediaError("Cannot allocate contact sheet")
        }
        canvas.setFillColor(CGColor(gray: 0.05, alpha: 1))
        canvas.fill(CGRect(x: 0, y: 0, width: width, height: height))
        for cell in 0..<count {
            let index = base + cell, x = cell % 3 * cellW, y = (rows - 1 - cell / 3) * (cellH + labelH)
            let requested = index == intervalCount ? last : start + Double(index) * step
            var label = clock(requested) + "   [frame unavailable]"
            do {
                let (image, actual) = try await generator.image(at: CMTime(seconds: requested, preferredTimescale: 600))
                let scale = min(Double(cellW) / Double(image.width), Double(cellH) / Double(image.height))
                let w = Double(image.width) * scale, h = Double(image.height) * scale
                canvas.draw(image, in: CGRect(x: Double(x) + (Double(cellW)-w)/2,
                    y: Double(y+labelH) + (Double(cellH)-h)/2, width: w, height: h))
                label = clock(actual.seconds)
                do {
                    let text = try recognize(VNImageRequestHandler(cgImage: image))
                    if !text.isEmpty, text != ocr.last { ocr.append(text) }
                } catch { ocrFailed += 1 }
            } catch { failed += 1 }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: canvas, flipped: false)
            (label as NSString).draw(at: NSPoint(x: x + 10, y: y + 5), withAttributes: [
                .foregroundColor: NSColor.white, .font: NSFont.monospacedSystemFont(ofSize: 20, weight: .medium)])
            NSGraphicsContext.restoreGraphicsState()
        }
        sheets += 1
        let path = out.appendingPathComponent(String(format: "frames-%05d.jpg", sheets))
        guard let img = canvas.makeImage(), let dest = CGImageDestinationCreateWithURL(path as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
            else { throw MediaError("Cannot create contact sheet") }
        CGImageDestinationAddImage(dest, img, [kCGImageDestinationLossyCompressionQuality: 0.88] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw MediaError("Cannot write contact sheet") }
    }
    try JSONSerialization.data(withJSONObject: ocr).write(to: out.appendingPathComponent("ocr.json"), options: .atomic)
    return ["ocr_failed": ocrFailed, "status": failed == 0 ? "ok" : (failed == total ? "failed" : "partial"), "interval_seconds": step,
            "sheets": sheets, "frames": total - failed, "missing_frames": failed]
}

func transcript(_ asset: AVAsset, _ out: URL, _ localeID: String) async throws -> [String: Any] {
    guard let track = try await asset.loadTracks(withMediaType: .audio).first else { return ["status": "no_audio_track"] }
    func unavailable(_ reason: String) -> [String: Any] {
        ["status": "unavailable", "reason": reason, "locale": localeID]
    }
    // Speech also exists in older SDKs. FoundationModels marks the macOS 26 SDK
    // when a newer compiler is paired with an older SDK. No model is loaded here.
    #if compiler(>=6.2) && canImport(Speech) && canImport(FoundationModels)
    guard #available(macOS 26, *) else { return unavailable("speech_os_unsupported") }
    guard SpeechTranscriber.isAvailable else { return unavailable("speech_not_available") }
    let locale = Locale(identifier: localeID)
    guard let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
        return unavailable("speech_locale_unsupported")
    }
    guard await SpeechTranscriber.installedLocales.contains(supported) else {
        return unavailable("speech_model_not_installed")
    }
    let module = SpeechTranscriber(locale: supported, preset: .transcription)
    guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module]),
          format.channelCount == 1, format.commonFormat == .pcmFormatInt16 else { throw MediaError("Expected mono Int16 speech input") }
    let reader = try AVAssetReader(asset: asset)
    let source = AVAssetReaderTrackOutput(track: track, outputSettings: format.settings)
    guard reader.canAdd(source) else { throw MediaError("Unsupported audio track") }
    let provider = reader.outputProvider(for: source)
    try reader.start()
    var total: Int64 = 0, signal = false
    let input = AsyncThrowingStream<AnalyzerInput, Error>(unfolding: {
        guard let sample = try await provider.next() else { return nil }
        let n = sample.sampleCount
        guard n > 0, let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: UInt32(n))
            else { throw MediaError("Empty audio buffer") }
        pcm.frameLength = UInt32(n)
        let copied = sample.withUnsafeSampleBuffer {
            CMSampleBufferCopyPCMDataIntoAudioBufferList($0, at: 0, frameCount: Int32(n), into: pcm.mutableAudioBufferList)
        }
        guard copied == noErr
            else { throw MediaError("Cannot read decoded samples") }
        total += Int64(n)
        if !signal, let data = pcm.int16ChannelData?[0] {
            signal = UnsafeBufferPointer(start: data, count: n).contains { $0 != 0 }
        }
        return AnalyzerInput(buffer: pcm, bufferStartTime: sample.presentationTimeStamp)
    })
    let analyzer = SpeechAnalyzer(modules: [module])
    let path = out.appendingPathComponent("transcript.tsv")
    try "start\tend\ttext\n".write(to: path, atomically: true, encoding: .utf8)
    let file = try FileHandle(forWritingTo: path)
    defer { try? file.close() }
    try file.seekToEnd()
    let results = Task {
        var lines = 0
        for try await result in module.results {
            let words = String(result.text.characters).components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
            if !words.isEmpty {
                let row = [clock(result.range.start.seconds), clock(result.range.end.seconds), words].joined(separator: "\t") + "\n"
                try file.write(contentsOf: Data(row.utf8))
                lines += 1
            }
        }
        return lines
    }
    do {
        _ = try await analyzer.analyzeSequence(input)
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        let lines = try await results.value
        let status = total == 0 ? "empty_audio" : (!signal ? "silent_audio" : (lines == 0 ? "no_speech_recognized" : "ok"))
        return ["status": status, "locale": supported.identifier, "decoded_seconds": Double(total)/format.sampleRate, "segments": lines]
    } catch {
        await analyzer.cancelAndFinishNow()
        results.cancel()
        _ = await results.result
        throw error
    }
    #else
    return unavailable("speech_sdk_unsupported")
    #endif
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    if args.first == "--images" {
        let pages = args.dropFirst().map { name -> [String: String] in
            do {
                guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: name) as CFURL, nil),
                      let image = CGImageSourceCreateImageAtIndex(source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary),
                      CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete else {
                    return ["status": "invalid"]
                }
                let text = try autoreleasepool { try recognize(VNImageRequestHandler(cgImage: image)) }
                return ["status": text.isEmpty ? "empty" : "ok", "text": text]
            } catch { return ["status": "failed", "text": ""] }
        }
        FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: pages))
        exit(0)
    }
    guard (2...4).contains(args.count) else { throw MediaError("用法：swift ops/douyin/media.swift 本地视频 空输出目录 [取帧间隔秒，默认2] [已安装语音语言，默认zh_CN]") }
    let input = URL(fileURLWithPath: args[0]), out = URL(fileURLWithPath: args[1], isDirectory: true)
    let step = args.count > 2 ? Double(args[2]) : 2
    guard let step, step.isFinite, step >= 0.04 else { throw MediaError("取帧间隔必须是不小于 0.04 的有限秒数") }
    guard FileManager.default.isReadableFile(atPath: input.path) else { throw MediaError("源文件不可读") }
    let asset = AVURLAsset(url: input, options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
    let duration = try await asset.load(.duration).seconds
    guard duration.isFinite, duration > 0 else { throw MediaError("无可读取的媒体时长") }
    try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    guard try FileManager.default.contentsOfDirectory(atPath: out.path).isEmpty else { throw MediaError("输出目录须为空，避免混入上次的结果") }
    var visual: [String: Any], audio: [String: Any]
    do { visual = try await contactSheets(asset, duration, step, out) }
    catch { visual = ["status": "failed", "reason": error.localizedDescription] }
    do { audio = try await transcript(asset, out, args.count > 3 ? args[3] : "zh_CN") }
    catch { audio = ["status": "failed", "reason": error.localizedDescription] }
    let status: [String: Any] = ["input_sha256": try fingerprint(input), "duration_seconds": duration, "visual": visual, "audio": audio]
    let json = try JSONSerialization.data(withJSONObject: status, options: [.prettyPrinted, .sortedKeys])
    try json.write(to: out.appendingPathComponent("status.json"), options: .atomic)
    print(String(decoding: json, as: UTF8.self))
} catch {
    FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
    exit(1)
}

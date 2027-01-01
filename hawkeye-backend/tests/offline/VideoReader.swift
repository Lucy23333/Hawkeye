import AVFoundation
import Foundation

struct Request: Decodable {
    struct Clip: Decodable {
        let startMs, endMs: Int64
    }
    let path: String
    let timeline: Bool?
    let durationMs, deadlineMs: Int64
    let clips: [Clip]

    func checkTime() throws {
        if Date().timeIntervalSince1970 * 1000 >= Double(deadlineMs) { throw Failure.expired }
    }
}

struct Span: Encodable {
    var firstFrame = 0
    var frameCount = 0
}

struct Index: Encodable {
    let width, height, frames: Int
    let spans: [Span]
    let timesMs: [Double]?
}

enum Failure: Int32, Error {
    case invalid = 10, tracks, duration, empty, expired
}

func milliseconds(_ value: Int64) -> CMTime {
    CMTime(value: value, timescale: 1000)
}

func decode(_ request: Request) async throws -> Index {
    try request.checkTime()
    let asset = AVURLAsset(url: URL(fileURLWithPath: request.path), options: [
        AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
        AVURLAssetPreferPreciseDurationAndTimingKey: true
    ])
    defer { asset.cancelLoading() }
    let tracks = try await asset.load(.tracks)
    guard tracks.count == 1, let track = tracks.first, track.mediaType == .video else {
        throw Failure.tracks
    }
    let duration = try await asset.load(.duration)
    guard duration.isNumeric, duration >= milliseconds(request.durationMs),
          duration < milliseconds(request.durationMs + 1) else { throw Failure.duration }

    let range = try await track.load(.timeRange)
    guard range.start == .zero, range.duration >= milliseconds(request.durationMs),
          let samples = track.makeSampleCursor(presentationTimeStamp: .zero) else { throw Failure.invalid }

    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA
    ])
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw Failure.invalid }
    reader.add(output)
    defer { reader.cancelReading() }
    guard reader.startReading() else { throw Failure.invalid }

    // Decode in presentation order, including the gaps between selected clips.
    // Compare rational times directly. A frame on the right edge belongs to the next clip.
    var spans = request.clips.map { _ in Span() }
    var cursor = 0, frames = 0, width = 0, height = 0
    var timesMs: [Double]? = request.timeline == true ? [] : nil
    var previous = CMTime.invalid
    while let sample = output.copyNextSampleBuffer() {
        try request.checkTime()
        guard let image = CMSampleBufferGetImageBuffer(sample) else { throw Failure.invalid }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        // Decoded buffers may have no duration. Cross-check each timestamp
        // against the track's sample table and require a complete decode.
        if frames > 0 && samples.stepInPresentationOrder(byCount: 1) != 1 { throw Failure.invalid }
        guard pts.isNumeric, pts < duration, frames == 0 ? pts == .zero : pts > previous,
              samples.presentationTimeStamp == pts else { throw Failure.invalid }
        previous = pts
        timesMs?.append(pts.seconds * 1000)
        let w = CVPixelBufferGetWidth(image), h = CVPixelBufferGetHeight(image)
        if frames == 0 { width = w; height = h }
        guard w == width, h == height else { throw Failure.invalid }
        while cursor < spans.count && pts >= milliseconds(request.clips[cursor].endMs) {
            cursor += 1
        }
        if cursor < spans.count && pts >= milliseconds(request.clips[cursor].startMs) {
            if spans[cursor].frameCount == 0 { spans[cursor].firstFrame = frames }
            spans[cursor].frameCount += 1
        }
        frames += 1
    }
    guard reader.status == .completed, frames > 0,
          samples.stepInPresentationOrder(byCount: 1) == 0 || samples.presentationTimeStamp >= duration else { throw Failure.invalid }
    guard spans.allSatisfy({ $0.frameCount > 0 }) else { throw Failure.empty }
    try request.checkTime()
    return Index(width: width, height: height, frames: frames, spans: spans, timesMs: timesMs)
}

@main
struct VideoReader {
    static func main() async {
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            let request = try JSONDecoder().decode(Request.self, from: input)
            let result = try await decode(request)
            FileHandle.standardOutput.write(try JSONEncoder().encode(result))
        } catch let error as Failure {
            exit(error.rawValue)
        } catch {
            exit(Failure.invalid.rawValue)
        }
    }
}

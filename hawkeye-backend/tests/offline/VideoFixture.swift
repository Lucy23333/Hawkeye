import AVFoundation
import Foundation

// Synthetic pixels only. No camera or microphone. The second MP4 deliberately
// contains a silent audio track to verify that muting is not enough.
@main
struct VideoFixture {
    static func main() async throws {
        let directory = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let practice = CommandLine.arguments.dropFirst(2).first == "practice"
        let precision = CommandLine.arguments.dropFirst(2).first == "precision"
        let movie = directory.appendingPathComponent("fixture.mp4")
        let writer = try AVAssetWriter(outputURL: movie, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 160, AVVideoHeightKey: 96,
            AVVideoCompressionPropertiesKey: [AVVideoAllowFrameReorderingKey: false]
        ])
        if precision { input.mediaTimeScale = 30000 }
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: 160, kCVPixelBufferHeightKey as String: 96
        ])
        writer.add(input)
        guard writer.startWriting() else { throw writer.error! }
        writer.startSession(atSourceTime: .zero)
        // A longer third frame rules out deriving clip boundaries from a nominal frame rate.
        let ticks = precision ? [0, 1001, 30029, 30030, 30031] :
            (practice ? Array(0..<150) : [0,1,2,4,5,6,7,8,9,10,11,12])
        for (i, tick) in ticks.enumerated() {
            while !input.isReadyForMoreMediaData {
                precondition(writer.status == .writing)
                try await Task.sleep(nanoseconds: 1_000_000)
            }
            var buffer: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
            let image = buffer!
            CVPixelBufferLockBaseAddress(image, [])
            if practice {
                drawVisit(image, tick)
            } else {
                memset(CVPixelBufferGetBaseAddress(image)!, Int32(20 * i), CVPixelBufferGetDataSize(image))
            }
            CVPixelBufferUnlockBaseAddress(image, [])
            let pts = CMTime(value: Int64(tick), timescale: precision ? 30000 : 10)
            guard adaptor.append(image, withPresentationTime: pts) else { throw writer.error! }
        }
        let duration = CMTime(value: practice ? 150 : 13, timescale: 10)
        writer.endSession(atSourceTime: duration)
        input.markAsFinished()
        await writer.finishWriting()
        precondition(writer.status == .completed)

        if practice || precision { return }
        let wave = directory.appendingPathComponent("silence.wav")
        do {
            let format = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!
            let file = try AVAudioFile(forWriting: wave, settings: format.settings)
            let samples = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 62400)!
            samples.frameLength = samples.frameCapacity
            memset(samples.floatChannelData![0], 0, Int(samples.frameLength) * 4)
            try file.write(from: samples)
        }
        let mix = AVMutableComposition()
        for (url, kind) in [(movie, AVMediaType.video), (wave, AVMediaType.audio)] {
            let asset = AVURLAsset(url: url)
            let source = try await asset.loadTracks(withMediaType: kind)[0]
            _ = try await source.load(.timeRange)
            let track = mix.addMutableTrack(withMediaType: kind, preferredTrackID: kCMPersistentTrackID_Invalid)!
            try track.insertTimeRange(CMTimeRange(start: .zero, duration: duration), of: source, at: .zero)
        }
        let exporter = AVAssetExportSession(asset: mix, presetName: AVAssetExportPresetHighestQuality)!
        try await exporter.export(to: directory.appendingPathComponent("audio.mp4"), as: .mp4)
    }

    // The right half is the observation region. Only pixels go into the video.
    static func drawVisit(_ image: CVPixelBuffer, _ tick: Int) {
        let inside = [11..<40, 45..<75, 80..<111, 115..<148].contains { $0.contains(tick) }
        let center = inside ? 120 : 40
        let base = CVPixelBufferGetBaseAddress(image)!
        for y in 0..<96 {
            let row = base.advanced(by: y * CVPixelBufferGetBytesPerRow(image))
                .assumingMemoryBound(to: UInt32.self)
            for x in 0..<160 {
                let marker = tick >= 10 && abs(x - center) < 9 && (32..<64).contains(y)
                row[x] = marker ? 0xfff6c85e : (x < 80 ? 0xff152d39 : 0xff176457)
            }
        }
    }
}

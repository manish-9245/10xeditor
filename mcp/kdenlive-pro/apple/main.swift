// apple-vision: on-device Apple analysis for 10xeditor. Free, offline, no API credits.
//   analyze <img>...         faces, people, saliency, aesthetics score, top labels per image (JSON)
//   mask <in> <out.png>      foreground subject cut-out (RGBA PNG)
//   ocr <img>                recognised on-screen text
//   sound <audio|video>      sound classes over time (speech, music, laughter, applause ...)
//   ask <prompt>             Apple's on-device language model (Apple Intelligence), plain text
//   rate <json file>         rate each string 0-10 for how engaging it is for a short video
//   track <video> <hand|body|face> [fps] [start_s] [dur_s]   per-frame points of the most confident hand, body or face
//   avail                    what works on this Mac
import Foundation
import Vision
import CoreImage
import SoundAnalysis
import AVFoundation
import Speech
#if canImport(FoundationModels)
import FoundationModels
#endif

func out(_ o: Any) {
    let d = try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys])
    print(String(data: d, encoding: .utf8)!)
}
func fail(_ m: String) -> Never { out(["error": m]); exit(1) }
func box(_ r: CGRect) -> [Double] { [r.minX, 1 - r.maxY, r.width, r.height].map { (Double($0) * 1000).rounded() / 1000 } } // x,y(top),w,h in 0..1, y from top

let args = Array(CommandLine.arguments.dropFirst())
guard let cmd = args.first else { fail("usage: apple-vision analyze|mask|ocr|sound|ask|rate|track|avail") }

func fmAvailable() -> Bool {
    #if canImport(FoundationModels)
    if case .available = SystemLanguageModel.default.availability { return true }
    #endif
    return false
}

func ask(_ prompt: String, _ instr: String = "You are a concise assistant for video editing.") async -> String? {
    #if canImport(FoundationModels)
    guard fmAvailable() else { return nil }
    let s = LanguageModelSession(instructions: instr)
    return try? await s.respond(to: prompt).content
    #else
    return nil
    #endif
}

switch cmd {
case "avail":
    out(["foundation_model": fmAvailable(), "vision": true, "sound": true,
         "speech_on_device": SFSpeechAvail(), "track": true])
case "analyze":
    var res: [[String: Any]] = []
    for p in args.dropFirst() {
        let url = URL(fileURLWithPath: p)
        let h = VNImageRequestHandler(url: url)
        let face = VNDetectFaceRectanglesRequest(), human = VNDetectHumanRectanglesRequest()
        let sal = VNGenerateAttentionBasedSaliencyImageRequest(), cls = VNClassifyImageRequest()
        let aes = VNCalculateImageAestheticsScoresRequest()
        try? h.perform([face, human, sal, cls, aes])
        var o: [String: Any] = ["file": p]
        o["faces"] = (face.results ?? []).map { box($0.boundingBox) }
        o["people"] = (human.results ?? []).map { box($0.boundingBox) }
        o["salient"] = ((sal.results?.first)?.salientObjects ?? []).map { box($0.boundingBox) }
        o["labels"] = (cls.results ?? []).filter { $0.confidence > 0.25 }.prefix(5).map { $0.identifier }
        if let a = aes.results?.first { o["aesthetic"] = Double(a.overallScore); o["utility"] = a.isUtility }
        res.append(o)
    }
    out(res)
case "mask":
    guard args.count >= 3 else { fail("mask <in> <out.png>") }
    let h = VNImageRequestHandler(url: URL(fileURLWithPath: args[1]))
    let req = VNGenerateForegroundInstanceMaskRequest()
    do { try h.perform([req]) } catch { fail("vision failed: \(error)") }
    guard let obs = req.results?.first, !obs.allInstances.isEmpty else { out(["subjects": 0]); exit(0) }
    do {
        let buf = try obs.generateMaskedImage(ofInstances: obs.allInstances, from: h, croppedToInstancesExtent: false)
        let ci = CIImage(cvPixelBuffer: buf)
        try CIContext().writePNGRepresentation(of: ci, to: URL(fileURLWithPath: args[2]), format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!)
        out(["subjects": obs.allInstances.count, "file": args[2]])
    } catch { fail("mask failed: \(error)") }
case "ocr":
    let h = VNImageRequestHandler(url: URL(fileURLWithPath: args[1]))
    let r = VNRecognizeTextRequest(); r.recognitionLevel = .accurate
    try? h.perform([r])
    out((r.results ?? []).compactMap { o in o.topCandidates(1).first.map { ["text": $0.string, "box": box(o.boundingBox)] as [String: Any] } })
case "sound":
    let url = URL(fileURLWithPath: args[1])
    final class Obs: NSObject, SNResultsObserving {
        var ev: [[String: Any]] = []
        func request(_ request: SNRequest, didProduce result: SNResult) {
            guard let c = result as? SNClassificationResult else { return }
            let top = c.classifications.prefix(3).map { ["label": $0.identifier, "conf": ((Double($0.confidence)) * 100).rounded() / 100] as [String: Any] }
            ev.append(["t": (c.timeRange.start.seconds * 100).rounded() / 100, "d": (c.timeRange.duration.seconds * 100).rounded() / 100, "top": top])
        }
        func request(_ request: SNRequest, didFailWithError error: Error) {}
        func requestDidComplete(_ request: SNRequest) {}
    }
    do {
        let an = try SNAudioFileAnalyzer(url: url)
        let rq = try SNClassifySoundRequest(classifierIdentifier: .version1)
        rq.windowDuration = CMTimeMakeWithSeconds(1.5, preferredTimescale: 48000); rq.overlapFactor = 0.5
        let ob = Obs(); try an.add(rq, withObserver: ob); an.analyze()
        out(ob.ev)
    } catch { fail("sound analysis failed: \(error)") }
case "ask":
    let sem = DispatchSemaphore(value: 0); var ans: String?
    Task { ans = await ask(args.dropFirst().joined(separator: " ")); sem.signal() }
    sem.wait()
    guard let a = ans else { fail("Apple on-device model not available (needs Apple Intelligence)") }
    out(["text": a])
case "rate":
    guard let data = FileManager.default.contents(atPath: args[1]), let arr = try? JSONSerialization.jsonObject(with: data) as? [String] else { fail("rate <json array of strings>") }
    let sem = DispatchSemaphore(value: 0); var scores: [Double] = []
    Task {
        for s in arr {
            let r = await ask("Rate from 0 to 10 how engaging, quotable or surprising this line would be in a short social video. Reply with only the number.\nLine: \(s)", "You rate lines for short-form video. Reply with one number only.") ?? ""
            scores.append(Double(r.filter { "0123456789.".contains($0) }.prefix(4)) ?? -1)
        }
        sem.signal()
    }
    sem.wait()
    out(scores)
case "track":
    guard args.count >= 3 else { fail("track <video> <hand|body|face> [fps] [start_s] [dur_s]") }
    trackPoints(path: args[1], kind: args[2], fps: args.count > 3 ? Double(args[3]) ?? 10 : 10,
                start: args.count > 4 ? Double(args[4]) ?? 0 : 0, dur: args.count > 5 ? Double(args[5]) ?? 0 : 0)
default: fail("unknown command \(cmd)")
}

func SFSpeechAvail() -> Bool { SFSpeechRecognizer(locale: Locale(identifier: "en-US"))?.supportsOnDeviceRecognition ?? false }

// ---- track: per-frame hand, body or face points (Vision), y measured from the top, 0..1 of the upright picture
func r3(_ v: CGFloat) -> Double { (Double(v) * 1000).rounded() / 1000 }

func orientation(_ t: CGAffineTransform) -> CGImagePropertyOrientation {
    switch Int((atan2(Double(t.b), Double(t.a)) * 180 / .pi).rounded()) {
    case 90: return .right
    case 180, -180: return .down
    case -90: return .left
    default: return .up
    }
}

func trackPoints(path: String, kind: String, fps: Double, start: Double, dur: Double) {
    guard ["hand", "body", "face"].contains(kind) else { fail("kind must be hand, body or face") }
    // tables live here, not at top level: main.swift runs top-level code in order, so a global below the switch is not set yet
    let handJoints: [(VNHumanHandPoseObservation.JointName, String)] = [
        (.wrist, "wrist"), (.thumbCMC, "thumb_cmc"), (.thumbMP, "thumb_mp"), (.thumbIP, "thumb_ip"), (.thumbTip, "thumb_tip"),
        (.indexMCP, "index_mcp"), (.indexPIP, "index_pip"), (.indexDIP, "index_dip"), (.indexTip, "index_tip"),
        (.middleMCP, "middle_mcp"), (.middlePIP, "middle_pip"), (.middleDIP, "middle_dip"), (.middleTip, "middle_tip"),
        (.ringMCP, "ring_mcp"), (.ringPIP, "ring_pip"), (.ringDIP, "ring_dip"), (.ringTip, "ring_tip"),
        (.littleMCP, "little_mcp"), (.littlePIP, "little_pip"), (.littleDIP, "little_dip"), (.littleTip, "little_tip")]
    let bodyJoints: [(VNHumanBodyPoseObservation.JointName, String)] = [
        (.nose, "nose"), (.leftEye, "left_eye"), (.rightEye, "right_eye"), (.leftEar, "left_ear"), (.rightEar, "right_ear"), (.neck, "neck"),
        (.leftShoulder, "left_shoulder"), (.rightShoulder, "right_shoulder"), (.leftElbow, "left_elbow"), (.rightElbow, "right_elbow"),
        (.leftWrist, "left_wrist"), (.rightWrist, "right_wrist"), (.root, "root"), (.leftHip, "left_hip"), (.rightHip, "right_hip"),
        (.leftKnee, "left_knee"), (.rightKnee, "right_knee"), (.leftAnkle, "left_ankle"), (.rightAnkle, "right_ankle")]
    guard FileManager.default.fileExists(atPath: path) else { fail("no such file: \(path)") }
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    guard let vt = asset.tracks(withMediaType: .video).first else { fail("no video track in \(path)") }
    let total = asset.duration.seconds
    let step = 1.0 / max(1, min(60, fps))
    let t0 = max(0, start), t1 = dur > 0 ? min(total, t0 + dur) : total
    guard t1 > t0 else { fail("start_s is past the end of the clip") }
    var frames: [[String: Any]] = []
    var found = 0
    func analyze(_ h: VNImageRequestHandler, _ t: Double) {
        var pts: [String: [Double]] = [:], n = 0
        switch kind {
        case "hand":
            let rq = VNDetectHumanHandPoseRequest(); rq.maximumHandCount = 2
            do { try h.perform([rq]) } catch { fail("vision tracking failed at \(t)s: \(error.localizedDescription)") }
            let obs = rq.results ?? []; n = obs.count
            var best = -1.0
            for o in obs {
                guard let all = try? o.recognizedPoints(.all) else { continue }
                var cand: [String: [Double]] = [:], score = 0.0
                for (j, name) in handJoints { if let p = all[j], p.confidence > 0.3 { cand[name] = [r3(p.location.x), r3(1 - p.location.y), r3(CGFloat(p.confidence))]; score += Double(p.confidence) } }
                if score > best { best = score; pts = cand }
            }
        case "body":
            let rq = VNDetectHumanBodyPoseRequest()
            do { try h.perform([rq]) } catch { fail("vision tracking failed at \(t)s: \(error.localizedDescription)") }
            let obs = rq.results ?? []; n = obs.count
            var best = -1.0
            for o in obs {
                guard let all = try? o.recognizedPoints(.all) else { continue }
                var cand: [String: [Double]] = [:], score = 0.0
                for (j, name) in bodyJoints { if let p = all[j], p.confidence > 0.3 { cand[name] = [r3(p.location.x), r3(1 - p.location.y), r3(CGFloat(p.confidence))]; score += Double(p.confidence) } }
                if score > best { best = score; pts = cand }
            }
        default:
            let rq = VNDetectFaceRectanglesRequest()
            do { try h.perform([rq]) } catch { fail("vision tracking failed at \(t)s: \(error.localizedDescription)") }
            let obs = rq.results ?? []; n = obs.count
            // the most confident face; the larger box only breaks a tie
            if let o = obs.max(by: { $0.confidence == $1.confidence ? $0.boundingBox.width * $0.boundingBox.height < $1.boundingBox.width * $1.boundingBox.height : $0.confidence < $1.confidence }) {
                let b = o.boundingBox
                pts["center"] = [r3(b.midX), r3(1 - b.midY), r3(CGFloat(o.confidence))]
                pts["box"] = box(b)
            }
        }
        if !pts.isEmpty { found += 1 }
        frames.append(["t": (t * 1000).rounded() / 1000, "n": n, "points": pts])
    }
    let srcFps = Double(vt.nominalFrameRate)
    if srcFps > 1.5 / step {
        // sampling well below the clip's own rate: ask for just the frames we use instead of decoding every one
        let gen = AVAssetImageGenerator(asset: asset)
        gen.appliesPreferredTrackTransform = true          // frames come out upright, so Vision gets orientation .up
        let tol = CMTime(seconds: min(step / 2, 0.5 / max(srcFps, 1)), preferredTimescale: 6000)
        gen.requestedTimeToleranceBefore = tol; gen.requestedTimeToleranceAfter = tol
        var t = t0, last = -1.0
        while t < t1 - 0.0005 {
            var actual = CMTime.zero
            guard let img = try? gen.copyCGImage(at: CMTime(seconds: t, preferredTimescale: 6000), actualTime: &actual) else {
                fail("cannot decode \(path) at \(t)s")
            }
            let at = actual.seconds.isFinite ? actual.seconds : t
            // the tolerance lets the frame come from just outside the section: leave it out rather than track outside it
            if at < t0 - 0.0005 || at >= t1 { t += step; continue }
            if at > last + 0.0005 { analyze(VNImageRequestHandler(cgImage: img, orientation: .up), at); last = at }
            t += step
        }
    } else {
        guard let reader = try? AVAssetReader(asset: asset) else { fail("cannot read \(path)") }
        reader.timeRange = CMTimeRange(start: CMTime(seconds: t0, preferredTimescale: 600), end: CMTime(seconds: t1, preferredTimescale: 600))
        let output = AVAssetReaderTrackOutput(track: vt, outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        output.alwaysCopiesSampleData = false
        reader.add(output)
        guard reader.startReading() else { fail("cannot decode \(path): \(reader.error?.localizedDescription ?? "unknown")") }
        let orient = orientation(vt.preferredTransform)
        var next = t0
        while let sb = output.copyNextSampleBuffer() {
            let t = CMSampleBufferGetPresentationTimeStamp(sb).seconds
            guard t + 0.0005 >= next, let px = CMSampleBufferGetImageBuffer(sb) else { continue }
            next += step
            while next <= t { next += step }    // variable frame rate: never queue a backlog
            analyze(VNImageRequestHandler(cvPixelBuffer: px, orientation: orient), t)
        }
        if reader.status == .failed { fail("decode failed: \(reader.error?.localizedDescription ?? "unknown")") }
    }
    out(["kind": kind, "fps": 1 / step, "frames": frames.count, "found": found, "track": frames])
}

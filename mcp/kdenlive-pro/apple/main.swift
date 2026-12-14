// apple-vision: on-device Apple analysis for 10xeditor. Free, offline, no API credits.
//   analyze <img>...         faces, people, saliency, aesthetics score, top labels per image (JSON)
//   mask <in> <out.png>      foreground subject cut-out (RGBA PNG)
//   ocr <img>                recognised on-screen text
//   sound <audio|video>      sound classes over time (speech, music, laughter, applause ...)
//   ask <prompt>             Apple's on-device language model (Apple Intelligence), plain text
//   rate <json file>         rate each string 0-10 for how engaging it is for a short video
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
guard let cmd = args.first else { fail("usage: apple-vision analyze|mask|ocr|sound|ask|rate|avail") }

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
         "speech_on_device": SFSpeechAvail()])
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
default: fail("unknown command \(cmd)")
}

func SFSpeechAvail() -> Bool { SFSpeechRecognizer(locale: Locale(identifier: "en-US"))?.supportsOnDeviceRecognition ?? false }

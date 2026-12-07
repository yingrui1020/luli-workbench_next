import Foundation
import Vision
import ImageIO
let paths = CommandLine.arguments.dropFirst()
for path in paths {
 do {
  let request = VNRecognizeTextRequest()
  request.recognitionLevel = .accurate
  request.recognitionLanguages = ["zh-Hans", "en-US"]
  request.usesLanguageCorrection = true
  let handler = VNImageRequestHandler(url: URL(fileURLWithPath: path), options: [:])
  try handler.perform([request])
  let lines: [[String: Any]] = (request.results ?? []).compactMap { result in
   guard let text = result.topCandidates(1).first else { return nil }
   return ["text": text.string, "confidence": text.confidence, "box": [result.boundingBox.minX, result.boundingBox.minY, result.boundingBox.width, result.boundingBox.height]]
  }
  let output: [String: Any] = ["path": path, "ok": true, "lines": lines]
  print(String(data: try JSONSerialization.data(withJSONObject: output, options: [.sortedKeys]), encoding: .utf8)!)
 } catch {
  print("{\"ok\":false,\"error\":\"图片文字识别失败\"}")
 }
}

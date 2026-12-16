// ocr.swift <image> — macOS Vision OCR, prints JSON lines {t,x,y,w,h,c}; centre coords 0..1, top-left origin.
import Foundation
import Vision
import AppKit

let path = CommandLine.arguments[1]
guard let img = NSImage(contentsOfFile: path),
      let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
  FileHandle.standardError.write("cannot read \(path)\n".data(using: .utf8)!); exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
req.minimumTextHeight = 0.004
let h = VNImageRequestHandler(cgImage: cg, options: [:])
try h.perform([req])
for o in (req.results ?? []) {
  guard let top = o.topCandidates(1).first else { continue }
  let b = o.boundingBox
  let line: [String: Any] = ["t": top.string, "x": b.midX, "y": 1 - b.midY, "w": b.width, "h": b.height, "c": top.confidence]
  let d = try JSONSerialization.data(withJSONObject: line)
  print(String(data: d, encoding: .utf8)!)
}

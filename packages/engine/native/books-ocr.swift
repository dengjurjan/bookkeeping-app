// books-ocr: reads the text of a scanned PDF with Apple's on-device text recognition (Vision) and prints where each word sits, as JSON.
//   books-ocr --check            prints OK when recognition is available (exit 0)
//   books-ocr < file.pdf         prints {"pages":[[{"s":"word","x":..,"y":..,"w":..,"h":..}, ...], ...]} in PDF points, origin bottom-left
// It reads the PDF from standard input and writes only to standard output. It opens no network connection, uses no files, and never
// decides anything; the engine treats every word as untrusted and proves the statement adds up before saving it.
import Foundation
import PDFKit
import Vision
import AppKit

let MAX_PAGES = 20
let RENDER_DPI: CGFloat = 300

func emit(_ obj: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{\"error\":\"unreadable\"}".utf8)
    FileHandle.standardOutput.write(data)
    exit(0)
}

if CommandLine.arguments.count > 1 && CommandLine.arguments[1] == "--check" { print("OK"); exit(0) }

let input = FileHandle.standardInput.readDataToEndOfFile()
guard let doc = PDFDocument(data: input) else { emit(["error": "unreadable"]) }
if doc.isEncrypted && doc.isLocked { emit(["error": "encrypted"]) }
if doc.pageCount > MAX_PAGES { emit(["error": "too_many_pages", "pages": doc.pageCount]) }

var pages: [[[String: Any]]] = []
for i in 0..<doc.pageCount {
    guard let page = doc.page(at: i) else { pages.append([]); continue }
    let box = page.bounds(for: .mediaBox)
    let scale = RENDER_DPI / 72
    let pw = Int(box.width * scale), ph = Int(box.height * scale)
    guard pw > 0, ph > 0, pw * ph < 140_000_000,
          let ctx = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
    else { pages.append([]); continue }
    ctx.setFillColor(gray: 1, alpha: 1); ctx.fill(CGRect(x: 0, y: 0, width: pw, height: ph))
    ctx.scaleBy(x: scale, y: scale)
    page.draw(with: .mediaBox, to: ctx)
    guard let image = ctx.makeImage() else { pages.append([]); continue }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false      // names, account numbers and amounts must not be "corrected"
    request.recognitionLanguages = ["en-US"]
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do { try handler.perform([request]) } catch { emit(["error": "unreadable"]) }

    var items: [[String: Any]] = []
    for obs in request.results ?? [] {
        guard let cand = obs.topCandidates(1).first else { continue }
        let text = cand.string
        var start = text.startIndex
        while start < text.endIndex {
            while start < text.endIndex && text[start].isWhitespace { start = text.index(after: start) }
            if start >= text.endIndex { break }
            var end = start
            while end < text.endIndex && !text[end].isWhitespace { end = text.index(after: end) }
            let word = String(text[start..<end])
            if let r = try? cand.boundingBox(for: start..<end) {
                let b = r.boundingBox            // normalised, origin bottom-left
                items.append(["s": word, "x": Double(b.minX * box.width), "y": Double(b.minY * box.height), "w": Double(b.width * box.width), "h": Double(b.height * box.height)])
            }
            start = end
        }
    }
    pages.append(items)
}
emit(["pages": pages])

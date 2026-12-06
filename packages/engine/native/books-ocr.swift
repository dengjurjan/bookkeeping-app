// books-ocr: reads the text of a scanned PDF or a photo (PNG, JPEG, HEIC, TIFF) with Apple's on-device text recognition (Vision) and prints where each word sits, as JSON.
//   books-ocr --check            prints OK when recognition is available (exit 0)
//   books-ocr < file             prints {"pages":[[{"s":"word","x":..,"y":..,"w":..,"h":..}, ...], ...]} in PDF points (pixels for a photo), origin bottom-left
// It reads the PDF from standard input and writes only to standard output. It opens no network connection, uses no files, and never
// decides anything; the engine treats every word as untrusted and proves the statement adds up before saving it.
import Foundation
import PDFKit
import Vision
import AppKit
import ImageIO

// stands in for a page that could not be drawn; it is never read
let placeholder: CGImage = CGContext(data: nil, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)!.makeImage()!

let MAX_PAGES = 20
let RENDER_DPI: CGFloat = 300

func emit(_ obj: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{\"error\":\"unreadable\"}".utf8)
    FileHandle.standardOutput.write(data)
    exit(0)
}

if CommandLine.arguments.count > 1 && CommandLine.arguments[1] == "--check" { print("OK"); exit(0) }

let input = FileHandle.standardInput.readDataToEndOfFile()
// what to read: the pages of a PDF drawn to an image, or the one image a photo is. (CGImage, width and height in the units reported)
var sheets: [(CGImage, CGFloat, CGFloat)] = []
if input.prefix(5) == Data("%PDF-".utf8) {
    guard let doc = PDFDocument(data: input) else { emit(["error": "unreadable"]) }
    if doc.isEncrypted && doc.isLocked { emit(["error": "encrypted"]) }
    if doc.pageCount > MAX_PAGES { emit(["error": "too_many_pages", "pages": doc.pageCount]) }
    for i in 0..<doc.pageCount {
        guard let page = doc.page(at: i) else { continue }
        let box = page.bounds(for: .mediaBox)
        let scale = RENDER_DPI / 72
        let pw = Int(box.width * scale), ph = Int(box.height * scale)
        guard pw > 0, ph > 0, pw * ph < 140_000_000,
              let ctx = CGContext(data: nil, width: pw, height: ph, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
        else { sheets.append((placeholder, 0, 0)); continue }
        ctx.setFillColor(gray: 1, alpha: 1); ctx.fill(CGRect(x: 0, y: 0, width: pw, height: ph))
        ctx.scaleBy(x: scale, y: scale)
        page.draw(with: .mediaBox, to: ctx)
        if let image = ctx.makeImage() { sheets.append((image, box.width, box.height)) } else { sheets.append((placeholder, 0, 0)) }
    }
} else {
    guard let src = CGImageSourceCreateWithData(input as CFData, nil), CGImageSourceGetCount(src) > 0,
          let image = CGImageSourceCreateImageAtIndex(src, 0, nil), image.width > 0, image.height > 0,
          image.width * image.height < 140_000_000 else { emit(["error": "unreadable"]) }
    // a small picture (a screenshot, a low resolution scan) is enlarged first: recognition reads far more from 2000 pixels than from 600.
    // Positions are still reported in the picture's own pixels.
    var seen = image
    let longest = max(image.width, image.height)
    if longest < 2000 {
        let k = Double(2400) / Double(longest)
        let w = Int(Double(image.width) * k), h = Int(Double(image.height) * k)
        if let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) {
            ctx.setFillColor(gray: 1, alpha: 1); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            if let big = ctx.makeImage() { seen = big }
        }
    }
    sheets.append((seen, CGFloat(image.width), CGFloat(image.height)))
}

var pages: [[[String: Any]]] = []
for (image, boxW, boxH) in sheets {
    if boxW == 0 { pages.append([]); continue }
    let box = CGRect(x: 0, y: 0, width: boxW, height: boxH)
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

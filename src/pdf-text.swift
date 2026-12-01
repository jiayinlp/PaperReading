import Foundation
import PDFKit

struct ExtractedPDF: Encodable {
    let title: String?
    let author: String?
    let pageCount: Int
    let pages: [String]
}

guard CommandLine.arguments.count == 2,
      let pdf = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])),
      !pdf.isLocked, pdf.pageCount > 0 else {
    exit(1)
}

let attributes = pdf.documentAttributes
var textBudget = 3_000_000
let pages = (0..<min(pdf.pageCount, 600)).map { index -> String in
    guard textBudget > 0, let text = pdf.page(at: index)?.string else { return "" }
    let clipped = String(text.prefix(min(textBudget, 25_000)))
    textBudget -= clipped.count
    return clipped
}
let result = ExtractedPDF(title: attributes?[PDFDocumentAttribute.titleAttribute] as? String,
                          author: attributes?[PDFDocumentAttribute.authorAttribute] as? String,
                          pageCount: pdf.pageCount,
                          pages: pages)
let data = try JSONEncoder().encode(result)
FileHandle.standardOutput.write(data)

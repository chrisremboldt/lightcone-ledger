// Prints, for each text in the JSON array named by the first argument, the QR code macOS draws for it at error
// correction level M (Core Image's CIQRCodeGenerator), as rows of '#' (dark) and '.' (light) without the border.
// Run by make.py; needs macOS with the Swift command-line tools.
import CoreImage
import Foundation

let input = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let texts = try JSONSerialization.jsonObject(with: input) as! [String]
let context = CIContext(options: [.workingColorSpace: NSNull()])
var codes: [[String]] = []
for text in texts {
  let filter = CIFilter(name: "CIQRCodeGenerator")!
  filter.setValue(text.data(using: .utf8)!, forKey: "inputMessage")
  filter.setValue("M", forKey: "inputCorrectionLevel")
  let image = filter.outputImage!
  let width = Int(image.extent.width)
  let height = Int(image.extent.height)
  var pixels = [UInt8](repeating: 0, count: width * height * 4)
  context.render(
    image, toBitmap: &pixels, rowBytes: width * 4, bounds: image.extent, format: .RGBA8, colorSpace: nil)
  var rows: [String] = []
  // Core Image draws one light module around the code.
  for y in 1..<(height - 1) {
    var row = ""
    for x in 1..<(width - 1) { row += pixels[(y * width + x) * 4] < 128 ? "#" : "." }
    rows.append(row)
  }
  codes.append(rows)
}
FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: codes))

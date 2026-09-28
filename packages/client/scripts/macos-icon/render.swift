// Render the macOS app icon (1024x1024) from the full-bleed master artwork.
//
// Usage: swift render.swift <master.png> <out-1024.png>
//
// The master (`src-tauri/app-icon.svg`, rasterised to a 1024 px PNG by `make-macos-icon.mjs`) is
// the Gear mark on a full-bleed white square. That is right for Windows and Linux, but every macOS
// app in the Dock follows Apple's icon grid instead: an 824x824 continuous-corner ("squircle")
// body centred on the 1024 canvas, with the ~100 px margin left transparent apart from a soft drop
// shadow. A full-bleed icon therefore renders visibly larger and square-cornered beside its
// neighbours (#974).
//
// This scales the whole master into the 824 px body, clips it to Apple's shape, and adds the
// shadow. The body is filled with the master's own corner colour first, so the anti-aliased edge
// of the clip blends into the background colour rather than into transparency. The master's
// padding around the mark is what keeps the mark clear of the rounded corners.
//
// Shape and shadow were fitted against /System/Applications/Calculator.app's AppIcon.icns on
// macOS 27: of the candidates tried (circular and continuous corners, 820-826 px bodies), an
// 824 px body with a continuous corner of radius 181 differed least from Calculator's silhouette,
// ~1000 pixels in total over a ~3300 px outline. The opaque bounds land 2 px per side outside
// Calculator's alpha>200 box, which is anti-aliasing rather than size. The shadow's alpha profile
// was matched to within a few levels on each side.
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let canvas = 1024
let body: CGFloat = 824
let cornerRadius: CGFloat = 181

func fail(_ msg: String) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(1)
}

let args = CommandLine.arguments
guard args.count == 3 else { fail("usage: render.swift <master.png> <out-1024.png>") }

guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: args[1]) as CFURL, nil),
  let master = CGImageSourceCreateImageAtIndex(src, 0, nil)
else { fail("cannot read \(args[1])") }

let srgb = CGColorSpace(name: CGColorSpace.sRGB)!

/// An RGBA8 premultiplied bitmap context. Its memory is top row first.
func rgbaContext(_ w: Int, _ h: Int) -> CGContext {
  let ctx = CGContext(
    data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: srgb,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
  ctx.interpolationQuality = .high
  return ctx
}

// --- 1. The master's background colour, taken from its corner. -----------------------------------
guard master.width == master.height else { fail("master is \(master.width)x\(master.height), not square") }
let probe = rgbaContext(1, 1)
// Draw the master so that only its top-left pixel lands on the 1x1 context.
probe.draw(master, in: CGRect(x: 0, y: 1 - CGFloat(master.height), width: CGFloat(master.width), height: CGFloat(master.height)))
let corner = probe.data!.bindMemory(to: UInt8.self, capacity: 4)
guard corner[3] == 255 else { fail("master is not full-bleed: its corner is transparent") }
let tileColor = CGColor(
  colorSpace: srgb,
  components: [CGFloat(corner[0]) / 255, CGFloat(corner[1]) / 255, CGFloat(corner[2]) / 255, 1])!

// --- 2. Apple's continuous-corner rounded rect. ---------------------------------------------------
// The widely used reconstruction of UIKit's continuous corners: each corner starts 1.5287 r from
// the vertex and blends in over three cubic segments, so curvature ramps up from near zero where
// the straight edge ends instead of jumping straight to 1/r as a circular arc does.
func continuousRect(_ rect: CGRect, _ r: CGFloat) -> CGPath {
  let p = CGMutablePath()
  let (x0, y0, x1, y1) = (rect.minX, rect.minY, rect.maxX, rect.maxY)
  // One corner at vertex (vx, vy); (sx, sy) points into the rect; `fromHorizontal` picks the
  // direction of travel (horizontal edge -> vertical edge, or the reverse).
  func corner(_ vx: CGFloat, _ vy: CGFloat, _ sx: CGFloat, _ sy: CGFloat, _ fromHorizontal: Bool) {
    func P(_ a: CGFloat, _ b: CGFloat) -> CGPoint {
      fromHorizontal
        ? CGPoint(x: vx + sx * a * r, y: vy + sy * b * r)
        : CGPoint(x: vx + sx * b * r, y: vy + sy * a * r)
    }
    p.addLine(to: P(1.52866471, 0))
    p.addCurve(to: P(0.66993427, 0.06549600), control1: P(1.08849323, 0), control2: P(0.86840689, 0.02136112))
    p.addCurve(to: P(0.06549600, 0.66993427), control1: P(0.37343208, 0.18999955), control2: P(0.18999955, 0.37343208))
    p.addCurve(to: P(0, 1.52866471), control1: P(0.02136112, 0.86840689), control2: P(0, 1.08849323))
  }
  p.move(to: CGPoint(x: x0 + 1.52866471 * r, y: y0))
  corner(x1, y0, -1, 1, true)
  corner(x1, y1, -1, -1, false)
  corner(x0, y1, 1, -1, true)
  corner(x0, y0, 1, 1, false)
  p.closeSubpath()
  return p
}

// --- 3. Compose onto the transparent 1024 canvas. -------------------------------------------------
let out = rgbaContext(canvas, canvas)
// Flip to a top-left origin so "down" is +y for the shadow and the artwork is drawn upright.
out.translateBy(x: 0, y: CGFloat(canvas))
out.scaleBy(x: 1, y: -1)
let margin = (CGFloat(canvas) - body) / 2
let bodyRect = CGRect(x: margin, y: margin, width: body, height: body)
let shape = continuousRect(bodyRect, cornerRadius)

out.saveGState()
// In a flipped context the shadow offset is still in base (unflipped) space: -y is downward.
out.setShadow(
  offset: CGSize(width: 0, height: -8), blur: 36,
  color: CGColor(colorSpace: srgb, components: [0, 0, 0, 0.22])!)
out.addPath(shape)
out.setFillColor(tileColor)
out.fillPath()
out.restoreGState()

out.saveGState()
out.addPath(shape)
out.clip()
// Draw the image upright in the flipped context.
out.translateBy(x: 0, y: bodyRect.maxY + bodyRect.minY)
out.scaleBy(x: 1, y: -1)
out.draw(master, in: bodyRect)
out.restoreGState()

guard
  let dest = CGImageDestinationCreateWithURL(
    URL(fileURLWithPath: args[2]) as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fail("cannot write \(args[2])") }
CGImageDestinationAddImage(dest, out.makeImage()!, nil)
guard CGImageDestinationFinalize(dest) else { fail("cannot write \(args[2])") }

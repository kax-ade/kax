// Render the macOS app icon (1024x1024) from the full-bleed master artwork.
//
// Usage: swift render.swift <master.png> <out-1024.png>
//
// The master (`src-tauri/app-icon.png`) is a dark rounded tile drawn to the edge of a black
// square. That is right for Windows and Linux, but every macOS app in the Dock follows Apple's
// icon grid instead: an 824x824 continuous-corner ("squircle") body centred on the 1024 canvas,
// with the ~100 px margin left transparent apart from a soft drop shadow. A full-bleed icon
// therefore renders visibly larger and square-cornered beside its neighbours (#974).
//
// This takes the master's tile (found by scanning for non-black pixels, so a redrawn master
// keeps working), fills the tile's own rounder corners with the tile colour, scales it into the
// 824 px body, clips it to Apple's shape, and adds the shadow. The artwork itself is unchanged.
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

// --- 1. Find the tile inside the master's black backdrop. ----------------------------------------
let mw = master.width
let mh = master.height
let scan = rgbaContext(mw, mh)
scan.draw(master, in: CGRect(x: 0, y: 0, width: mw, height: mh))
let px = scan.data!.bindMemory(to: UInt8.self, capacity: mw * mh * 4)
// CGContext memory is top row first regardless of the drawing coordinate system.
func pixel(_ x: Int, _ y: Int) -> (UInt8, UInt8, UInt8) {
  let i = (y * mw + x) * 4
  return (px[i], px[i + 1], px[i + 2])
}
// The tile is a rounded rect, so its full extent shows on the centre row and centre column.
func lit(_ x: Int, _ y: Int) -> Bool {
  let (r, g, b) = pixel(x, y)
  return max(r, max(g, b)) > 6
}
let row = (0..<mw).filter { lit($0, mh / 2) }
let col = (0..<mh).filter { lit(mw / 2, $0) }
let (minX, maxX) = (row.first ?? 0, row.last ?? -1)
let (minY, maxY) = (col.first ?? 0, col.last ?? -1)
guard maxX > minX, maxY > minY else { fail("master has no tile on its backdrop") }
// Step inside the anti-aliased edge so none of the black backdrop survives along the sides.
let inset = 4
let tileRect = CGRect(
  x: minX + inset, y: minY + inset,
  width: maxX - minX + 1 - 2 * inset, height: maxY - minY + 1 - 2 * inset)
let (tr, tg, tb) = pixel(Int(tileRect.minX) + 12, Int(tileRect.midY))
let tileColor = CGColor(
  colorSpace: srgb,
  components: [CGFloat(tr) / 255, CGFloat(tg) / 255, CGFloat(tb) / 255, 1])!
guard let tile = master.cropping(to: tileRect) else { fail("cannot crop the tile") }

// --- 2. Square off the tile's corners with its own colour. ---------------------------------------
// The master's tile is rounder than Apple's shape, so its black corners would show inside the
// new mask. Within the corner squares only (the artwork never reaches them), `lighten` over the
// tile colour replaces the black with the tile colour and leaves tile pixels as they were.
let tw = tile.width
let th = tile.height
let filled = rgbaContext(tw, th)
let full = CGRect(x: 0, y: 0, width: tw, height: th)
filled.draw(tile, in: full)
let cs = CGFloat(min(tw, th)) * 0.2
for corner in [
  CGRect(x: 0, y: 0, width: cs, height: cs),
  CGRect(x: CGFloat(tw) - cs, y: 0, width: cs, height: cs),
  CGRect(x: 0, y: CGFloat(th) - cs, width: cs, height: cs),
  CGRect(x: CGFloat(tw) - cs, y: CGFloat(th) - cs, width: cs, height: cs),
] {
  filled.saveGState()
  filled.clip(to: corner)
  filled.setFillColor(tileColor)
  filled.fill(corner)
  filled.setBlendMode(.lighten)
  filled.draw(tile, in: full)
  filled.restoreGState()
}
let squared = filled.makeImage()!

// --- 3. Apple's continuous-corner rounded rect. ---------------------------------------------------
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

// --- 4. Compose onto the transparent 1024 canvas. -------------------------------------------------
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
out.draw(squared, in: bodyRect)
out.restoreGState()

guard
  let dest = CGImageDestinationCreateWithURL(
    URL(fileURLWithPath: args[2]) as CFURL, UTType.png.identifier as CFString, 1, nil)
else { fail("cannot write \(args[2])") }
CGImageDestinationAddImage(dest, out.makeImage()!, nil)
guard CGImageDestinationFinalize(dest) else { fail("cannot write \(args[2])") }
